import { existsSync, statSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { homeDir } from "@fragua/core";
import { modelsDir } from "@fragua/runtime";

export interface BrowseEntry {
  name: string;
  path: string;
  type: "dir" | "file";
  sizeBytes?: number;
}

export interface BrowseShortcut {
  label: string;
  path: string;
}

export interface BrowseResult {
  path: string;
  parent: string | null;
  roots: BrowseShortcut[];
  quick: BrowseShortcut[];
  entries: BrowseEntry[];
  truncated: boolean;
}

const MAX_ENTRIES = 500;

function isDirectory(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function roots(): BrowseShortcut[] {
  if (process.platform === "win32") {
    const out: BrowseShortcut[] = [];
    for (let code = 65; code <= 90; code++) {
      const letter = String.fromCharCode(code);
      const drive = `${letter}:\\`;
      if (existsSync(drive)) out.push({ label: `${letter}:`, path: drive });
    }
    return out.length ? out : [{ label: "C:", path: "C:\\" }];
  }
  return [{ label: "/", path: "/" }];
}

function quickShortcuts(workspace: string): BrowseShortcut[] {
  const home = homedir();
  const candidates: BrowseShortcut[] = [
    { label: "Inicio", path: home },
    { label: "Descargas", path: path.join(home, "Downloads") },
    { label: "Escritorio", path: path.join(home, "Desktop") },
    { label: "Documentos", path: path.join(home, "Documents") },
    { label: "Modelos de Fragua", path: modelsDir(homeDir()) },
    { label: "LM Studio", path: path.join(home, ".lmstudio", "models") },
    { label: "LM Studio (caché)", path: path.join(home, ".cache", "lm-studio", "models") },
  ];
  if (workspace) candidates.push({ label: "Workspace", path: workspace });
  const seen = new Set<string>();
  const out: BrowseShortcut[] = [];
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate.path);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (seen.has(key) || !isDirectory(resolved)) continue;
    seen.add(key);
    out.push({ label: candidate.label, path: resolved });
  }
  return out;
}

function resolveDirectory(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim().replace(/^"+|"+$/g, "");
  if (!trimmed) {
    const home = path.resolve(homedir());
    if (isDirectory(home)) return home;
    return roots()[0]?.path ?? home;
  }
  let candidate = trimmed;
  // "C:" a secas significa el directorio actual de esa unidad; "C:\" es su raíz.
  if (process.platform === "win32" && /^[a-zA-Z]:$/.test(candidate)) candidate += "\\";
  const abs = path.resolve(candidate);
  let info;
  try {
    info = statSync(abs);
  } catch {
    throw new Error(`No existe la ruta: ${abs}`);
  }
  if (info.isFile()) return path.dirname(abs);
  if (!info.isDirectory()) throw new Error(`No es una carpeta: ${abs}`);
  return abs;
}

/**
 * Lista carpetas y archivos `.gguf` de una carpeta del equipo servidor.
 * Solo expone metadatos (nombre, ruta, tamaño); no lee el contenido.
 */
export async function browseModels(
  rawPath: string | undefined,
  workspace: string,
): Promise<BrowseResult> {
  const dir = resolveDirectory(rawPath);
  let dirents;
  try {
    dirents = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new Error(
      `No se pudo leer la carpeta ${dir}${code ? ` (${code})` : ""}`,
    );
  }
  const entries: BrowseEntry[] = [];
  for (const entry of dirents) {
    const full = path.join(dir, entry.name);
    let isDir = entry.isDirectory();
    let isFile = entry.isFile();
    if (entry.isSymbolicLink()) {
      try {
        const info = await stat(full);
        isDir = info.isDirectory();
        isFile = info.isFile();
      } catch {
        continue;
      }
    }
    if (isDir) {
      entries.push({ name: entry.name, path: full, type: "dir" });
      continue;
    }
    if (!isFile || !entry.name.toLowerCase().endsWith(".gguf")) continue;
    let sizeBytes: number | undefined;
    try {
      sizeBytes = (await stat(full)).size;
    } catch {
      // sin tamaño si el archivo desaparece mientras se lista
    }
    entries.push({
      name: entry.name,
      path: full,
      type: "file",
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    });
  }
  entries.sort((a, b) =>
    a.type === b.type
      ? a.name.localeCompare(b.name, undefined, { sensitivity: "base" })
      : a.type === "dir"
        ? -1
        : 1,
  );
  const truncated = entries.length > MAX_ENTRIES;
  const parent = path.dirname(dir);
  return {
    path: dir,
    parent: parent === dir ? null : parent,
    roots: roots(),
    quick: quickShortcuts(workspace),
    entries: truncated ? entries.slice(0, MAX_ENTRIES) : entries,
    truncated,
  };
}
