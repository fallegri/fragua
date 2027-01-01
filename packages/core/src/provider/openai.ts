import type {
  ChatMessage,
  Provider,
  StreamChunk,
  StreamRequest,
  Usage,
} from "../types.js";
import { parseToolArgs, sseLines } from "./sse.js";
import { TextToolCallFilter } from "./tool-call-text.js";
import {
  attachmentImagePaths,
  readAttachmentImages,
  renderUserContent,
} from "../attachments.js";

interface OpenAIToolCallDelta {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

export class OpenAIProvider implements Provider {
  private readonly parseTextToolCalls: boolean;
  private readonly toolUseHint: boolean;

  constructor(
    public readonly id: string,
    private readonly baseURL: string,
    private readonly apiKey?: string,
    opts: { parseTextToolCalls?: boolean; toolUseHint?: boolean } = {},
  ) {
    // Los modelos locales pequeños suelen escribir la llamada como texto
    // (` ```json {"name": …}``` `, `<tool_call>…`). En endpoints remotos
    // confiamos solo en `tool_calls` nativo para no ejecutar ejemplos.
    this.parseTextToolCalls = opts.parseTextToolCalls ?? isLoopbackUrl(baseURL);
    // En build, un recordatorio al final del último mensaje del usuario ayuda
    // a que modelos locales pequeños invoquen write_file en vez de pegar código.
    this.toolUseHint = opts.toolUseHint ?? false;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { "content-type": "application/json" };
    if (this.apiKey) h.authorization = `Bearer ${this.apiKey}`;
    return h;
  }

  async *stream(model: string, req: StreamRequest): AsyncIterable<StreamChunk> {
    const url = `${this.baseURL.replace(/\/+$/, "")}/chat/completions`;
    const buildTools =
      req.mode === "build" &&
      this.toolUseHint &&
      req.tools.some((t) => t.name === "write_file" || t.name === "edit_file");
    const body: Record<string, unknown> = {
      model,
      stream: true,
      messages: await toOpenAIMessages(
        req.system,
        req.messages,
        req.workspace,
        req.vision === true,
        buildTools,
      ),
    };
    if (req.tools.length) {
      body.tools = req.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.schema,
        },
      }));
      body.tool_choice = "auto";
    }
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens;

    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: req.signal,
      });
    } catch (err) {
      if (req.signal.aborted) throw err;
      throw new Error(
        `${this.id}: no se pudo conectar con ${this.baseURL} — ${(err as Error).message}. ` +
          `¿Está encendido el equipo que sirve ese modelo y abierto el puerto?`,
      );
    }

    if (!res.ok || !res.body) {
      const detail = await res.text().catch(() => "");
      throw new Error(
        describeHttpError(this.id, res.status, res.statusText, detail, model),
      );
    }

    const acc = new Map<number, { id?: string; name: string; args: string }>();
    const textFilter =
      this.parseTextToolCalls && req.tools.length
        ? new TextToolCallFilter(req.tools.map((t) => t.name))
        : null;
    let usage: Usage | undefined;

    for await (const line of sseLines(res.body)) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;

      let json: any;
      try {
        json = JSON.parse(data);
      } catch {
        continue;
      }
      if (json.error) {
        throw new Error(
          `${this.id}: ${json.error.message ?? JSON.stringify(json.error)}`,
        );
      }

      const choice = json.choices?.[0];
      if (choice) {
        const delta = choice.delta ?? {};
        if (typeof delta.content === "string" && delta.content.length) {
          if (textFilter) {
            const safe = textFilter.push(delta.content);
            if (safe) yield { type: "text", text: safe };
          } else {
            yield { type: "text", text: delta.content };
          }
        }
        if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length) {
          // Local reasoning models: surface as text so the user sees progress.
          yield { type: "text", text: delta.reasoning_content };
        }
        for (const tc of (delta.tool_calls ?? []) as OpenAIToolCallDelta[]) {
          const idx = tc.index ?? 0;
          const cur = acc.get(idx) ?? { name: "", args: "" };
          if (tc.id) cur.id = tc.id;
          if (tc.function?.name) cur.name += tc.function.name;
          if (tc.function?.arguments) cur.args += tc.function.arguments;
          acc.set(idx, cur);
        }
      }
      if (json.usage) {
        usage = {
          inputTokens: json.usage.prompt_tokens,
          outputTokens: json.usage.completion_tokens,
        };
      }
    }

    const extracted = textFilter?.finish();
    if (extracted?.text) yield { type: "text", text: extracted.text };

    let nativeCalls = 0;
    for (const [idx, cur] of acc) {
      if (!cur.name) continue;
      nativeCalls++;
      yield {
        type: "tool_call",
        call: {
          id: cur.id ?? `call_${idx}`,
          name: cur.name,
          args: parseToolArgs(cur.args),
        },
      };
    }
    if (!nativeCalls && extracted?.calls.length) {
      // El agente aplica permisos/modo igual que con una llamada nativa.
      for (let idx = 0; idx < extracted.calls.length; idx++) {
        const call = extracted.calls[idx];
        yield {
          type: "tool_call",
          call: {
            id: `call_text_${idx}`,
            name: call.name,
            args: call.args,
          },
        };
      }
    }
    yield { type: "done", usage };
  }
}

function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "0.0.0.0" ||
      host === "::1" ||
      host === "[::1]"
    );
  } catch {
    return false;
  }
}

/** Mensaje legible; los 404 suelen significar "el modelo no está instalado". */
function describeHttpError(
  provider: string,
  status: number,
  statusText: string,
  detail: string,
  model: string,
): string {
  const missing =
    status === 404 ||
    /model .*not found|no such model|does not exist|model_not_found/i.test(detail);
  if (missing) {
    return (
      `${provider}: el modelo "${model}" no está disponible en ese proveedor. ` +
      `Instálalo/descárgalo allí, o elige otro modelo (por ejemplo uno local ya cargado).`
    );
  }
  return `${provider}: HTTP ${status} ${statusText} — ${detail.slice(0, 600)}`;
}

const BUILD_TOOL_HINT =
  "IMPORTANTE: No escribas bloques de código ni HTML en tu respuesta. " +
  "Tu siguiente mensaje debe ser únicamente la llamada a write_file con el contenido completo del archivo " +
  "(o edit_file para cambios). Después de que la herramienta se ejecute, resume el resultado.";

async function toOpenAIMessages(
  system: string,
  messages: ChatMessage[],
  workspace?: string,
  vision = false,
  buildToolHint = false,
): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  if (system) out.push({ role: "system", content: system });
  for (const m of messages) {
    if (m.role === "user") {
      const withImages = vision
        ? (m.attachments ?? []).filter((a) => attachmentImagePaths(a).length)
        : [];
      if (!withImages.length) {
        out.push({
          role: "user",
          content: renderUserContent(m.text, m.attachments),
        });
      } else {
        const parts: Record<string, unknown>[] = [
          { type: "text", text: renderUserContent(m.text, m.attachments) },
        ];
        for (const attachment of withImages) {
          for (const image of await readAttachmentImages(attachment, workspace)) {
            parts.push({
              type: "image_url",
              image_url: { url: `data:${image.mime};base64,${image.data}` },
            });
          }
        }
        out.push({ role: "user", content: parts });
      }
    } else if (m.role === "assistant") {
      const msg: Record<string, unknown> = {
        role: "assistant",
        content: m.text ?? null,
      };
      if (m.toolCalls?.length) {
        msg.tool_calls = m.toolCalls.map((c) => ({
          id: c.id,
          type: "function",
          function: { name: c.name, arguments: JSON.stringify(c.args) },
        }));
      }
      out.push(msg);
    } else {
      for (const r of m.results) {
        out.push({ role: "tool", tool_call_id: r.id, content: r.content });
      }
    }
  }
  // Refuerzo para modelos locales en modo BUILD: solo cuando el último
  // mensaje es del usuario (no tras resultados de herramientas, donde toca
  // resumir), para que invoque write_file en lugar de pegar el código.
  const lastInput = messages[messages.length - 1];
  if (buildToolHint && lastInput?.role === "user" && out.length) {
    const last = out[out.length - 1];
    if (last?.role === "user") {
      if (typeof last.content === "string") {
        last.content = last.content ? `${last.content}\n\n${BUILD_TOOL_HINT}` : BUILD_TOOL_HINT;
      } else if (Array.isArray(last.content)) {
        const parts = last.content as Record<string, unknown>[];
        const textPart = parts.find((p) => p.type === "text" && typeof p.text === "string");
        if (textPart) textPart.text = `${String(textPart.text)}\n\n${BUILD_TOOL_HINT}`;
        else parts.push({ type: "text", text: BUILD_TOOL_HINT });
      }
    }
  }
  return out;
}
