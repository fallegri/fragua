import type { ToolDef } from "../types.js";
import { editFileTool, listDirTool, readFileTool, writeFileTool } from "./fs.js";
import { globTool, grepTool } from "./search.js";
import { bashTool } from "./shell.js";
import { gitStatusTool, gitLogTool, gitDiffTool, gitBranchTool } from "./git.js";

export function createTools(): ToolDef[] {
  return [
    readFileTool,
    writeFileTool,
    editFileTool,
    listDirTool,
    globTool,
    grepTool,
    bashTool,
    gitStatusTool,
    gitLogTool,
    gitDiffTool,
    gitBranchTool,
  ];
}

export function toolMap(tools: ToolDef[]): Map<string, ToolDef> {
  return new Map(tools.map((t) => [t.name, t]));
}
