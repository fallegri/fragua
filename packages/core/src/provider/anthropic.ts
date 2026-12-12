import type {
  ChatMessage,
  Provider,
  StreamChunk,
  StreamRequest,
  Usage,
} from "../types.js";
import { parseToolArgs, sseLines } from "./sse.js";
import {
  attachmentImagePaths,
  readAttachmentImages,
  renderUserContent,
} from "../attachments.js";

type Block = Record<string, unknown>;

export class AnthropicProvider implements Provider {
  constructor(
    public readonly id: string,
    private readonly baseURL: string,
    private readonly apiKey?: string,
  ) {}

  async *stream(model: string, req: StreamRequest): AsyncIterable<StreamChunk> {
    if (!this.apiKey) throw new Error(`${this.id}: falta API key`);
    const url = `${this.baseURL.replace(/\/+$/, "")}/v1/messages`;
    const body: Record<string, unknown> = {
      model,
      max_tokens: req.maxTokens ?? 8192,
      system: req.system,
      messages: await toAnthropicMessages(req.messages, req.workspace, req.vision === true),
      stream: true,
    };
    if (req.tools.length) {
      body.tools = req.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.schema,
      }));
    }
    if (req.temperature !== undefined) body.temperature = req.temperature;

    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": this.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify(body),
        signal: req.signal,
      });
    } catch (err) {
      if (req.signal.aborted) throw err;
      throw new Error(
        `${this.id}: no se pudo conectar con ${this.baseURL} — ${(err as Error).message}`,
      );
    }

    if (!res.ok || !res.body) {
      const detail = await res.text().catch(() => "");
      throw new Error(
        `${this.id}: HTTP ${res.status} ${res.statusText} — ${detail.slice(0, 600)}`,
      );
    }

    let usage: Usage | undefined;
    let tool: { id: string; name: string; json: string } | undefined;
    let toolIndex = -1;

    for await (const line of sseLines(res.body)) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data) continue;

      let ev: any;
      try {
        ev = JSON.parse(data);
      } catch {
        continue;
      }

      switch (ev.type) {
        case "message_start":
          usage = {
            inputTokens: ev.message?.usage?.input_tokens,
            outputTokens: ev.message?.usage?.output_tokens,
          };
          break;
        case "content_block_start":
          if (ev.content_block?.type === "tool_use") {
            toolIndex = ev.index ?? 0;
            tool = { id: ev.content_block.id, name: ev.content_block.name, json: "" };
          }
          break;
        case "content_block_delta":
          if (ev.delta?.type === "text_delta" && ev.delta.text) {
            yield { type: "text", text: ev.delta.text };
          } else if (ev.delta?.type === "input_json_delta" && tool) {
            tool.json += ev.delta.partial_json ?? "";
          }
          break;
        case "content_block_stop":
          if (tool && ev.index === toolIndex) {
            yield {
              type: "tool_call",
              call: {
                id: tool.id,
                name: tool.name,
                args: parseToolArgs(tool.json),
              },
            };
            tool = undefined;
            toolIndex = -1;
          }
          break;
        case "message_delta":
          if (ev.usage?.output_tokens !== undefined) {
            usage = { ...usage, outputTokens: ev.usage.output_tokens };
          }
          break;
        case "error":
          throw new Error(`${this.id}: ${ev.error?.message ?? "stream error"}`);
      }
    }

    yield { type: "done", usage };
  }
}

async function toAnthropicMessages(
  messages: ChatMessage[],
  workspace?: string,
  vision = false,
): Promise<Block[]> {
  const out: Block[] = [];
  const push = (role: "user" | "assistant", content: Block[]) => {
    if (!content.length) return;
    const last = out[out.length - 1];
    if (last && last.role === role) {
      (last.content as Block[]).push(...content);
    } else {
      out.push({ role, content });
    }
  };

  for (const m of messages) {
    if (m.role === "user") {
      const content: Block[] = [
        { type: "text", text: renderUserContent(m.text, m.attachments) },
      ];
      if (vision) {
        for (const attachment of (m.attachments ?? []).filter(
          (a) => attachmentImagePaths(a).length,
        )) {
          for (const image of await readAttachmentImages(attachment, workspace)) {
            content.push({
              type: "image",
              source: { type: "base64", media_type: image.mime, data: image.data },
            });
          }
        }
      }
      push("user", content);
    } else if (m.role === "assistant") {
      const content: Block[] = [];
      if (m.text?.trim()) content.push({ type: "text", text: m.text });
      for (const c of m.toolCalls ?? []) {
        content.push({ type: "tool_use", id: c.id, name: c.name, input: c.args });
      }
      push("assistant", content);
    } else {
      push(
        "user",
        m.results.map((r) => ({
          type: "tool_result",
          tool_use_id: r.id,
          content: r.content,
          ...(r.isError ? { is_error: true } : {}),
        })),
      );
    }
  }
  return out;
}
