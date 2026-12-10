import { stat, rm, open } from "node:fs/promises";
import path from "node:path";
import { CATALOG, resolveHfFile, slugify } from "./catalog.js";
import {
  downloadFile,
  hfFileInfo,
  hfResolveUrl,
  sha256File,
} from "./download.js";
import { modelFile, ModelStore } from "./store.js";
import { LlamaSupervisor, probeToolCalling } from "./supervisor.js";
import type { LocalModel, RuntimeStatus } from "./types.js";

export type RuntimeEvent =
  | { type: "status"; status: RuntimeStatus }
  | { type: "model"; model: LocalModel }
  | { type: "log"; line: string };

export interface ManagerOptions {
  home: string;
  binaryPath?: string;
  port?: number;
  ngl?: number;
  context?: number;
}

export class RuntimeManager {
  readonly store: ModelStore;
  readonly supervisor: LlamaSupervisor;
  private listeners = new Set<(event: RuntimeEvent) => void>();
  private downloading = new Map<string, AbortController>();

  constructor(private readonly opts: ManagerOptions) {
    this.store = new ModelStore(opts.home);
    this.supervisor = new LlamaSupervisor({
      home: opts.home,
      binaryPath: opts.binaryPath,
      port: opts.port,
      ngl: opts.ngl,
      context: opts.context,
      onLog: (line) => this.emit({ type: "log", line }),
    });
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

  list(): LocalModel[] {
    const saved = new Map(this.store.list().map((m) => [m.id, m]));
    const catalogIds = new Set(CATALOG.map((m) => m.id));
    const merged: LocalModel[] = CATALOG.map((m) => ({ ...m, ...(saved.get(m.id) ?? {}) }));
    for (const model of saved.values()) {
      if (!catalogIds.has(model.id)) merged.push(model);
    }
    // A partial file is expected while a download is running; do not surface
    // it as an error ("incomplete") in that window.
    return merged.map((m) =>
      this.downloading.has(m.id)
        ? { ...m, downloaded: false, error: undefined }
        : m,
    );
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
    const token = process.env.HF_TOKEN || process.env.HUGGING_FACE_HUB_TOKEN;

    this.store.upsert({ ...model, downloaded: false, progress: 0, error: undefined });

    try {
      // Hugging Face exposes the exact LFS size and sha256; catalog sizes are
      // only approximate, so never trust the byte count from the catalogue.
      const hf = await hfFileInfo(model.repo, model.file, token);
      let lastEmit = 0;
      const onProgress = ({ received, total }: { received: number; total?: number }) => {
        const now = Date.now();
        if (now - lastEmit < 400 && received !== total) return;
        lastEmit = now;
        this.emit({
          type: "model",
          model: {
            ...model,
            sizeBytes: hf.size ?? model.sizeBytes,
            progress: total ? Math.min(1, received / total) : undefined,
            downloaded: false,
            error: undefined,
          },
        });
      };

      let lastError: Error | undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await downloadFile(
            hfResolveUrl(model.repo, model.file),
            dest,
            onProgress,
            controller.signal,
            token,
            hf.size ?? model.sizeBytes,
          );
          const actual = (await stat(dest)).size;
          if (hf.size && actual !== hf.size) {
            throw new Error(`Tamaño incorrecto: ${actual} de ${hf.size} bytes`);
          }
          if (!(await isGgufFile(dest))) {
            throw new Error("El archivo descargado no es un GGUF válido");
          }
          if (hf.sha256 && (await sha256File(dest)) !== hf.sha256) {
            throw new Error("La descarga no coincide con el checksum de Hugging Face");
          }
          lastError = undefined;
          break;
        } catch (err) {
          lastError = err as Error;
          // A resumed file with a corrupt tail can never be fixed by appending,
          // so drop it and retry once from scratch.
          await rm(dest, { force: true }).catch(() => undefined);
          if (controller.signal.aborted) throw lastError;
        }
      }
      if (lastError) throw lastError;

      const done: LocalModel = {
        ...model,
        sizeBytes: hf.size ?? (await stat(dest)).size,
        downloaded: true,
        progress: 1,
        error: undefined,
      };
      this.store.upsert(done);
      this.emit({ type: "model", model: done });
      return done;
    } catch (err) {
      const failed: LocalModel = {
        ...model,
        downloaded: false,
        progress: undefined,
        error: (err as Error).message,
      };
      this.store.upsert(failed);
      this.emit({ type: "model", model: failed });
      throw err;
    } finally {
      this.downloading.delete(id);
    }
  }

  cancelDownload(id: string): void {
    this.downloading.get(id)?.abort();
  }

  async addCustom(input: {
    repo: string;
    file?: string;
    label?: string;
    context?: number;
  }): Promise<LocalModel> {
    const repo = input.repo.trim().replace(/^https:\/\/huggingface\.co\//, "");
    if (!repo.includes("/")) throw new Error("Formato esperado: usuario/repo");
    const file = input.file?.trim() || (await resolveHfFile(repo));
    const model: LocalModel = {
      id: slugify(`${repo.split("/")[1]}-${file.replace(/\.gguf$/i, "")}`),
      label: input.label?.trim() || `${repo} · ${file}`,
      repo,
      file,
      context: input.context ?? 8192,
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
    this.store.remove(id);
  }

  async load(id: string): Promise<RuntimeStatus> {
    const model = this.get(id);
    if (!model) throw new Error(`Modelo desconocido: ${id}`);
    this.emit({ type: "status", status: this.supervisor.status });
    try {
      const status = await this.supervisor.load(model);
      const probe = await probeToolCalling(status.baseURL!, model.id);
      this.emit({
        type: "log",
        line: `probe: ${probe.ok ? "OK" : "fallo"} (${probe.ms} ms) — ${probe.detail}`,
      });
      this.emit({ type: "status", status: this.supervisor.status });
      return this.supervisor.status;
    } catch (err) {
      this.emit({ type: "status", status: this.supervisor.status });
      throw err;
    }
  }

  async unload(): Promise<void> {
    await this.supervisor.unload();
    this.emit({ type: "status", status: this.supervisor.status });
  }

  /** Wire a just-installed llama-server without a restart. */
  setBinaryPath(binaryPath: string | undefined): void {
    this.supervisor.setBinaryPath(binaryPath);
    this.emit({ type: "status", status: this.supervisor.status });
  }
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
