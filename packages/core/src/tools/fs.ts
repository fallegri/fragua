import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ToolDef } from "../types.js";
import { hashText, optBool, optNum, optStr, resolveInside, str } from "./util.js";

const MAX_READ_BYTES = 2 * 1024 * 1024;

export const readFileTool: ToolDef = {
  name: "read_file",
  description:
    "Lee un archivo de texto del workspace y devuelve sus líneas numeradas. Usa offset/limit para archivos grandes.",
  mutating: false,
  schema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Ruta relativa al workspace" },
      offset: { type: "number", description: "Primera línea (1-based)" },
      limit: { type: "number", description: "Máximo de líneas (por defecto 800)" },
    },
    required: ["path"],
    additionalProperties: false,
  },
  title: (a) => `leer ${a.path ?? "?"}`,
  async run(args, ctx) {
    const rel = str(args, "path");
    const file = resolveInside(ctx.workspace, rel);
    const info = await stat(file);
    if (info.size > MAX_READ_BYTES) {
      throw new Error(`Archivo demasiado grande (${info.size} bytes)`);
    }
    const offset = Math.max(1, optNum(args, "offset") ?? 1);
    const limit = Math.min(2000, Math.max(1, optNum(args, "limit") ?? 800));
    const text = await readFile(file, "utf8");
    const lines = text.split(/\r?\n/);
    const slice = lines.slice(offset - 1, offset - 1 + limit);
    const body = slice.map((l, i) => `${offset + i}\t${l}`).join("\n");
    const header = `# ${rel} — líneas ${offset}-${offset + slice.length - 1} de ${lines.length}\n`;
    return {
      content: header + body,
      data: { path: rel, hash: hashText(text) },
    };
  },
};

export const writeFileTool: ToolDef = {
  name: "write_file",
  description:
    "Crea o sobrescribe un archivo con el contenido indicado. Crea directorios intermedios si faltan.",
  mutating: true,
  schema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Ruta relativa al workspace" },
      content: { type: "string", description: "Contenido completo del archivo" },
      expectedHash: {
        type: "string",
        description: "Hash devuelto por read_file; si el archivo cambió, falla",
      },
    },
    required: ["path", "content"],
    additionalProperties: false,
  },
  title: (a) => `escribir ${a.path ?? "?"}`,
  async run(args, ctx) {
    const rel = str(args, "path");
    const content = args.content;
    if (typeof content !== "string") throw new Error('Falta el argumento "content"');
    const expected =
      typeof args.expectedHash === "string" && args.expectedHash ? args.expectedHash : undefined;
    const file = resolveInside(ctx.workspace, rel);
    const existing = await readFile(file, "utf8").catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
    if (expected !== undefined) {
      const actual = existing === null ? null : hashText(existing);
      if (actual !== expected) {
        throw new Error(
          `El archivo ${rel} cambió desde que lo leíste ` +
            `(esperado ${expected}, actual ${actual ?? "no existe"}). Vuelve a leerlo antes de escribir.`,
        );
      }
    }
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content, "utf8");
    return {
      content: `Escrito ${rel} (${Buffer.byteLength(content)} bytes)`,
      data: {
        path: rel,
        bytes: Buffer.byteLength(content),
        after: content,
        hash: hashText(content),
      },
    };
  },
};

export const editFileTool: ToolDef = {
  name: "edit_file",
  description:
    "Reemplaza una cadena exacta por otra en un archivo. old_string debe aparecer una sola vez (o usar replace_all=true).",
  mutating: true,
  schema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Ruta relativa al workspace" },
      old_string: { type: "string", description: "Texto exacto a reemplazar" },
      new_string: { type: "string", description: "Texto de reemplazo" },
      replace_all: { type: "boolean", description: "Reemplazar todas las apariciones" },
      expectedHash: {
        type: "string",
        description: "Hash devuelto por read_file; si el archivo cambió, falla",
      },
    },
    required: ["path", "old_string", "new_string"],
    additionalProperties: false,
  },
  title: (a) => `editar ${a.path ?? "?"}`,
  async run(args, ctx) {
    const rel = str(args, "path");
    const oldString = args.old_string;
    const newString = args.new_string;
    if (typeof oldString !== "string" || !oldString) {
      throw new Error('"old_string" no puede estar vacío');
    }
    if (typeof newString !== "string") throw new Error('Falta "new_string"');
    const expected =
      typeof args.expectedHash === "string" && args.expectedHash ? args.expectedHash : undefined;
    const file = resolveInside(ctx.workspace, rel);
    const before = await readFile(file, "utf8");
    if (expected !== undefined && hashText(before) !== expected) {
      throw new Error(
        `El archivo ${rel} cambió desde que lo leíste ` +
          `(esperado ${expected}, actual ${hashText(before)}). Vuelve a leerlo antes de editar.`,
      );
    }
    const count = countOccurrences(before, oldString);
    if (count === 0) {
      throw new Error(
        `No se encontró el texto en ${rel}. Copia exactamente el fragmento, incluida la indentación.`,
      );
    }
    if (count > 1 && !optBool(args, "replace_all")) {
      throw new Error(
        `El texto aparece ${count} veces en ${rel}. Añade más contexto o usa replace_all=true.`,
      );
    }
    const after = optBool(args, "replace_all")
      ? before.split(oldString).join(newString)
      : before.replace(oldString, newString);
    await writeFile(file, after, "utf8");
    return {
      content: `Editado ${rel} (${count} reemplazo${count === 1 ? "" : "s"})`,
      data: { path: rel, before, after, hash: hashText(after) },
    };
  },
};

export const listDirTool: ToolDef = {
  name: "list_dir",
  description: "Lista el contenido de un directorio del workspace.",
  mutating: false,
  schema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Ruta relativa (por defecto .)" },
    },
    additionalProperties: false,
  },
  title: (a) => `listar ${a.path ?? "."}`,
  async run(args, ctx) {
    const rel = optStr(args, "path") ?? ".";
    const dir = resolveInside(ctx.workspace, rel);
    const entries = await readdir(dir, { withFileTypes: true });
    const rows = entries
      .filter((e) => e.name !== "node_modules" && e.name !== ".git")
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
      .slice(0, 500)
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
    return {
      content: rows.join("\n") || "(directorio vacío)",
      data: { path: rel, entries: rows },
    };
  },
};

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let i = haystack.indexOf(needle);
  while (i !== -1) {
    count++;
    i = haystack.indexOf(needle, i + needle.length);
  }
  return count;
}
