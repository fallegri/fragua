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
  /** Texto (se manda un extracto), imagen (visión) o PDF (texto + páginas). */
  kind?: "text" | "image" | "pdf";
  mime?: string;
  /** Primeras líneas del archivo (solo si tiene texto). */
  preview?: string;
  /** PDF: total de páginas del documento. */
  pages?: number;
  /** PDF escaneado: páginas renderizadas a PNG (rutas en el workspace). */
  images?: string[];
};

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
  /** Modo de la sesión: en `build` se permite escribir archivos. */
  mode?: Mode;
  /** Raíz para resolver las rutas de los adjuntos (imágenes). */
  workspace?: string;
  /** Si el modelo acepta imágenes; si no, se omiten y se usa el texto. */
  vision?: boolean;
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
  /** `global`: catálogo del servidor; `mine`: endpoint del propio usuario. */
  scope?: "global" | "mine";
  /** El modelo acepta imágenes. */
  vision?: boolean;
}

/** Motivo determinístico del Circuit Breaker (F5). */
export type EscalationReason = "lint_error" | "type_error" | "test_failure" | "none";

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
  | { type: "done"; usage?: Usage }
  /** F5: intento del Circuit Breaker (local o escalado a frontier). */
  | {
      type: "attempt";
      attempt: number;
      maxLocalAttempts: number;
      modelRef: string;
      phase: "local" | "escalated";
    }
  | { type: "verify_start"; attempt: number; checks: string[] }
  | {
      type: "verify_end";
      attempt: number;
      ok: boolean;
      skipped?: boolean;
      reason?: EscalationReason;
      output?: string;
    }
  | {
      type: "escalation";
      reason: EscalationReason;
      localAttempts: number;
      fromModel: string;
      toModel: string;
      message?: string;
    }
  | { type: "skill_saved"; path: string; name: string }
  /** F5: cola/semáforo de concurrencia del modelo. */
  | {
      type: "queue";
      state: "queued" | "update" | "started" | "left";
      lane: string;
      position: number;
      active: number;
      limit: number;
      runId?: string;
      message?: string;
    };

export interface ApprovalRequest {
  approvalId: string;
  call: ToolCall;
}
