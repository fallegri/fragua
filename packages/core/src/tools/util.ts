import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";

/** Realpath si el path existe (o alguno de sus padres); `undefined` si no. */
function realPathOfExisting(target: string): string | undefined {
  try {
    return realpathSync.native(target);
  } catch {
    try {
      return realpathSync(target);
    } catch {
      return undefined;
    }
  }
}

function isOutside(root: string, full: string): boolean {
  const rel = path.relative(root, full);
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

/**
 * Resolve a user-supplied path and refuse anything outside the workspace.
 * Además del chequeo léxico resuelve `realpath` del ancestro existente para
 * bloquear symlinks/junctions que apunten fuera del worktree (F2.2).
 */
export function resolveInside(workspace: string, p: string): string {
  const root = path.resolve(workspace);
  const rootReal = realPathOfExisting(root) ?? root;
  const full = path.resolve(root, p);
  if (isOutside(root, full)) {
    throw new Error(`Ruta fuera del workspace: ${p}`);
  }
  let probe = full;
  let realExisting: string | undefined;
  while (true) {
    realExisting = realPathOfExisting(probe);
    if (realExisting) break;
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (realExisting && isOutside(rootReal, realExisting)) {
    throw new Error(`Ruta fuera del workspace (symlink/junction): ${p}`);
  }
  return full;
}

/** SHA-256 en hex de un texto (concurrencia optimista de write_file/edit_file). */
export function hashText(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function str(args: Record<string, unknown>, name: string): string {
  const v = args[name];
  if (typeof v !== "string" || !v.length) {
    throw new Error(`El argumento "${name}" debe ser una cadena no vacía`);
  }
  return v;
}

export function optStr(args: Record<string, unknown>, name: string): string | undefined {
  const v = args[name];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw new Error(`El argumento "${name}" debe ser una cadena`);
  return v;
}

export function optNum(args: Record<string, unknown>, name: string): number | undefined {
  const v = args[name];
  if (v === undefined || v === null) return undefined;
  const n = typeof v === "string" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n)) {
    throw new Error(`El argumento "${name}" debe ser un número`);
  }
  return n;
}

export function optBool(args: Record<string, unknown>, name: string): boolean | undefined {
  const v = args[name];
  if (v === undefined || v === null) return undefined;
  if (typeof v === "boolean") return v;
  if (v === "true") return true;
  if (v === "false") return false;
  throw new Error(`El argumento "${name}" debe ser booleano`);
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n… (truncado, ${text.length - max} caracteres más)`;
}
