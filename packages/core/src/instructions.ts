import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readSync,
  type Dirent,
} from "node:fs";
import path from "node:path";
import { homeDir } from "./config.js";

export const AGENTS_FILE = "AGENTS.md";

/** Límites por defecto: acotan el prompt sin truncar guías normales. */
export const DEFAULT_AGENTS_FILE_BYTES = 16 * 1024;
export const DEFAULT_AGENTS_TOTAL_CHARS = 24_000;
export const DEFAULT_AGENTS_MAX_DEPTH = 2;
const MAX_AGENTS_FILES = 24;

const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "coverage",
  "target",
  "vendor",
  ".venv",
  "venv",
  "__pycache__",
]);

export type AgentsScope = "global" | "project" | "subdir";

export interface AgentsInstruction {
  /** Ruta absoluta del AGENTS.md cargado. */
  path: string;
  scope: AgentsScope;
  content: string;
  bytes: number;
  truncated: boolean;
}

export interface DiscoverAgentsOptions {
  /** Directorio global de Fragua; por defecto `homeDir()`. */
  home?: string;
  maxFileBytes?: number;
  maxTotalChars?: number;
  maxSubdirDepth?: number;
  maxFiles?: number;
}

interface RawInstruction extends AgentsInstruction {}

/** Lee como mucho `maxBytes + 1` bytes para detectar truncado sin cargar archivos enormes. */
function readBounded(
  file: string,
  maxBytes: number,
): { content: string; bytes: number; truncated: boolean } | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size === 0) return undefined;
    const length = Math.min(stat.size, maxBytes + 1);
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const n = readSync(fd, buffer, read, length - read, read);
      if (n <= 0) break;
      read += n;
    }
    const truncated = stat.size > maxBytes;
    const slice = buffer.subarray(0, truncated ? maxBytes : read);
    let content = slice.toString("utf8");
    if (truncated) content = content.replace(/\uFFFD+$/, "");
    content = content.replace(/^\uFEFF/, "").trim();
    if (!content) return undefined;
    return { content, bytes: stat.size, truncated };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignorar
      }
    }
  }
}

/** Directorios del "proyecto": raíz git (si existe) y el camino hasta el workspace. */
function projectDirectories(workspace: string): string[] {
  const abs = path.resolve(workspace);
  let dir = abs;
  let gitRoot: string | null = null;
  for (let i = 0; i < 32; i++) {
    try {
      if (existsSync(path.join(dir, ".git"))) {
        gitRoot = dir;
        break;
      }
    } catch {
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (!gitRoot || path.resolve(gitRoot) === abs) return [abs];

  const chain: string[] = [];
  let current = abs;
  for (let i = 0; i < 32; i++) {
    chain.push(current);
    if (path.resolve(current) === path.resolve(gitRoot)) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return chain.reverse();
}

/** Directorios hijos con AGENTS.md (sin ocultos, ruido ni enlaces simbólicos). */
function subdirectories(workspace: string, maxDepth: number, maxFiles: number): string[] {
  const root = path.resolve(workspace);
  const found: string[] = [];

  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth || found.length >= maxFiles) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (found.length >= maxFiles) return;
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
      const child = path.join(dir, entry.name);
      const agents = path.join(child, AGENTS_FILE);
      try {
        if (existsSync(agents)) found.push(agents);
      } catch {
        // ignorar
      }
      walk(child, depth + 1);
    }
  };

  if (maxDepth > 0) walk(root, 1);
  return found;
}

/**
 * Descubre instrucciones AGENTS.md en orden: global (`<home>/AGENTS.md`),
 * proyecto (raíz git → workspace) y subdirectorios del workspace (hasta
 * `maxSubdirDepth`, sin node_modules/.git/ocultos). Aplica límites de tamaño
 * por archivo y total; nunca lanza por un archivo ilegible.
 */
export function discoverAgentsInstructions(
  workspace: string,
  opts: DiscoverAgentsOptions = {},
): AgentsInstruction[] {
  const maxFileBytes = opts.maxFileBytes ?? DEFAULT_AGENTS_FILE_BYTES;
  const maxTotalChars = opts.maxTotalChars ?? DEFAULT_AGENTS_TOTAL_CHARS;
  const maxSubdirDepth = opts.maxSubdirDepth ?? DEFAULT_AGENTS_MAX_DEPTH;
  const maxFiles = opts.maxFiles ?? MAX_AGENTS_FILES;

  const raw: RawInstruction[] = [];
  const seen = new Set<string>();
  const add = (file: string, scope: AgentsScope) => {
    if (raw.length >= maxFiles) return;
    const resolved = path.resolve(file);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) return;
    seen.add(key);
    const data = readBounded(resolved, maxFileBytes);
    if (!data) return;
    raw.push({
      path: resolved,
      scope,
      content: data.content,
      bytes: data.bytes,
      truncated: data.truncated,
    });
  };

  // 1. Global del usuario de Fragua.
  let home: string;
  try {
    home = opts.home ?? homeDir();
  } catch {
    home = "";
  }
  if (home) add(path.join(home, AGENTS_FILE), "global");

  // 2. Proyecto: raíz git hacia el workspace.
  const absWorkspace = path.resolve(workspace);
  for (const dir of projectDirectories(absWorkspace)) {
    add(path.join(dir, AGENTS_FILE), "project");
  }

  // 3. Subdirectorios del workspace (documentación local por carpeta).
  for (const file of subdirectories(absWorkspace, maxSubdirDepth, maxFiles)) {
    add(file, "subdir");
  }

  // Límite total de caracteres: recorta el último archivo que no quepa.
  const out: AgentsInstruction[] = [];
  let remaining = maxTotalChars;
  const noticeReserve = 48;
  for (const item of raw) {
    if (remaining <= 0) break;
    let content = item.content;
    let truncated = item.truncated;
    if (content.length > remaining) {
      content = content.slice(0, Math.max(0, remaining - noticeReserve)).trimEnd();
      truncated = true;
    }
    if (!content) continue;
    out.push({ ...item, content, truncated });
    remaining -= content.length + 48; // margen por la cabecera del bloque
  }
  return out;
}

function scopeLabel(scope: AgentsScope): string {
  if (scope === "global") return "Global";
  if (scope === "project") return "Proyecto";
  return "Subdirectorio";
}

/** Renderiza las instrucciones para inyectarlas en el prompt del sistema. */
export function renderAgentsInstructions(files: AgentsInstruction[]): string {
  return files
    .map((file) => {
      const suffix = file.truncated ? "\n[... instrucciones truncadas por límite de tamaño ...]" : "";
      return `### ${scopeLabel(file.scope)} (${file.path})\n${file.content}${suffix}`;
    })
    .join("\n\n");
}

/** Atajo tolerante a errores: texto listo para el prompt o `undefined`. */
export function loadAgentsPrompt(
  workspace: string,
  opts: DiscoverAgentsOptions = {},
): string | undefined {
  try {
    const files = discoverAgentsInstructions(workspace, opts);
    return files.length ? renderAgentsInstructions(files) : undefined;
  } catch {
    return undefined;
  }
}
