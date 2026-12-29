import { promises as fsp } from "node:fs";
import type { Dirent } from "node:fs";
import path from "node:path";
import type { UserProviderModel } from "@fragua/core";

export interface TreeEntry {
  name: string;
  path: string;
  type: "dir" | "file";
  children?: TreeEntry[];
}

export const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"]);

/** Extracto legible de un texto (máx. 60 líneas / 6000 caracteres). */
export function previewFromText(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  return trimmed.split(/\r?\n/).slice(0, 60).join("\n").slice(0, 6000);
}

export function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

export function normalizeProviderModels(input: unknown): UserProviderModel[] {
  if (!Array.isArray(input)) return [];
  const out: UserProviderModel[] = [];
  for (const raw of input) {
    if (typeof raw === "string") {
      const id = raw.trim();
      if (id) out.push({ id });
      continue;
    }
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id) continue;
    out.push({
      id,
      ...(typeof item.label === "string" && item.label ? { label: item.label } : {}),
      ...(item.vision === true ? { vision: true } : {}),
      ...(typeof item.context === "number" ? { context: item.context } : {}),
    });
  }
  return out;
}

export interface AttachmentMeta {
  kind?: string;
  mime?: string;
  preview?: string;
  pages?: number;
  images?: string[];
  extracted?: boolean;
}

export async function readAttachmentMeta(
  dir: string,
  filename: string,
): Promise<AttachmentMeta | undefined> {
  try {
    const raw = await fsp.readFile(path.join(dir, `${filename}.meta.json`), "utf8");
    const data = JSON.parse(raw) as AttachmentMeta;
    return data && typeof data === "object" ? data : undefined;
  } catch {
    return undefined;
  }
}

/** Deja solo las rutas de imagen que están dentro de los uploads de la sesión. */
export function safeUploadPaths(
  images: string[] | undefined,
  uploadDir: string,
  workspace: string,
): string[] {
  if (!Array.isArray(images)) return [];
  return images.filter((image) => {
    if (typeof image !== "string") return false;
    const full = path.resolve(workspace, image);
    const rel = path.relative(uploadDir, full);
    return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
  });
}

/** Nombre de archivo inocuo: sin rutas ni caracteres reservados de Windows. */
export function safeFileName(input: string): string {
  const base = path.basename(input.replace(/\\/g, "/"));
  const cleaned = base
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/^\.+/, "")
    .trim();
  return (cleaned || "archivo").slice(0, 120);
}

/** Añade " (2)", " (3)"… si ya existe un archivo con ese nombre. */
export async function uniqueFileName(dir: string, name: string): Promise<string> {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length) || "archivo";
  let candidate = name;
  for (let i = 2; i < 1000; i++) {
    try {
      await fsp.access(path.join(dir, candidate));
      candidate = `${stem} (${i})${ext}`;
    } catch {
      return candidate;
    }
  }
  return `${stem} (${Date.now()})${ext}`;
}

/** Primeras líneas de un archivo de texto; `undefined` si es binario. */
export async function readTextPreview(
  file: string,
  size: number,
): Promise<string | undefined> {
  const length = Math.min(size, 8192);
  if (!length) return undefined;
  const handle = await fsp.open(file, "r");
  try {
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, 0);
    if (buffer.includes(0)) return undefined;
    const text = buffer
      .toString("utf8")
      // Cortar en mitad de un carácter multibyte deja U+FFFD al final.
      .replace(/\uFFFD/g, "")
      .split(/\r?\n/)
      .slice(0, 60)
      .join("\n");
    return text.slice(0, 6000);
  } finally {
    await handle.close();
  }
}

export async function tree(root: string, dir: string, depth: number): Promise<TreeEntry[]> {
  if (depth > 2) return [];
  const skip = new Set(["node_modules", ".git", "dist", ".next", "target", ".venv"]);
  let entries: Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: TreeEntry[] = [];
  for (const entry of entries.slice(0, 200)) {
    if (skip.has(entry.name) || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(root, full).replace(/\\/g, "/");
    if (entry.isDirectory()) {
      out.push({ name: entry.name, path: rel, type: "dir", children: await tree(root, full, depth + 1) });
    } else {
      out.push({ name: entry.name, path: rel, type: "file" });
    }
  }
  return out.sort((a, b) =>
    a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1,
  );
}

