import { createServer } from "node:http";

export interface MockLlmPayload {
  model?: string;
  messages?: { role: string; content?: unknown }[];
  [key: string]: unknown;
}

export interface MockLlmToolCall {
  name: string;
  args: Record<string, unknown>;
  id?: string;
}

export interface MockLlmDecision {
  /** Emite una llamada a herramienta (y `finish_reason: tool_calls`). */
  toolCall?: MockLlmToolCall;
  /** Emite texto del asistente. */
  text?: string;
  /** Tokens informados en el frame de cierre (se acumulan en el agente). */
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

export interface MockLlmOptions {
  /** Se invoca con cada cuerpo recibido (pruebas que inspeccionan el prompt). */
  onRequest?: (payload: MockLlmPayload) => void;
  /** Respuesta controlada por prueba (F5: intentos locales, escalado, cola...). */
  decide?: (
    payload: MockLlmPayload,
    requestIndex: number,
  ) => MockLlmDecision | Promise<MockLlmDecision>;
}

/**
 * Minimal OpenAI-compatible streaming endpoint for tests.
 * Default: Turn 1 emits a `write_file` tool call; Turn 2 emits final text.
 */
export function startMockLlm(
  port: number,
  opts: MockLlmOptions = {},
): Promise<ReturnType<typeof createServer>> {
  let requestIndex = 0;
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const payload = JSON.parse(body || "{}") as MockLlmPayload;
        const index = requestIndex++;
        opts.onRequest?.(payload);
        if (opts.decide) {
          Promise.resolve()
            .then(() => opts.decide!(payload, index))
            .then((decision) => {
              res.writeHead(200, { "content-type": "text/event-stream" });
              const usage = decision.usage;
              if (decision.toolCall) {
                const args = JSON.stringify(decision.toolCall.args);
                const mid = Math.floor(args.length / 2);
                const id = decision.toolCall.id ?? `call_${index}`;
                const frames: unknown[] = [
                  { choices: [{ delta: { role: "assistant" } }] },
                  {
                    choices: [
                      {
                        delta: {
                          tool_calls: [
                            {
                              index: 0,
                              id,
                              function: {
                                name: decision.toolCall.name,
                                arguments: args.slice(0, mid),
                              },
                            },
                          ],
                        },
                      },
                    ],
                  },
                  {
                    choices: [
                      {
                        delta: {
                          tool_calls: [
                            { index: 0, function: { arguments: args.slice(mid) } },
                          ],
                        },
                      },
                    ],
                  },
                  {
                    choices: [{ delta: {}, finish_reason: "tool_calls" }],
                    ...(usage ? { usage } : {}),
                  },
                ];
                for (const frame of frames) res.write(`data: ${JSON.stringify(frame)}\n\n`);
              } else {
                const text = decision.text ?? "Hecho.";
                const mid = Math.ceil(text.length / 2);
                res.write(
                  `data: ${JSON.stringify({ choices: [{ delta: { role: "assistant", content: text.slice(0, mid) } }] })}\n\n`,
                );
                res.write(
                  `data: ${JSON.stringify({ choices: [{ delta: { content: text.slice(mid) } }] })}\n\n`,
                );
                res.write(
                  `data: ${JSON.stringify({
                    choices: [{ delta: {}, finish_reason: "stop" }],
                    ...(usage ? { usage } : {}),
                  })}\n\n`,
                );
              }
              res.write("data: [DONE]\n\n");
              res.end();
            })
            .catch((err) => {
              if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: { message: (err as Error).message } }));
            });
          return;
        }

        const messages = payload.messages ?? [];
        const last = messages[messages.length - 1];
        res.writeHead(200, { "content-type": "text/event-stream" });

        if (last?.role === "user") {
          const args = JSON.stringify({ path: "out.txt", content: "hola" });
          const mid = Math.floor(args.length / 2);
          const frames = [
            { choices: [{ delta: { role: "assistant" } }] },
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_1",
                        function: { name: "write_file", arguments: args.slice(0, mid) },
                      },
                    ],
                  },
                },
              ],
            },
            {
              choices: [
                { delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(mid) } }] } },
              ],
            },
            { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
          ];
          for (const frame of frames) res.write(`data: ${JSON.stringify(frame)}\n\n`);
        } else {
          for (const text of ["Hecho", ": archivo creado."]) {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
          }
        }
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}
