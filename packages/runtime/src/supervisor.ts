import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { findFile } from "./binary.js";
import { endpointForPort, resolveLanIP } from "./network.js";
import { mmprojFile, modelFile } from "./store.js";
import type { LocalModel, RuntimeStatus } from "./types.js";

export interface SupervisorOptions {
  home: string;
  binaryPath?: string;
  port?: number;
  ngl?: number;
  context?: number;
  /** Ranuras `--parallel` por defecto (F5). */
  parallel?: number;
  onLog?: (line: string) => void;
  /** Avisa de cada cambio de estado (loading, ready, error, idle). */
  onStatus?: (status: RuntimeStatus) => void;
  /**
   * IP de LAN publicada en el endpoint. Si se omite se detecta sola
   * (`os.networkInterfaces()`); `null` desactiva la publicación y deja solo
   * loopback.
   */
  lanIp?: string | null;
}

export interface LlamaArgsOptions {
  /** Absolute path of the main GGUF. */
  model: string;
  /** Absolute path of the vision projector, when the model has one. */
  mmproj?: string;
  port: number;
  context: number;
  ngl: number;
  /** Ranuras concurrentes (`--parallel`); si se omite no se pasa el flag. */
  parallel?: number;
  /** Hilos de CPU (`--threads`); si se omite, decide llama.cpp. */
  threads?: number;
  /** Interfaz de escucha (`--host`); por defecto solo loopback. */
  host?: string;
}

/** Opciones de carga de un supervisor (el principal y el ayudante las usan). */
export interface LlamaLoadOptions {
  /** Capas en GPU (`-ngl`); el ayudante usa 0. */
  ngl?: number;
  context?: number;
  parallel?: number;
  threads?: number;
  /** `false` ignora el mmproj aunque el modelo lo tenga (ayudante sin visión). */
  includeMmproj?: boolean;
  /** Puerto base para buscar uno libre; por defecto el del supervisor. */
  port?: number;
}

/** Contexto efectivo de carga: override explícito > configurado > del modelo > 8192. */
export function resolveLoadContext(opts: {
  requested?: number;
  configured?: number;
  model?: number;
}): number {
  return opts.requested || opts.configured || opts.model || 8192;
}

/** Args for llama-server; separated so they can be tested without a binary. */
export function buildLlamaArgs(opts: LlamaArgsOptions): string[] {
  const hasParallel =
    opts.parallel !== undefined && Number.isFinite(opts.parallel) && opts.parallel >= 1;
  const parallel = hasParallel ? Math.floor(opts.parallel!) : 1;
  const args = [
    "--model",
    opts.model,
    "--host",
    opts.host ?? "127.0.0.1",
    "--port",
    String(opts.port),
    "--jinja",
    // llama.cpp reparte `--ctx-size` entre las ranuras de `--parallel`; aquí
    // `opts.context` es el contexto por ranura, así que se multiplica.
    "--ctx-size",
    String(opts.context * parallel),
  ];
  if (opts.mmproj) args.push("--mmproj", opts.mmproj);
  args.push("-ngl", String(opts.ngl));
  if (hasParallel) {
    args.push("--parallel", String(parallel));
  }
  if (opts.threads !== undefined && Number.isFinite(opts.threads) && opts.threads > 0) {
    args.push("--threads", String(opts.threads));
  }
  return args;
}

export class LlamaSupervisor {
  status: RuntimeStatus = { state: "idle", log: [] };
  private child?: ChildProcess;
  private binaryPath?: string;
  private defaultParallel?: number;
  private defaultContext?: number;

  constructor(private readonly opts: SupervisorOptions) {
    this.binaryPath = opts.binaryPath;
    this.defaultParallel = opts.parallel;
    this.defaultContext = opts.context;
  }

  /** Cambia `--parallel` por defecto (se aplica en la próxima carga). */
  setParallel(parallel: number | undefined): void {
    this.defaultParallel =
      typeof parallel === "number" && Number.isFinite(parallel) && parallel >= 1
        ? Math.floor(parallel)
        : undefined;
  }

  /** Cambia el contexto por defecto (se aplica en la próxima carga). */
  setContext(context: number | undefined): void {
    this.defaultContext =
      typeof context === "number" && Number.isFinite(context) && context > 0
        ? Math.floor(context)
        : undefined;
  }

  get running(): boolean {
    return this.status.state === "ready" || this.status.state === "loading";
  }

  /** Allows wiring a freshly installed binary without restarting the server. */
  setBinaryPath(binaryPath: string | undefined): void {
    this.binaryPath = binaryPath;
  }

  resolveBinary(): string | undefined {
    const explicit =
      this.binaryPath || process.env.FRAGUA_LLAMA_SERVER || process.env.CODEAI_LLAMA_SERVER;
    if (explicit && existsSync(explicit)) return explicit;
    const name = process.platform === "win32" ? "llama-server.exe" : "llama-server";
    const flat = path.join(this.opts.home, "bin", name);
    if (existsSync(flat)) return flat;
    // Release packs extract into bin/<tag>/llama-server.exe.
    return findFile(path.join(this.opts.home, "bin"), name);
  }

  async load(model: LocalModel, loadOpts: LlamaLoadOptions = {}): Promise<RuntimeStatus> {
    await this.unload();

    const binary = this.resolveBinary();
    if (!binary) {
      throw new Error(
        "Falta llama-server: usa «Descargar llama.cpp» en Modelos locales " +
          `(o define FRAGUA_LLAMA_SERVER / colócalo en ${path.join(this.opts.home, "bin")}).`,
      );
    }
    const file = modelFile(this.opts.home, model);
    if (!existsSync(file)) throw new Error(`El modelo ${model.id} no está descargado`);

    const includeMmproj = loadOpts.includeMmproj !== false;
    const mmproj = includeMmproj ? mmprojFile(this.opts.home, model) : undefined;
    if (includeMmproj && mmproj && !existsSync(mmproj)) {
      throw new Error(
        `Falta el mmproj de ${model.id} (es un modelo con visión): ` +
          "vuelve a descargar el modelo o importa el mmproj junto al GGUF.",
      );
    }

    const context = resolveLoadContext({
      requested: loadOpts.context,
      configured: this.defaultContext,
      model: model.context,
    });
    const ngl = loadOpts.ngl ?? this.opts.ngl ?? 99;
    const rawParallel = loadOpts.parallel ?? this.defaultParallel ?? 1;
    const parallel =
      Number.isFinite(rawParallel) && rawParallel >= 1 ? Math.floor(rawParallel) : 1;
    const threads =
      loadOpts.threads !== undefined && Number.isFinite(loadOpts.threads) && loadOpts.threads > 0
        ? loadOpts.threads
        : undefined;
    // Publicamos el endpoint con la IP de LAN del servidor para que otros
    // equipos puedan usarlo; el propio servidor sigue hablando por loopback.
    const lanIp = resolveLanIP(this.opts.lanIp);
    const port = await findFreePort(
      loadOpts.port ?? this.opts.port ?? 8123,
      lanIp ? "0.0.0.0" : "127.0.0.1",
    );
    const { host, baseURL, localURL } = endpointForPort(port, lanIp);
    const args = buildLlamaArgs({
      model: file,
      mmproj,
      port,
      context,
      ngl,
      parallel,
      threads,
      host,
    });

    const child = spawn(binary, args, { windowsHide: true });
    this.child = child;
    this.status = {
      state: "loading",
      modelId: model.id,
      modelLabel: model.label,
      modelFile: file,
      port,
      pid: child.pid,
      startedAt: new Date().toISOString(),
      context,
      ngl,
      parallel,
      ...(threads !== undefined ? { threads } : {}),
      log: [],
    };
    this.emitStatus();
    this.log(`$ ${binary} ${args.join(" ")}`);

    const forward = (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split(/\r?\n/)) this.log(line);
    };
    child.stdout?.on("data", forward);
    child.stderr?.on("data", forward);
    child.on("exit", (code) => {
      if (this.status.state === "loading" || this.status.state === "ready") {
        this.status = {
          ...this.status,
          state: "error",
          error: `llama-server terminó (código ${code ?? "?"})`,
        };
        this.emitStatus();
      }
    });

    try {
      await waitHealth(port, 300_000, () => this.child?.exitCode === null);
    } catch (err) {
      await this.unload();
      this.status = {
        state: "error",
        error: (err as Error).message,
        log: this.status.log,
      };
      this.emitStatus();
      throw err;
    }

    this.status = {
      ...this.status,
      state: "ready",
      modelId: model.id,
      modelLabel: model.label,
      modelFile: file,
      port,
      baseURL,
      localURL,
      context,
      ngl,
      parallel,
      log: this.status.log,
    };
    this.emitStatus();
    return this.status;
  }

  async unload(): Promise<void> {
    const child = this.child;
    this.child = undefined;
    if (child?.pid) {
      killTree(child);
      await sleep(300);
    }
    this.status = { state: "idle", log: this.status.log };
    this.emitStatus();
  }

  private emitStatus(): void {
    this.opts.onStatus?.(this.status);
  }

  private log(line: string): void {
    const text = line.trim();
    if (!text) return;
    this.status.log = [...this.status.log.slice(-199), text];
    this.opts.onLog?.(text);
  }
}

export async function probeToolCalling(
  baseURL: string,
  model: string,
): Promise<{ ok: boolean; ms: number; detail: string }> {
  const started = Date.now();
  try {
    const res = await fetch(`${baseURL}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "Usa la herramienta ping." }],
        tools: [
          {
            type: "function",
            function: {
              name: "ping",
              description: "Devuelve pong",
              parameters: { type: "object", properties: {}, additionalProperties: false },
            },
          },
        ],
        tool_choice: "auto",
        max_tokens: 64,
        temperature: 0,
      }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) {
      return { ok: false, ms: Date.now() - started, detail: `HTTP ${res.status}` };
    }
    const json = (await res.json()) as {
      choices?: { message?: { tool_calls?: unknown[] } }[];
    };
    const calls = json.choices?.[0]?.message?.tool_calls?.length ?? 0;
    return {
      ok: calls > 0,
      ms: Date.now() - started,
      detail: calls > 0 ? "tool calling OK" : "el modelo no emitió tool_calls",
    };
  } catch (err) {
    return { ok: false, ms: Date.now() - started, detail: (err as Error).message };
  }
}

export async function findFreePort(
  start: number,
  host = "127.0.0.1",
): Promise<number> {
  for (let port = start; port < start + 50; port++) {
    if (await isFree(port, host)) return port;
  }
  throw new Error(`Sin puerto libre a partir de ${start}`);
}

function isFree(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => server.close(() => resolve(true)));
    server.listen(port, host);
  });
}

async function waitHealth(
  port: number,
  timeoutMs: number,
  alive: () => boolean,
): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (!alive()) throw new Error("llama-server se cerró durante la carga");
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(2000),
      });
      if (res.ok) return;
    } catch {
      // not ready yet
    }
    await sleep(1000);
  }
  throw new Error("Timeout esperando a llama-server (300s)");
}

function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
  } else {
    try {
      child.kill("SIGKILL");
    } catch {
      // already dead
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
