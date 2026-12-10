import path from "node:path";

/** Resolve a user-supplied path and refuse anything outside the workspace. */
export function resolveInside(workspace: string, p: string): string {
  const root = path.resolve(workspace);
  const full = path.resolve(root, p);
  const rel = path.relative(root, full);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Ruta fuera del workspace: ${p}`);
  }
  return full;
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
