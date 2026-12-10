import type { Mode, ToolDef } from "./types.js";

export type Decision = "allow" | "ask" | "deny";

export function decide(mode: Mode, tool: ToolDef, autoApprove: boolean): Decision {
  if (!tool.mutating) return "allow";
  if (mode === "plan") return "deny";
  return autoApprove ? "allow" : "ask";
}
