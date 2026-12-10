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

/**
 * Downloads a llama.cpp release build and extracts it under `<home>/bin/<tag>`.
 * Returns the absolute path to `llama-server`.
 */
export async function installLlamaServer(
  home: string,
  backend: Backend = "auto",
  onLog: (line: string) => void = () => {},
): Promise<string> {
  const res = await fetch(
    "https://api.github.com/repos/ggml-org/llama.cpp/releases/latest",
    { headers: { accept: "application/vnd.github+json" } },
  );
  if (!res.ok) throw new Error(`GitHub HTTP ${res.status} al buscar releases`);
  const release = (await res.json()) as {
    tag_name: string;
    assets: ReleaseAsset[];
  };

  const plat = platformToken();
  const order: string[] =
    backend === "auto"
      ? hasNvidia()
        ? ["cuda", "vulkan", "cpu"]
        : ["vulkan", "cpu"]
      : [backend];

  const zips = release.assets.filter(
    (a) => a.name.endsWith(".zip") && a.name.toLowerCase().includes(plat),
  );
  if (!zips.length) throw new Error(`No hay build de llama.cpp para ${plat}`);

  const asset =
    order
      .map((b) => zips.find((a) => a.name.toLowerCase().includes(b)))
      .find(Boolean) ?? zips[0]!;

  const tag = release.tag_name.replace(/[^a-z0-9._-]+/gi, "-");
  const dir = path.join(home, "bin", tag);
  mkdirSync(dir, { recursive: true });
  const zip = path.join(home, "bin", `${tag}.zip`);

  onLog(`descargando ${asset.name} (${(asset.size / 1e6).toFixed(0)} MB)`);
  await downloadFile(asset.browser_download_url, zip, () => {}, undefined, undefined);

  onLog(`extrayendo en ${dir}`);
  await extractZip(zip, dir);

  const exe = findFile(dir, process.platform === "win32" ? "llama-server.exe" : "llama-server");
  if (!exe) throw new Error("No encontré llama-server en el paquete descargado");
  const size = statSync(exe).size;
  if (size < 1_000_000) {
    throw new Error(`llama-server extraído parece inválido (${size} bytes)`);
  }

  // The zip is ~200-400 MB; keep only the extracted build.
  try {
    rmSync(zip, { force: true });
  } catch {
    // non fatal
  }

  onLog(`llama-server listo: ${exe}`);
  return exe;
}

function extractZip(zip: string, dest: string): Promise<void> {
  const cmd =
    process.platform === "win32"
      ? {
          file: "powershell.exe",
          args: [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${dest}' -Force`,
          ],
        }
      : { file: "unzip", args: ["-o", zip, "-d", dest] };

  return new Promise((resolve, reject) => {
    const child = spawn(cmd.file, cmd.args, { windowsHide: true });
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`unzip terminó con código ${code}`)),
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
