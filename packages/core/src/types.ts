export type Mode = "plan" | "build";

export interface JsonSchema {
  type: "object";
  properties?: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ToolResult {
  id: string;
  name: string;
  content: string;
  isError?: boolean;
}

/** Archivo que el usuario adjunta a un mensaje. */
export interface ChatAttachment {
  /** Nombre original del archivo. */
  name: string;
  /** Ruta relativa al workspace, para que el agente pueda abrirlo. */
  path: string;
  size: number;
  /** Primeras líneas del archivo (solo si es texto). */
  preview?: string;
}

export type ChatMessage =
  | { role: "user"; text: string; attachments?: ChatAttachment[] }
  | { role: "assistant"; text?: string; toolCalls?: ToolCall[] }
  | { role: "tool"; results: ToolResult[] };

export interface ToolOutcome {
  content: string;
  isError?: boolean;
  /** Structured payload the UI can render (diffs, tables, ...). */
  data?: unknown;
}

export interface ToolContext {
  workspace: string;
  signal: AbortSignal;
}

export interface ToolDef {
  name: string;
  description: string;
  schema: JsonSchema;
  /** True if the tool can modify state; denied in plan mode. */
  mutating: boolean;
  /** Human-readable one-liner for the timeline. */
  title(args: Record<string, unknown>): string;
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome>;
}

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
}

export type StreamChunk =
  | { type: "text"; text: string }
  | { type: "tool_call"; call: ToolCall }
  | { type: "done"; usage?: Usage };

export interface StreamRequest {
  system: string;
  messages: ChatMessage[];
  tools: ToolDef[];
  temperature?: number;
  maxTokens?: number;
  signal: AbortSignal;
}

export interface Provider {
  id: string;
  stream(model: string, req: StreamRequest): AsyncIterable<StreamChunk>;
}

export interface ModelInfo {
  ref: string;
  provider: string;
  model: string;
  label: string;
  local?: boolean;
}

export type AgentEvent =
  | { type: "run_start"; runId: string }
  | { type: "text"; delta: string }
  | { type: "assistant"; text?: string; toolCalls?: ToolCall[] }
  | { type: "tool_start"; call: ToolCall; title: string }
  | {
      type: "tool_end";
      call: ToolCall;
      content: string;
      isError?: boolean;
      data?: unknown;
    }
  | { type: "approval"; approvalId: string; call: ToolCall; title: string }
  | { type: "error"; message: string }
  | { type: "done"; usage?: Usage };

export interface ApprovalRequest {
  approvalId: string;
  call: ToolCall;
}
