// @ts-nocheck
import { execFile } from "node:child_process";
import type { ToolDef } from "../types.js";
import { resolveInside } from "./util.js";

const gitCmd = process.platform === "win32" ? "git.cmd" : "git";

function git(args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(gitCmd, args, { cwd, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`git error: ${stderr || err.message}`));
      } else {
        resolve(stdout || "");
      }
    });
  });
}

// Porcelain status: "XY filename" where XY are 2 chars
function parseStatusLines(output: string): {
  modified: string[];
  untracked: string[];
  staged: string[];
  deleted: string[];
} {
  const modified: string[] = [];
  const untracked: string[] = [];
  const staged: string[] = [];
  const deleted: string[] = [];

  const lines = output.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    if (trimmed.startsWith(" M")) {
      modified.push(trimmed.slice(2).trim());
    } else if (trimmed.startsWith(" A")) {
      staged.push(trimmed.slice(2).trim());
    } else if (trimmed.startsWith(" D")) {
      deleted.push(trimmed.slice(2).trim());
    } else if (trimmed.startsWith("??")) {
      untracked.push(trimmed.slice(2).trim());
    }
  }

  return { modified, untracked, staged, deleted };
}

// Build a formatted block using reduce
function block(prefix: string, items: string[]): string {
  // Use reduce to build the block string
  const result: string[] = [prefix];
  for (let i = 0; i < items.length; i++) {
    result.push("  " + items[i]);
  }
  return result.join("\n") + "\n";
}

export const gitStatusTool: ToolDef = {
  name: "git_status",
  description:
    "Muestra el estado actual del repositorio git (archivos modificados, sin committed, etc.).",
  mutating: false,
  schema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Ruta relativa al workspace (por defecto .)" },
    },
    required: [],
    additionalProperties: false,
  },
  title: (a) => `git status ${a.path ?? "."}`,
  async run(args, ctx) {
    const rel = args.path ?? ".";
    const dir = ctx.workspace === "" ? ctx.workspace : resolveInside(ctx.workspace, rel);
    const output = await git(["status", "--porcelain"], dir);
    const { modified, untracked, staged, deleted } = parseStatusLines(output);
    let body: string = "";
    if (untracked.length > 0) {
      body += block(`Archivos sin tracking`, untracked);
    }
    if (modified.length > 0) {
      body += block(`Modificados`, modified);
    }
    if (staged.length > 0) {
      body += block(`Añadidos al staging`, staged);
    }
    if (deleted.length > 0) {
      body += block(`Eliminados`, deleted);
    }
    if (body === "") body = "Repositorio limpio";
    return { content: body };
  },
};

export const gitLogTool: ToolDef = {
  name: "git_log",
  description: "Muestra el historial de commits del repositorio.",
  mutating: false,
  schema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Ruta relativa al workspace (por defecto .)" },
      n: { type: "number", description: "Número de commits a mostrar (por defecto 10)" },
    },
    required: [],
    additionalProperties: false,
  },
  title: (a) => `git log -${String(a.n ?? 10)}`,
  async run(args, ctx) {
    const rel = args.path ?? ".";
    const dir = ctx.workspace === "" ? ctx.workspace : resolveInside(ctx.workspace, rel);
    const n = Number(args.n ?? 10);
    const output = await git(["log", "--color=never", "--format=%h %s (%an, %ad)", "-n", String(n)], dir);
    const lines: string[] = [];
    for (const line of output.split(/\r?\n/)) {
      const t = line.trim();
      if (t) lines.push(t);
    }
    let body: string = "";
    for (let i = 0; i < lines.length; i++) {
      if (i > 0) body += "\n";
      body += lines[i];
    }
    if (body === "") body = "Sin commits";
    return { content: body };
  },
};

export const gitDiffTool: ToolDef = {
  name: "git_diff",
  description: "Muestra el diff de cambios sin commit en el workspace.",
  mutating: false,
  schema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Ruta relativa al workspace (por defecto .)" },
    },
    required: [],
    additionalProperties: false,
  },
  title: (a) => `git diff`,
  async run(args, ctx) {
    const rel = args.path ?? ".";
    const dir = ctx.workspace === "" ? ctx.workspace : resolveInside(ctx.workspace, rel);
    const output = await git(["diff", "--color=never"], dir);
    return { content: output || "Sin cambios" };
  },
};

export const gitBranchTool: ToolDef = {
  name: "git_branch",
  description: "Muestra la rama actual y las ramas disponibles.",
  mutating: false,
  schema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Ruta relativa al workspace (por defecto .)" },
    },
    required: [],
    additionalProperties: false,
  },
  title: (a) => `git branch`,
  async run(args, ctx) {
    const rel = args.path ?? ".";
    const dir = ctx.workspace === "" ? ctx.workspace : resolveInside(ctx.workspace, rel);
    const output = await git(["branch", "--color=never"], dir);
    const current: string[] = [];
    const all: string[] = [];
    for (const line of output.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      if (t.startsWith("* ")) current.push(t.slice(2));
      else all.push(t);
    }
    const currentStr = current.length > 0 ? current[0] : "ninguna";
    let body: string = `Rama actual: ${currentStr}\nRamas: `;
    for (let i = 0; i < all.length; i++) {
      if (i > 0) body += ", ";
      body += all[i];
    }
    body += "";
    return { content: body };
  },
};
