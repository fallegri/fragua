import { glob as fsGlob } from "node:fs/promises";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { ToolDef } from "../types.js";
import { optBool, optNum, optStr, resolveInside, str, truncate } from "./util.js";

const IGNORED = /(^|[\\/])(node_modules|\.git|dist|\.next|target|\.venv)([\\/]|$)/;
const MAX_FILE_BYTES = 2 * 1024 * 1024;

export const globTool: ToolDef = {
  name: "glob",
  description:
    "Busca archivos por patrón glob (p. ej. **/*.ts). Devuelve rutas relativas al directorio indicado.",
  mutating: false,
  schema: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Patrón glob" },
      path: { type: "string", description: "Directorio base (por defecto .)" },
      max: { type: "number", description: "Máximo de resultados (por defecto 500)" },
    },
    required: ["pattern"],
    additionalProperties: false,
  },
  title: (a) => `glob ${a.pattern ?? "?"}`,
  async run(args, ctx) {
    const pattern = str(args, "pattern");
    const base = resolveInside(ctx.workspace, optStr(args, "path") ?? ".");
    const max = Math.min(2000, Math.max(1, optNum(args, "max") ?? 500));
    const out: string[] = [];
    for await (const entry of fsGlob(pattern, { cwd: base })) {
      const rel = entry.replace(/\\/g, "/");
      if (IGNORED.test(rel)) continue;
      out.push(rel);
      if (out.length >= max) break;
    }
    return {
      content: out.length ? out.join("\n") : "Sin resultados",
      data: { files: out },
    };
  },
};

export const grepTool: ToolDef = {
  name: "grep",
  description:
    "Busca una expresión regular en el contenido de archivos. Devuelve archivo:línea: texto.",
  mutating: false,
  schema: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Expresión regular" },
      path: { type: "string", description: "Directorio base (por defecto .)" },
      include: { type: "string", description: "Glob de archivos (por defecto **/*)" },
      ignore_case: { type: "boolean", description: "Ignorar mayúsculas" },
      max: { type: "number", description: "Máximo de coincidencias (por defecto 200)" },
    },
    required: ["pattern"],
    additionalProperties: false,
  },
  title: (a) => `grep ${a.pattern ?? "?"}`,
  async run(args, ctx) {
    const raw = str(args, "pattern");
    const flags = optBool(args, "ignore_case") ? "i" : "";
    const re = new RegExp(raw, flags);
    const base = resolveInside(ctx.workspace, optStr(args, "path") ?? ".");
    const include = optStr(args, "include") ?? "**/*";
    const max = Math.min(1000, Math.max(1, optNum(args, "max") ?? 200));

    const results: string[] = [];
    for await (const entry of fsGlob(include, { cwd: base })) {
      if (IGNORED.test(entry)) continue;
      const full = path.join(base, entry);
      try {
        const info = await stat(full);
        if (!info.isFile() || info.size > MAX_FILE_BYTES) continue;
        const text = await readFile(full, "utf8");
        if (text.includes("\u0000")) continue;
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]!;
          if (!re.test(line)) continue;
          results.push(`${entry.replace(/\\/g, "/")}:${i + 1}: ${truncate(line.trim(), 300)}`);
          if (results.length >= max) break;
        }
      } catch {
        // unreadable file: skip
      }
      if (results.length >= max) break;
    }
    return {
      content: results.length ? results.join("\n") : "Sin coincidencias",
      data: { matches: results },
    };
  },
};
