import { randomUUID } from "node:crypto";
import { decide } from "./permissions.js";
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

export interface AgentContext {
  workspace: string;
  mode: Mode;
  autoApprove: boolean;
  signal: AbortSignal;
  onEvent(event: AgentEvent): void;
  approve(request: ApprovalRequest): Promise<boolean>;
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

      const decision = decide(ctx.mode, tool, ctx.autoApprove);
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
