import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { downloadFile } from "./download.js";

type Backend = "auto" | "cuda" | "vulkan" | "cpu";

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
async function findRelease(): Promise<{ release: Release; plat: string }> {
  const plat = platformToken();
  const res = await fetch(
    "https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=30",
    {
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": "fragua",
      },
    },
  );
  if (!res.ok) throw new Error(`GitHub HTTP ${res.status} al buscar releases`);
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
 * Downloads a llama.cpp release build and extracts it under `<home>/bin/<tag>`.
 * Returns the absolute path to `llama-server`.
 */
export async function installLlamaServer(
  home: string,
  backend: Backend = "auto",
  onLog: (line: string) => void = () => {},
): Promise<string> {
  const { release, plat } = await findRelease();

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
  await downloadFile(asset.browser_download_url, archive, () => {}, undefined, undefined);

  onLog(`extrayendo en ${dir}`);
  await extractArchive(archive, dir);

  // CUDA builds link against a separately published CUDA runtime pack.
  if (used === "cuda") {
    const version = /cuda-([\d.]+)-([a-z0-9]+)/i.exec(asset.name);
    const cudart = assets.find(
      (a) =>
        /^cudart/i.test(a.name) &&
        (!version ||
          a.name.toLowerCase().includes(`cuda-${version[1]}-${version[2]}`.toLowerCase())),
    );
    if (cudart) {
      const extra = path.join(home, "bin", `${tag}-cudart${ext}`);
      onLog(`descargando runtime CUDA (${(cudart.size / 1e6).toFixed(0)} MB)`);
      await downloadFile(cudart.browser_download_url, extra, () => {}, undefined, undefined);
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
  const size = statSync(exe).size;
  if (size < 1_000_000) {
    throw new Error(`llama-server extraído parece inválido (${size} bytes)`);
  }

  // The archive is ~40-800 MB; keep only the extracted build.
  try {
    rmSync(archive, { force: true });
  } catch {
    // non fatal
  }

  onLog(`llama-server listo (${used}): ${exe}`);
  return exe;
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
