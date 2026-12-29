import { createServer } from "node:http";

export interface MockLlmOptions {
  /** Se invoca con cada cuerpo recibido (pruebas que inspeccionan el prompt). */
  onRequest?: (payload: {
    messages?: { role: string; content?: unknown }[];
    [key: string]: unknown;
  }) => void;
}

/**
 * Minimal OpenAI-compatible streaming endpoint for tests.
 * Turn 1: emits a `write_file` tool call. Turn 2: emits final text.
 */
export function startMockLlm(
  port: number,
  opts: MockLlmOptions = {},
): Promise<ReturnType<typeof createServer>> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const payload = JSON.parse(body || "{}") as {
          messages?: { role: string; content?: unknown }[];
        };
        opts.onRequest?.(payload);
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
