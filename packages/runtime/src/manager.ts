import { stat, rm, open } from "node:fs/promises";
import { availableParallelism } from "node:os";
import path from "node:path";
import { CATALOG, resolveHfFile, resolveHfMmproj, slugify } from "./catalog.js";
import {
  downloadFile,
  hfFileInfo,
  hfResolveUrl,
  sha256File,
} from "./download.js";
import { mmprojFile, modelFile, ModelStore } from "./store.js";
import type { LlamaInstallState, LlamaUpdateInfo } from "./binary.js";
import {
  LlamaSupervisor,
  probeToolCalling,
  type SupervisorOptions,
} from "./supervisor.js";
import type { LocalModel, RuntimeStatus } from "./types.js";

export type RuntimeEvent =
  | { type: "status"; status: RuntimeStatus }
  | { type: "model"; model: LocalModel }
  | { type: "log"; line: string }
  | { type: "helper_status"; status: RuntimeStatus }
  | { type: "helper_log"; line: string }
  | { type: "llama_update"; update: LlamaUpdateInfo }
  | { type: "llama_install"; install: LlamaInstallState };

export const DEFAULT_HELPER_CONTEXT = 4096;
export const DEFAULT_HELPER_PORT = 8124;

/** Hilos por defecto del ayudante: la mitad de los hilos lógicos, mínimo 1. */
export function defaultHelperThreads(): number {
  const logical = Math.max(1, availableParallelism());
  return Math.max(1, Math.floor(logical / 2));
}

export interface HelperLoadOptions {
  context?: number;
  threads?: number;
  port?: number;
}

export interface ManagerOptions {
  home: string;
  binaryPath?: string;
  port?: number;
  ngl?: number;
  context?: number;
  /** Ranuras `--parallel` del modelo principal (F5). */
  parallel?: number;
  /** Defaults del ayudante en RAM; se pueden sobrescribir en cada carga. */
  helper?: { port?: number; context?: number; threads?: number };
  /** Para pruebas: construye el supervisor principal con las opciones dadas. */
  createSupervisor?: (opts: SupervisorOptions) => LlamaSupervisor;
  /** Para pruebas: construye el supervisor del ayudante con las opciones dadas. */
  createHelperSupervisor?: (opts: SupervisorOptions) => LlamaSupervisor;
}

export class RuntimeManager {
  readonly store: ModelStore;
  readonly supervisor: LlamaSupervisor;
  readonly helperSupervisor: LlamaSupervisor;
  private listeners = new Set<(event: RuntimeEvent) => void>();
  private downloading = new Map<string, AbortController>();
  /** Live progress (0..1) of the downloads currently running. */
  private progress = new Map<string, number>();
  private helperBusy = false;
  private helperCancelRequested = false;
  private primaryBusy = false;
  private primaryCancelRequested = false;

  constructor(private readonly opts: ManagerOptions) {
    this.store = new ModelStore(opts.home);
    const mainOpts: SupervisorOptions = {
      home: opts.home,
      binaryPath: opts.binaryPath,
      port: opts.port,
      ngl: opts.ngl,
      context: opts.context,
      parallel: opts.parallel,
      onLog: (line) => this.emit({ type: "log", line }),
      onStatus: (status) => this.emit({ type: "status", status }),
    };
    this.supervisor = opts.createSupervisor
      ? opts.createSupervisor(mainOpts)
      : new LlamaSupervisor(mainOpts);
    const helperOpts: SupervisorOptions = {
      home: opts.home,
      binaryPath: opts.binaryPath,
      port: opts.helper?.port ?? DEFAULT_HELPER_PORT,
      ngl: 0,
      context: opts.helper?.context ?? DEFAULT_HELPER_CONTEXT,
      onLog: (line) => this.emit({ type: "helper_log", line }),
      onStatus: (status) => this.emit({ type: "helper_status", status }),
    };
    this.helperSupervisor = opts.createHelperSupervisor
      ? opts.createHelperSupervisor(helperOpts)
      : new LlamaSupervisor(helperOpts);
  }

  on(listener: (event: RuntimeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: RuntimeEvent): void {
    for (const l of this.listeners) l(event);
  }

  status(): RuntimeStatus {
    return this.supervisor.status;
  }

  /** Ruta absoluta del `llama-server` en uso, si existe. */
  resolveBinary(): string | undefined {
    return this.supervisor.resolveBinary();
  }

  /** Cambia `--parallel` por defecto del principal (se aplica al recargar). */
  setParallel(parallel: number | undefined): void {
    this.supervisor.setParallel(parallel);
  }

  /** Cambia el contexto por defecto del principal (se aplica al recargar). */
  setContext(context: number | undefined): void {
    this.supervisor.setContext(context);
  }

  helperStatus(): RuntimeStatus {
    return this.helperSupervisor.status;
  }

  list(): LocalModel[] {
    const saved = new Map(this.store.list().map((m) => [m.id, m]));
    const catalogIds = new Set(CATALOG.map((m) => m.id));
    const merged: LocalModel[] = CATALOG.map((m) => ({ ...m, ...(saved.get(m.id) ?? {}) }));
    for (const model of saved.values()) {
      if (!catalogIds.has(model.id)) merged.push(model);
    }
    // A partial file is expected while a download is running; do not surface
    // it as an error ("incomplete") in that window.
    return merged.map((m) => {
      if (!this.downloading.has(m.id)) return m;
      return {
        ...m,
        downloaded: false,
        downloading: true,
        progress: this.progress.get(m.id) ?? 0,
        error: undefined,
      };
    });
  }

  isDownloading(id: string): boolean {
    return this.downloading.has(id);
  }

  get(id: string): LocalModel | undefined {
    return this.list().find((m) => m.id === id);
  }

  async download(id: string): Promise<LocalModel> {
    const model = this.get(id);
    if (!model) throw new Error(`Modelo desconocido: ${id}`);
    if (this.downloading.has(id)) throw new Error(`Ya se está descargando ${id}`);

    const controller = new AbortController();
    this.downloading.set(id, controller);
    const dest = modelFile(this.opts.home, model);
    const mmDest = mmprojFile(this.opts.home, model);
    const token = process.env.HF_TOKEN || process.env.HUGGING_FACE_HUB_TOKEN;

    this.store.upsert({ ...model, downloaded: false, progress: 0, error: undefined });
    this.progress.set(id, 0);
    this.emit({
      type: "model",
      model: { ...model, downloaded: false, downloading: true, progress: 0, error: undefined },
    });

    let mainReceived = 0;
    let mmReceived = 0;
    let mainComplete = false;
    let lastEmit = 0;

    try {
      // Hugging Face exposes the exact LFS size and sha256; catalog sizes are
      // only approximate, so never trust the byte count from the catalogue.
      const hf = await hfFileInfo(model.repo, model.file, token);
      const hfMm = model.mmprojFile
        ? await hfFileInfo(model.repo, model.mmprojFile, token)
        : undefined;
      const mainSize = hf.size ?? model.sizeBytes;
      const mmSize = hfMm?.size ?? model.mmprojSizeBytes;
      const total = (mainSize ?? 0) + (mmDest ? (mmSize ?? 0) : 0);

      const emitProgress = () => {
        const now = Date.now();
        const received = mainReceived + mmReceived;
        if (now - lastEmit < 400 && received !== total) return;
        lastEmit = now;
        const progress = total > 0 ? Math.min(1, received / total) : undefined;
        if (progress !== undefined) this.progress.set(id, progress);
        this.emit({
          type: "model",
          model: {
            ...model,
            sizeBytes: mainSize ?? model.sizeBytes,
            mmprojSizeBytes: mmSize,
            progress,
            downloading: true,
            downloaded: false,
            error: undefined,
          },
        });
      };

      await downloadGgufFile({
        url: hfResolveUrl(model.repo, model.file),
        dest,
        expected: hf.size,
        sha256: hf.sha256,
        token,
        signal: controller.signal,
        onProgress: (received) => {
          mainReceived = received;
          emitProgress();
        },
      });
      mainReceived = (await stat(dest)).size;
      mainComplete = true;
      emitProgress();

      if (mmDest && model.mmprojFile) {
        await downloadGgufFile({
          url: hfResolveUrl(model.repo, model.mmprojFile),
          dest: mmDest,
          expected: hfMm?.size,
          sha256: hfMm?.sha256,
          token,
          signal: controller.signal,
          onProgress: (received) => {
            mmReceived = received;
            emitProgress();
          },
        });
        mmReceived = (await stat(mmDest)).size;
        emitProgress();
      }

      const done: LocalModel = {
        ...model,
        sizeBytes: (await stat(dest)).size,
        ...(mmDest ? { mmprojSizeBytes: (await stat(mmDest)).size } : {}),
        downloaded: true,
        downloading: false,
        progress: 1,
        mmprojMissing: false,
        error: undefined,
      };
      this.store.upsert(done);
      this.emit({ type: "model", model: done });
      return done;
    } catch (err) {
      // Keep the exact size of the main file only if it did finish, so a failed
      // mmproj does not look truncated and a cancelled partial never looks complete.
      const mainStat = await stat(dest).catch(() => null);
      const failed: LocalModel = {
        ...model,
        ...(mainComplete && mainStat ? { sizeBytes: mainStat.size } : {}),
        downloaded: false,
        downloading: false,
        progress: undefined,
        error: (err as Error).message,
      };
      this.store.upsert(failed);
      this.emit({ type: "model", model: failed });
      throw err;
    } finally {
      this.downloading.delete(id);
      this.progress.delete(id);
    }
  }

  cancelDownload(id: string): void {
    this.downloading.get(id)?.abort();
  }

  async addCustom(input: {
    repo: string;
    file?: string;
    mmproj?: string;
    label?: string;
    context?: number;
    vision?: boolean;
  }): Promise<LocalModel> {
    const repo = input.repo.trim().replace(/^https:\/\/huggingface\.co\//, "");
    if (!repo.includes("/")) throw new Error("Formato esperado: usuario/repo");
    const file = input.file?.trim() || (await resolveHfFile(repo));
    // Auto-detect the vision projector unless the user opted out. A repo that
    // ships `mmproj-*.gguf` is a VL model: download it and declare vision.
    let mmproj = input.mmproj?.trim() || undefined;
    if (!mmproj && input.vision !== false) {
      mmproj = await resolveHfMmproj(repo).catch(() => undefined);
    }
    const model: LocalModel = {
      id: slugify(`${repo.split("/")[1]}-${file.replace(/\.gguf$/i, "")}`),
      label: input.label?.trim() || `${repo} · ${file}`,
      repo,
      file,
      context: input.context ?? 8192,
      ...(mmproj ? { mmprojFile: mmproj, vision: true } : {}),
    };
    this.store.upsert(model);
    this.emit({ type: "model", model });
    return model;
  }

  /**
   * Registers a GGUF the user already downloaded (external path).
   * The file stays where it is: nothing is copied or moved.
   */
  async importModel(input: {
    path: string;
    mmprojPath?: string;
    label?: string;
    context?: number;
  }): Promise<LocalModel> {
    const cleaned = input.path.trim().replace(/^"|"$/g, "");
    const file = path.resolve(cleaned);
    const info = await stat(file).catch(() => null);
    if (!info?.isFile()) throw new Error(`No existe el archivo: ${file}`);
    if (!file.toLowerCase().endsWith(".gguf")) {
      throw new Error("El archivo debe ser un .gguf (llama.cpp no carga safetensors directamente)");
    }
    if (!(await isGgufFile(file))) {
      throw new Error(
        "El archivo no empieza por «GGUF»: está corrupto o no es un modelo de llama.cpp. " +
          "Vuelve a descargarlo (si pesa menos de lo esperado, se cortó la descarga).",
      );
    }

    let mmproj: string | undefined;
    let mmprojSize: number | undefined;
    if (input.mmprojPath?.trim()) {
      mmproj = path.resolve(input.mmprojPath.trim().replace(/^"|"$/g, ""));
      const mmprojInfo = await stat(mmproj).catch(() => null);
      if (!mmprojInfo?.isFile()) throw new Error(`No existe el mmproj: ${mmproj}`);
      if (!mmproj.toLowerCase().endsWith(".gguf")) {
        throw new Error("El mmproj debe ser un archivo .gguf");
      }
      if (!(await isGgufFile(mmproj))) {
        throw new Error("El mmproj no empieza por «GGUF»: está corrupto o no es válido");
      }
      mmprojSize = mmprojInfo.size;
    }

    const base = slugify(path.basename(file, path.extname(file))) || "model";
    let id = base;
    let n = 1;
    while (this.store.get(id)) {
      n++;
      id = `${base}-${n}`;
    }

    const model: LocalModel = {
      id,
      label: input.label?.trim() || path.basename(file),
      repo: "local",
      file: path.basename(file),
      context: input.context ?? 8192,
      filePath: file,
      sizeBytes: info.size,
      ...(mmproj
        ? {
            mmprojPath: mmproj,
            mmprojSizeBytes: mmprojSize,
            vision: true,
          }
        : {}),
    };
    this.store.upsert(model);
    this.emit({ type: "model", model: { ...model, downloaded: true } });
    return model;
  }

  remove(id: string): void {
    const model = this.get(id);
    if (model && this.supervisor.status.modelId === id) {
      void this.supervisor.unload();
    }
    if (model && this.helperSupervisor.status.modelId === id) {
      void this.unloadHelper();
    }
    this.store.remove(id);
  }

  /** Marca error del ayudante solo si no hay ningún proceso vivo del que depender. */
  private helperValidationError(message: string): Error {
    if (!this.helperSupervisor.running) {
      this.helperSupervisor.status = {
        state: "error",
        error: message,
        log: this.helperSupervisor.status.log,
      };
      this.emit({ type: "helper_status", status: this.helperSupervisor.status });
    }
    return new Error(message);
  }

  /**
   * Carga el ayudante en RAM/CPU (`-ngl 0 --threads`, sin mmproj ni probe de
   * tools). Una carga a la vez; pedir otra mientras tanto falla con un error
   * claro y nunca pisa el modelo principal.
   */
  async loadHelper(id: string, options: HelperLoadOptions = {}): Promise<RuntimeStatus> {
    const model = this.get(id);
    if (!model) throw this.helperValidationError(`Modelo desconocido: ${id}`);
    if (!model.downloaded) {
      throw this.helperValidationError(`El modelo ${id} no está descargado`);
    }
    if (this.helperBusy) {
      throw new Error("Ya hay una carga o descarga del ayudante en curso");
    }
    this.helperBusy = true;
    this.helperCancelRequested = false;
    try {
      const status = await this.helperSupervisor.load(model, {
        ngl: 0,
        includeMmproj: false,
        context: options.context || this.opts.helper?.context || DEFAULT_HELPER_CONTEXT,
        threads: options.threads || this.opts.helper?.threads || defaultHelperThreads(),
        port: options.port || this.opts.helper?.port || DEFAULT_HELPER_PORT,
      });
      if (this.helperCancelRequested) {
        await this.helperSupervisor.unload();
        this.helperSupervisor.status = {
          state: "idle",
          log: this.helperSupervisor.status.log,
        };
        this.emit({ type: "helper_status", status: this.helperSupervisor.status });
        return this.helperSupervisor.status;
      }
      this.emit({ type: "helper_status", status });
      return status;
    } catch (err) {
      if (this.helperCancelRequested) {
        this.helperSupervisor.status = {
          state: "idle",
          log: this.helperSupervisor.status.log,
        };
        this.emit({ type: "helper_status", status: this.helperSupervisor.status });
        return this.helperSupervisor.status;
      }
      const failure: RuntimeStatus = {
        ...this.helperSupervisor.status,
        state: "error",
        error: (err as Error).message,
      };
      this.helperSupervisor.status = failure;
      this.emit({ type: "helper_status", status: failure });
      throw err;
    } finally {
      this.helperBusy = false;
      this.helperCancelRequested = false;
    }
  }

  async unloadHelper(): Promise<void> {
    if (this.helperBusy) {
      this.helperCancelRequested = true;
      await this.helperSupervisor.unload();
      this.emit({ type: "helper_status", status: this.helperSupervisor.status });
      return;
    }
    await this.helperSupervisor.unload();
    this.emit({ type: "helper_status", status: this.helperSupervisor.status });
  }

  async load(id: string): Promise<RuntimeStatus> {
    const model = this.get(id);
    if (!model) throw new Error(`Modelo desconocido: ${id}`);
    if (!model.downloaded) throw new Error(`El modelo ${id} no está descargado`);
    if (this.primaryBusy) throw new Error("Ya hay una carga en curso");
    this.primaryBusy = true;
    this.primaryCancelRequested = false;
    this.emit({ type: "status", status: this.supervisor.status });
    const cancelToIdle = async (): Promise<RuntimeStatus> => {
      await this.supervisor.unload();
      this.supervisor.status = { state: "idle", log: this.supervisor.status.log };
      this.emit({ type: "status", status: this.supervisor.status });
      return this.supervisor.status;
    };
    try {
      const status = await this.supervisor.load(model);
      if (this.primaryCancelRequested) return await cancelToIdle();
      const probe = await probeToolCalling(
        status.localURL ?? status.baseURL!,
        model.id,
      );
      if (this.primaryCancelRequested) return await cancelToIdle();
      this.emit({
        type: "log",
        line: `probe: ${probe.ok ? "OK" : "fallo"} (${probe.ms} ms) — ${probe.detail}`,
      });
      this.emit({ type: "status", status: this.supervisor.status });
      return this.supervisor.status;
    } catch (err) {
      if (this.primaryCancelRequested) return await cancelToIdle();
      this.emit({ type: "status", status: this.supervisor.status });
      throw err;
    } finally {
      this.primaryBusy = false;
      this.primaryCancelRequested = false;
    }
  }

  async unload(): Promise<void> {
    if (this.primaryBusy) this.primaryCancelRequested = true;
    await this.supervisor.unload();
    this.emit({ type: "status", status: this.supervisor.status });
  }

  /** Descarga principal y ayudante (apagado del servidor). */
  async unloadAll(): Promise<void> {
    await Promise.allSettled([this.unload(), this.unloadHelper()]);
  }

  /** Wire a just-installed llama-server without a restart. */
  setBinaryPath(binaryPath: string | undefined): void {
    this.supervisor.setBinaryPath(binaryPath);
    this.helperSupervisor.setBinaryPath(binaryPath);
    this.emit({ type: "status", status: this.supervisor.status });
  }
}

/** Downloads one GGUF with validation, resuming and one clean retry. */
async function downloadGgufFile(opts: {
  url: string;
  dest: string;
  expected?: number;
  sha256?: string;
  token?: string;
  signal?: AbortSignal;
  onProgress: (received: number, total?: number) => void;
}): Promise<void> {
  let lastError: Error | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await downloadFile(
        opts.url,
        opts.dest,
        ({ received, total }) => opts.onProgress(received, total ?? opts.expected),
        opts.signal,
        opts.token,
        1,
        opts.expected,
      );
      const actual = (await stat(opts.dest)).size;
      if (opts.expected && actual !== opts.expected) {
        throw new Error(`Tamaño incorrecto: ${actual} de ${opts.expected} bytes`);
      }
      if (!(await isGgufFile(opts.dest))) {
        throw new Error("El archivo descargado no es un GGUF válido");
      }
      if (opts.sha256 && (await sha256File(opts.dest)) !== opts.sha256) {
        throw new Error("La descarga no coincide con el checksum de Hugging Face");
      }
      return;
    } catch (err) {
      lastError = err as Error;
      // Al cancelar, conservamos el parcial para poder reanudar más tarde.
      if (opts.signal?.aborted) throw lastError;
      // A resumed file with a corrupt tail can never be fixed by appending,
      // so drop it and retry once from scratch.
      await rm(opts.dest, { force: true }).catch(() => undefined);
    }
  }
  throw lastError ?? new Error("La descarga falló");
}

/** GGUF files start with the ASCII magic `GGUF`. */
export async function isGgufFile(file: string): Promise<boolean> {
  let fh: Awaited<ReturnType<typeof open>> | undefined;
  try {
    fh = await open(file, "r");
    const head = Buffer.alloc(4);
    const { bytesRead } = await fh.read(head, 0, 4, 0);
    return bytesRead === 4 && head.toString("latin1") === "GGUF";
  } catch {
    return false;
  } finally {
    await fh?.close().catch(() => undefined);
  }
}
