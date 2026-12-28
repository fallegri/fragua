import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { downloadFile } from "./download.js";

export type Backend = "auto" | "cuda" | "vulkan" | "cpu";

interface ReleaseAsset {
  name: string;
  browser_download_url: string;
  size: number;
}

interface Release {
  tag_name: string;
  prerelease?: boolean;
  assets: ReleaseAsset[];
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Estado de la comprobación de actualización de llama.cpp. */
export type LlamaUpdateStatus =
  | "idle"
  | "checking"
  | "up-to-date"
  | "available"
  | "not-installed"
  | "unknown"
  | "offline"
  | "error";

export interface LlamaUpdateInfo {
  status: LlamaUpdateStatus;
  /** Build instalado detectado en la ruta (p. ej. `b13586`). */
  installed: string | null;
  /** Último release compatible con este SO/arquitectura. */
  latest: string | null;
  updateAvailable: boolean;
  checkedAt: string | null;
  error?: string;
}

export interface CheckLlamaUpdateOptions {
  binaryPath?: string | null;
  fetcher?: FetchLike;
  timeoutMs?: number;
}

export type LlamaInstallPhase = "resolving" | "downloading" | "extracting" | "done";

/** Progreso que reporta `installLlamaServer()` mientras descarga y extrae. */
export interface LlamaInstallProgress {
  phase: LlamaInstallPhase;
  /** Tag del release (p. ej. `b2000`). */
  version?: string;
  /** Backend elegido (`vulkan`, `cuda`, `cpu`). */
  backend?: string;
  /** Asset que se está descargando/instalando. */
  asset?: string;
  received?: number;
  total?: number;
  /** 0..1 dentro de la fase actual. */
  progress?: number;
}

export interface InstallLlamaOptions {
  fetcher?: FetchLike;
  onProgress?: (progress: LlamaInstallProgress) => void;
  /** Se espera antes de extraer (p. ej. para detener llama-server). */
  beforeExtract?: () => Promise<void>;
}

export type LlamaInstallStatePhase =
  | "idle"
  | "resolving"
  | "downloading"
  | "extracting"
  | "restarting"
  | "done"
  | "error";

/** Estado completo de una instalación/actualización de llama.cpp en el servidor. */
export interface LlamaInstallState {
  phase: LlamaInstallStatePhase;
  version?: string;
  backend?: string;
  asset?: string;
  received?: number;
  total?: number;
  progress?: number;
  error?: string;
  startedAt?: string;
  finishedAt?: string;
  /** Había modelos activos y se intentó reiniciarlos tras instalar. */
  restarted?: boolean;
  /** Aviso si algún modelo activo no se pudo recargar. */
  restartError?: string;
}

class ReleaseHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ReleaseHttpError";
  }
}

const ARCHIVE = /\.(zip|tar\.gz)$/i;

export function hasNvidia(): boolean {
  try {
    return spawnSync("nvidia-smi", ["-L"], { windowsHide: true }).status === 0;
  } catch {
    return false;
  }
}

function platformToken(): string {
  if (process.platform === "win32") return "win";
  if (process.platform === "darwin") return "macos";
  return "ubuntu";
}

/** Release assets are published per CPU arch; pick the one matching this host. */
function archTokens(): string[] {
  if (process.arch === "arm64") return ["arm64", "aarch64"];
  if (process.arch === "ia32") return ["x86", "i686"];
  return ["x64", "x86_64", "amd64"];
}

/**
 * The `/releases/latest` endpoint points at a source-only tag, while the actual
 * binaries are published as `bNNNNN` releases. Scan recent releases and pick the
 * newest one that ships a build for this platform.
 */
async function findRelease(
  fetcher: FetchLike = fetch,
  timeoutMs = 10_000,
): Promise<{ release: Release; plat: string }> {
  const plat = platformToken();
  const res = await fetcher(
    "https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=30",
    {
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": "fragua",
      },
      signal: AbortSignal.timeout(timeoutMs),
    },
  );
  if (!res.ok) {
    throw new ReleaseHttpError(res.status, `GitHub HTTP ${res.status} al buscar releases`);
  }
  const releases = (await res.json()) as Release[];

  const release = releases.find((r) =>
    r.assets.some(
      (a) =>
        /^llama-/i.test(a.name) &&
        ARCHIVE.test(a.name) &&
        a.name.toLowerCase().includes(`-bin-${plat}-`) &&
        archTokens().some((t) => a.name.toLowerCase().includes(t)),
    ),
  );
  if (!release) {
    throw new Error(
      `No encontré builds de llama.cpp para ${plat} en los últimos ${releases.length} releases`,
    );
  }
  return { release, plat };
}

/**
 * Extrae el build instalado de una ruta creada por Fragua:
 * `<home>/bin/<tag>-<backend>/...` (o un zip oficial `llama-<tag>-...`).
 */
export function buildFromBinaryPath(binaryPath?: string | null): string | null {
  if (!binaryPath) return null;
  const parts = binaryPath.replace(/\\/g, "/").split("/").filter(Boolean);
  for (let i = 0; i < parts.length - 1; i++) {
    if (parts[i]!.toLowerCase() !== "bin") continue;
    const match = /^(b\d+)(?:[-_].*)?$/i.exec(parts[i + 1]!);
    if (match) return match[1]!.toLowerCase();
  }
  for (const part of parts) {
    const match = /^llama-(b\d+)(?:[-_].*)?$/i.exec(part);
    if (match) return match[1]!.toLowerCase();
  }
  return null;
}

function buildNumber(tag: string): number | null {
  const match = /^b?(\d+)$/i.exec(tag.trim());
  return match ? Number(match[1]) : null;
}

/** `true` si `latest` es más nuevo que `installed` (o distinto si no son numéricos). */
export function isNewerLlamaBuild(latest: string, installed: string): boolean {
  const a = buildNumber(latest);
  const b = buildNumber(installed);
  if (a !== null && b !== null) return a > b;
  return latest.trim().toLowerCase() !== installed.trim().toLowerCase();
}

/**
 * Comprueba si hay un release de llama.cpp más nuevo que el build instalado.
 * Nunca lanza: sin red devuelve `offline` y un fallo de GitHub `error`.
 */
export async function checkLlamaUpdate(
  opts: CheckLlamaUpdateOptions = {},
): Promise<LlamaUpdateInfo> {
  const binaryPath = opts.binaryPath ?? null;
  const installed = buildFromBinaryPath(binaryPath);
  const checkedAt = new Date().toISOString();
  const base: LlamaUpdateInfo = {
    status: "idle",
    installed,
    latest: null,
    updateAvailable: false,
    checkedAt,
  };
  if (!binaryPath) {
    return { ...base, status: "not-installed" };
  }
  try {
    const { release } = await findRelease(opts.fetcher ?? fetch, opts.timeoutMs ?? 10_000);
    const latest = release.tag_name.trim() || null;
    if (!installed) {
      return { ...base, status: "unknown", latest };
    }
    if (!latest) {
      return { ...base, status: "unknown" };
    }
    const updateAvailable = isNewerLlamaBuild(latest, installed);
    return {
      ...base,
      status: updateAvailable ? "available" : "up-to-date",
      latest,
      updateAvailable,
    };
  } catch (err) {
    const message = (err as Error)?.message || String(err);
    if (err instanceof ReleaseHttpError) {
      return { ...base, status: "error", error: message };
    }
    return { ...base, status: "offline", error: message };
  }
}

/**
 * Downloads a llama.cpp release build and extracts it under `<home>/bin/<tag>`.
 * Returns the absolute path to `llama-server`.
 */
export async function installLlamaServer(
  home: string,
  backend: Backend = "auto",
  onLog: (line: string) => void = () => {},
  options: InstallLlamaOptions = {},
): Promise<string> {
  const { fetcher = fetch, onProgress, beforeExtract } = options;
  onProgress?.({ phase: "resolving", backend });
  const { release, plat } = await findRelease(fetcher);
  const version = release.tag_name.trim() || undefined;

  const assets = release.assets.filter(
    (a) =>
      ARCHIVE.test(a.name) &&
      a.name.toLowerCase().includes(`-bin-${plat}-`) &&
      archTokens().some((t) => a.name.toLowerCase().includes(t)),
  );
  // The release also ships runtime-only packs (`cudart-…`); full builds start
  // with `llama-…`.
  const builds = assets.filter((a) => /^llama-/i.test(a.name));
  if (!builds.length) throw new Error(`No hay build de llama.cpp para ${plat}`);

  // Vulkan works on NVIDIA too and is ~10x smaller than the CUDA bundle, which
  // is the sane default on older cards (Pascal). CUDA stays selectable.
  const order: string[] =
    backend === "auto"
      ? hasNvidia()
        ? ["vulkan", "cuda", "cpu"]
        : ["vulkan", "cpu"]
      : [backend];

  const match = (b: string) => builds.find((a) => a.name.toLowerCase().includes(`-${b}-`));
  const asset = order.map(match).find(Boolean) ?? builds[0]!;
  const used = order.find((b) => match(b) === asset) ?? "cpu";

  const tag = release.tag_name.replace(/[^a-z0-9._-]+/gi, "-");
  const dir = path.join(home, "bin", `${tag}-${used}`);
  mkdirSync(dir, { recursive: true });
  const ext = asset.name.toLowerCase().endsWith(".tar.gz") ? ".tar.gz" : ".zip";
  const archive = path.join(home, "bin", `${tag}-${used}${ext}`);

  onLog(`descargando ${asset.name} (${(asset.size / 1e6).toFixed(0)} MB)`);
  onProgress?.({
    phase: "downloading",
    version,
    backend: used,
    asset: asset.name,
    received: 0,
    total: asset.size,
    progress: 0,
  });
  await downloadFile(
    asset.browser_download_url,
    archive,
    (p) => {
      const total = p.total ?? asset.size;
      onProgress?.({
        phase: "downloading",
        version,
        backend: used,
        asset: asset.name,
        received: p.received,
        total,
        progress: total > 0 ? Math.min(1, p.received / total) : undefined,
      });
    },
    undefined,
    undefined,
  );

  await beforeExtract?.();
  onLog(`extrayendo en ${dir}`);
  onProgress?.({
    phase: "extracting",
    version,
    backend: used,
    asset: asset.name,
    progress: 1,
  });
  await extractArchive(archive, dir);

  // CUDA builds link against a separately published CUDA runtime pack.
  if (used === "cuda") {
    const cudaVersion = /cuda-([\d.]+)-([a-z0-9]+)/i.exec(asset.name);
    const cudart = assets.find(
      (a) =>
        /^cudart/i.test(a.name) &&
        (!cudaVersion ||
          a.name
            .toLowerCase()
            .includes(`cuda-${cudaVersion[1]}-${cudaVersion[2]}`.toLowerCase())),
    );
    if (cudart) {
      const extra = path.join(home, "bin", `${tag}-cudart${ext}`);
      onLog(`descargando runtime CUDA (${(cudart.size / 1e6).toFixed(0)} MB)`);
      onProgress?.({
        phase: "downloading",
        version,
        backend: used,
        asset: cudart.name,
        received: 0,
        total: cudart.size,
        progress: 0,
      });
      await downloadFile(
        cudart.browser_download_url,
        extra,
        (p) => {
          const total = p.total ?? cudart.size;
          onProgress?.({
            phase: "downloading",
            version,
            backend: used,
            asset: cudart.name,
            received: p.received,
            total,
            progress: total > 0 ? Math.min(1, p.received / total) : undefined,
          });
        },
        undefined,
        undefined,
      );
      onProgress?.({
        phase: "extracting",
        version,
        backend: used,
        asset: cudart.name,
        progress: 1,
      });
      await extractArchive(extra, dir);
      try {
        rmSync(extra, { force: true });
      } catch {
        // non fatal
      }
    } else {
      onLog("aviso: no encontré el runtime CUDA (cudart); si falla, usa vulkan");
    }
  }

  const exe = findFile(dir, process.platform === "win32" ? "llama-server.exe" : "llama-server");
  if (!exe) throw new Error("No encontré llama-server en el paquete descargado");
  assertValidLlamaServer(exe);

  // The archive is ~40-800 MB; keep only the extracted build.
  try {
    rmSync(archive, { force: true });
  } catch {
    // non fatal
  }

  onLog(`llama-server listo (${used}): ${exe}`);
  onProgress?.({
    phase: "done",
    version,
    backend: used,
    asset: asset.name,
    progress: 1,
  });
  return exe;
}

const MIN_SERVER_BYTES = 1_000_000;

function hasExecutableHeader(file: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const head = Buffer.alloc(4);
    const read = readSync(fd, head, 0, 4, 0);
    if (read < 2) return false;
    if (process.platform === "win32") {
      // PE/COFF: "MZ"
      return head[0] === 0x4d && head[1] === 0x5a;
    }
    if (process.platform === "darwin") {
      const magic = head.readUInt32BE(0);
      return [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe].includes(magic);
    }
    return read >= 4 && head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Valida el `llama-server` recién extraído. Desde los builds recientes de
 * llama.cpp para Windows el `.exe` es un lanzador pequeño (~10 KB) y la
 * implementación real vive en `llama-server-impl.dll` (~10 MB), así que el
 * tamaño se comprueba sumando el ejecutable y su DLL compañera.
 */
export function assertValidLlamaServer(exe: string): void {
  const info = statSync(exe);
  if (!info.isFile() || info.size === 0) {
    throw new Error(`llama-server extraído parece inválido (${info.size} bytes)`);
  }
  if (!hasExecutableHeader(exe)) {
    throw new Error(`llama-server extraído no es un ejecutable válido (${info.size} bytes)`);
  }
  let payloadSize = info.size;
  if (process.platform === "win32") {
    const impl = path.join(path.dirname(exe), "llama-server-impl.dll");
    if (existsSync(impl)) {
      const implStat = statSync(impl);
      if (!implStat.isFile() || implStat.size === 0 || !hasExecutableHeader(impl)) {
        throw new Error(`llama-server-impl.dll extraído parece inválido (${implStat.size} bytes)`);
      }
      payloadSize += implStat.size;
    }
  }
  if (payloadSize < MIN_SERVER_BYTES) {
    throw new Error(`llama-server extraído parece inválido (${payloadSize} bytes)`);
  }
}

function extractArchive(archive: string, dest: string): Promise<void> {
  const isZip = archive.toLowerCase().endsWith(".zip");
  const cmd =
    isZip && process.platform === "win32"
      ? {
          file: "powershell.exe",
          args: [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `Expand-Archive -LiteralPath '${archive}' -DestinationPath '${dest}' -Force`,
          ],
        }
      : {
          file: "tar",
          args: ["-xf", archive, "-C", dest],
        };

  return new Promise((resolve, reject) => {
    const child = spawn(cmd.file, cmd.args, { windowsHide: true });
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`extracción terminó con código ${code} (${path.basename(archive)})`)),
    );
  });
}

export function findFile(dir: string, name: string): string | undefined {
  if (!existsSync(dir)) return undefined;
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const info = statSync(full);
    if (info.isDirectory()) {
      const found = findFile(full, name);
      if (found) return found;
    } else if (entry === name) {
      return full;
    }
  }
  return undefined;
}
