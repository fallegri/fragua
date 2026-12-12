import type {
  ChatMessage,
  Provider,
  StreamChunk,
  StreamRequest,
  Usage,
} from "../types.js";
import { parseToolArgs, sseLines } from "./sse.js";
import { renderUserContent } from "../attachments.js";

interface OpenAIToolCallDelta {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

export class OpenAIProvider implements Provider {
  constructor(
    public readonly id: string,
    private readonly baseURL: string,
    private readonly apiKey?: string,
  ) {}

  private headers(): Record<string, string> {
    const h: Record<string, string> = { "content-type": "application/json" };
    if (this.apiKey) h.authorization = `Bearer ${this.apiKey}`;
    return h;
  }

  async *stream(model: string, req: StreamRequest): AsyncIterable<StreamChunk> {
    const url = `${this.baseURL.replace(/\/+$/, "")}/chat/completions`;
    const body: Record<string, unknown> = {
      model,
      stream: true,
      messages: toOpenAIMessages(req.system, req.messages),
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

    const res = await fetch(url, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body),
      signal: req.signal,
    });

    if (!res.ok || !res.body) {
      const detail = await res.text().catch(() => "");
      throw new Error(
        describeHttpError(this.id, res.status, res.statusText, detail, model),
      );
    }

    const acc = new Map<number, { id?: string; name: string; args: string }>();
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
          yield { type: "text", text: delta.content };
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

    for (const [idx, cur] of acc) {
      if (!cur.name) continue;
      yield {
        type: "tool_call",
        call: {
          id: cur.id ?? `call_${idx}`,
          name: cur.name,
          args: parseToolArgs(cur.args),
        },
      };
    }
    yield { type: "done", usage };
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

function toOpenAIMessages(
  system: string,
  messages: ChatMessage[],
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  if (system) out.push({ role: "system", content: system });
  for (const m of messages) {
    if (m.role === "user") {
      out.push({
        role: "user",
        content: renderUserContent(m.text, m.attachments),
      });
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
  return out;
}
