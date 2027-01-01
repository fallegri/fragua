import { randomUUID } from "node:crypto";
import { decide } from "./permissions.js";
import {
  checkRead,
  checkTool,
  checkWrite,
  emptyScope,
  isHotspot,
  normalizeRelPath,
  type Scope,
} from "./policy.js";
import { truncate } from "./tools/util.js";
import type {
  AgentEvent,
  ApprovalRequest,
  ChatMessage,
  Mode,
  Provider,
  ToolCall,
  ToolDef,
  ToolResult,
  Usage,
} from "./types.js";

export interface AgentClaimsGate {
  acquire(input: {
    projectId: string;
    sessionId: string;
    actorId: string;
    pathKey: string;
    reason?: string | null;
  }): Promise<unknown>;
}

export interface AgentContext {
  workspace: string;
  mode: Mode;
  autoApprove: boolean;
  signal: AbortSignal;
  onEvent(event: AgentEvent): void;
  approve(request: ApprovalRequest): Promise<boolean>;
  /** Alcance de la tarea (F2.2). Si existe, se aplica a cada tool. */
  scope?: Scope;
  projectId?: string;
  sessionId?: string;
  actorId?: string;
  claims?: AgentClaimsGate;
  audit?: (action: string, detail: Record<string, unknown>) => void;
  /** Herramientas que siempre piden aprobación aunque `autoApprove` esté activo. */
  requireApprovalFor?: string[];
  /** `run_bash` solo para owner/admin del servidor o del proyecto (F2.2). */
  isOwnerOrAdmin?: boolean;
}

export interface RunOptions {
  provider: Provider;
  model: string;
  system: string;
  /** Mutated in place: the caller owns persistence. */
  messages: ChatMessage[];
  tools: ToolDef[];
  ctx: AgentContext;
  maxSteps?: number;
  temperature?: number;
  /** El modelo seleccionado acepta imágenes. */
  vision?: boolean;
}

const MAX_MODEL_TOOL_RESULT = 30_000;
const MAX_UI_TOOL_RESULT = 8_000;

export async function runAgent(opts: RunOptions): Promise<string> {
  const { provider, model, system, messages, tools, ctx } = opts;
  const maxSteps = opts.maxSteps ?? 40;
  const byName = new Map(tools.map((t) => [t.name, t]));
  let finalText = "";

  for (let step = 0; step < maxSteps; step++) {
    if (ctx.signal.aborted) throw new Error("Ejecución cancelada");

    let text = "";
    const calls: ToolCall[] = [];
    let usage: Usage | undefined;

    for await (const chunk of provider.stream(model, {
      system,
      messages,
      tools,
      signal: ctx.signal,
      temperature: opts.temperature,
      mode: ctx.mode,
      workspace: ctx.workspace,
      vision: opts.vision,
    })) {
      if (chunk.type === "text") {
        text += chunk.text;
        ctx.onEvent({ type: "text", delta: chunk.text });
      } else if (chunk.type === "tool_call") {
        calls.push(chunk.call);
      } else if (chunk.type === "done") {
        usage = chunk.usage;
      }
    }

    finalText = text;
    const assistant: ChatMessage = {
      role: "assistant",
      ...(text ? { text } : {}),
      ...(calls.length ? { toolCalls: calls } : {}),
    };
    messages.push(assistant);
    ctx.onEvent({
      type: "assistant",
      ...(text ? { text } : {}),
      ...(calls.length ? { toolCalls: calls } : {}),
    });

    if (!calls.length) {
      ctx.onEvent({ type: "done", usage });
      return text;
    }

    const results: ToolResult[] = [];
    for (const call of calls) {
      const tool = byName.get(call.name);
      if (!tool) {
        const content = `Herramienta desconocida: ${call.name}`;
        results.push({ id: call.id, name: call.name, content, isError: true });
        ctx.onEvent({ type: "tool_end", call, content, isError: true });
        continue;
      }

      const denyTool = (content: string) => {
        results.push({ id: call.id, name: call.name, content, isError: true });
        ctx.onEvent({ type: "tool_end", call, content, isError: true });
      };

      // Alcance de la tarea: herramientas, readSet/denySet y writeSet.
      const scope = ctx.scope;
      const rawPath = typeof call.args?.path === "string" ? call.args.path : undefined;
      if (scope) {
        if (checkTool(scope, tool.name) === "deny") {
          const content = `Denegado por el alcance de la tarea: la herramienta "${tool.name}" no está habilitada.`;
          ctx.audit?.("policy.deny", {
            tool: tool.name,
            path: rawPath,
            reason: "tool",
          });
          denyTool(content);
          continue;
        }
        if (rawPath !== undefined) {
          const normalized = normalizeRelPath(rawPath);
          const isWrite = tool.name === "write_file" || tool.name === "edit_file";
          // El manifiesto del proyecto solo lo edita owner/admin (F2.4).
          if (isWrite && normalized === "fragua.project.json" && ctx.isOwnerOrAdmin === false) {
            const content =
              `Denegado por el alcance de la tarea: «${rawPath}» es el manifiesto del proyecto ` +
              `y solo lo edita un owner/admin del proyecto.`;
            ctx.audit?.("policy.deny", {
              tool: tool.name,
              path: normalized,
              reason: "manifest_admin_only",
            });
            denyTool(content);
            continue;
          }
          if (isWrite && checkWrite(scope, normalized) === "deny") {
            const content =
              `Denegado por el alcance de la tarea: «${rawPath}» está fuera del writeSet ` +
              `o en denySet. Elige una ruta permitida.`;
            ctx.audit?.("policy.deny", {
              tool: tool.name,
              path: normalized,
              reason: "writeSet",
            });
            denyTool(content);
            continue;
          }
          const readsPath =
            tool.name === "read_file" ||
            tool.name === "list_dir" ||
            tool.name === "glob" ||
            tool.name === "grep";
          if (!isWrite && readsPath && checkRead(scope, normalized) === "deny") {
            const content =
              `Denegado por el alcance de la tarea: «${rawPath}» está fuera del readSet ` +
              `o en denySet.`;
            ctx.audit?.("policy.deny", {
              tool: tool.name,
              path: normalized,
              reason: "readSet",
            });
            denyTool(content);
            continue;
          }
        }
      }

      // `run_bash` no se delega a un developer/member: exige owner/admin.
      if (tool.name === "run_bash" && ctx.isOwnerOrAdmin === false) {
        const content =
          "Denegado: run_bash requiere autorización de un owner/admin del proyecto.";
        ctx.audit?.("policy.deny", { tool: tool.name, reason: "run_bash_owner_only" });
        denyTool(content);
        continue;
      }

      let decision = decide(ctx.mode, tool, ctx.autoApprove);
      if (decision !== "deny" && ctx.requireApprovalFor?.includes(tool.name)) {
        decision = "ask";
      }
      if (decision === "deny") {
        const content =
          "Denegado: el modo plan es de solo lectura. Cambia a modo build para modificar archivos.";
        results.push({ id: call.id, name: call.name, content, isError: true });
        ctx.onEvent({ type: "tool_end", call, content, isError: true });
        continue;
      }

      if (decision === "ask") {
        const approvalId = `apv_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
        ctx.onEvent({
          type: "approval",
          approvalId,
          call,
          title: safeTitle(tool, call),
        });
        const approved = await ctx.approve({ approvalId, call });
        if (!approved) {
          const content = "El usuario rechazó la acción.";
          results.push({ id: call.id, name: call.name, content, isError: true });
          ctx.onEvent({ type: "tool_end", call, content, isError: true });
          continue;
        }
      }

      // Claim exclusivo antes de escribir en una tarea de proyecto.
      const isWriteTool = tool.name === "write_file" || tool.name === "edit_file";
      if (
        isWriteTool &&
        rawPath !== undefined &&
        ctx.claims &&
        ctx.projectId &&
        ctx.sessionId &&
        ctx.actorId
      ) {
        const normalized = normalizeRelPath(rawPath);
        const reason = isHotspot(scope ?? emptyScope(), normalized) ? "hotspot" : "write";
        try {
          await ctx.claims.acquire({
            projectId: ctx.projectId,
            sessionId: ctx.sessionId,
            actorId: ctx.actorId,
            pathKey: normalized,
            reason,
          });
          ctx.audit?.("claim.acquire", { pathKey: normalized, reason, tool: tool.name });
        } catch (err) {
          const message = (err as Error).message;
          const content = `No se pudo reservar «${normalized}»: ${message}`;
          ctx.audit?.("claim.busy", { pathKey: normalized, error: message });
          denyTool(content);
          continue;
        }
      }

      ctx.onEvent({ type: "tool_start", call, title: safeTitle(tool, call) });
      let outcome: { content: string; isError?: boolean; data?: unknown };
      try {
        outcome = await tool.run(call.args, {
          workspace: ctx.workspace,
          signal: ctx.signal,
        });
      } catch (err) {
        outcome = { content: `Error: ${(err as Error).message}`, isError: true };
      }

      if (tool.name === "run_bash") {
        const data = (outcome.data ?? {}) as { code?: number | null };
        ctx.audit?.("tool.run_bash", {
          command: typeof call.args.command === "string" ? call.args.command : "",
          cwd: ctx.workspace,
          exitCode: data.code ?? null,
          isError: outcome.isError === true,
          output: truncate(outcome.content, 2000),
        });
      }

      ctx.onEvent({
        type: "tool_end",
        call,
        content: truncate(outcome.content, MAX_UI_TOOL_RESULT),
        isError: outcome.isError,
        data: outcome.data,
      });
      results.push({
        id: call.id,
        name: call.name,
        content: truncate(outcome.content, MAX_MODEL_TOOL_RESULT),
        isError: outcome.isError,
      });
    }

    messages.push({ role: "tool", results });
  }

  ctx.onEvent({
    type: "error",
    message: `Límite de ${maxSteps} pasos alcanzado sin respuesta final`,
  });
  return finalText;
}

function safeTitle(tool: ToolDef, call: ToolCall): string {
  try {
    return tool.title(call.args);
  } catch {
    return tool.name;
  }
}
