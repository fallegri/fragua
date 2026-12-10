import { stat } from "node:fs/promises";
import path from "node:path";
import { CATALOG, resolveHfFile, slugify } from "./catalog.js";
import { downloadFile, hfResolveUrl } from "./download.js";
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
    return merged;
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
    this.store.upsert(model);

    try {
      let lastEmit = 0;
      await downloadFile(
        hfResolveUrl(model.repo, model.file),
        modelFile(this.opts.home, model),
        ({ received, total }) => {
          const now = Date.now();
          if (now - lastEmit < 400 && received !== total) return;
          lastEmit = now;
          const updated: LocalModel = {
            ...model,
            progress: total ? Math.min(1, received / total) : undefined,
            downloaded: false,
          };
          this.emit({ type: "model", model: updated });
        },
        controller.signal,
        process.env.HF_TOKEN || process.env.HUGGING_FACE_HUB_TOKEN,
      );
      const done: LocalModel = { ...model, downloaded: true, progress: 1 };
      this.store.upsert(done);
      this.emit({ type: "model", model: done });
      return done;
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
