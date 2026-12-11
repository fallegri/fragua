import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";
import { startMockLlm } from "./mock-llm.js";

const LLM_PORT = 8899;
const API_PORT = 7318;

const home = await mkdtemp(path.join(tmpdir(), "fragua-api-home-"));
const workspace = await mkdtemp(path.join(tmpdir(), "fragua-api-ws-"));
process.env.FRAGUA_HOME = home;
await writeFile(
  path.join(home, "config.json"),
  JSON.stringify({
    defaultModel: "mock/mock-1",
    workspace,
    autoApprove: true,
    providers: [
      {
        id: "mock",
        kind: "openai",
        baseURL: `http://127.0.0.1:${LLM_PORT}/v1`,
        apiKeyEnv: null,
        models: ["mock-1"],
      },
    ],
  }),
);

const llm = await startMockLlm(LLM_PORT);
const { AppState } = await import("../apps/server/src/state.js");
const { createApp } = await import("../apps/server/src/routes.js");

const state = new AppState();
const app = createApp(state);
const server = serve({ fetch: app.fetch, port: API_PORT, hostname: "127.0.0.1" });
const base = `http://127.0.0.1:${API_PORT}`;

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

try {
  const info = (await (await fetch(`${base}/api/info`)).json()) as {
    workspace: string;
  };
  check("info workspace", info.workspace === workspace, info.workspace);

  const models = (await (await fetch(`${base}/api/models`)).json()) as {
    models: { ref: string }[];
  };
  check("modelo registrado", models.models.some((m) => m.ref === "mock/mock-1"));

  const created = (await (
    await fetch(`${base}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mock/mock-1", mode: "build" }),
    })
  ).json()) as { session: { id: string } };
  const sessionId = created.session.id;
  check("sesión creada", Boolean(sessionId), sessionId);

  const res = await fetch(`${base}/api/sessions/${sessionId}/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "crea out.txt" }),
  });
  check("chat responde SSE", res.status === 200 && res.headers.get("content-type")?.includes("event-stream") === true);

  const events: { type: string; [k: string]: unknown }[] = [];
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf("\n\n")) >= 0) {
      const frame = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const line = frame.split("\n").find((l) => l.startsWith("data:"));
      if (!line) continue;
      const data = line.slice(5).trim();
      if (!data || data === "{}") continue;
      try {
        events.push(JSON.parse(data));
      } catch {
        // end/ping frames
      }
    }
  }

  const kinds = events.map((e) => e.type);
  check("run_start", kinds.includes("run_start"));
  check("texto en streaming", kinds.includes("text"));
  check("tool_start", kinds.includes("tool_start"));
  check("tool_end", kinds.includes("tool_end"));
  check("done", kinds.includes("done"));

  const file = await readFile(path.join(workspace, "out.txt"), "utf8");
  check("archivo escrito por el agente", file === "hola", file);

  const detail = (await (await fetch(`${base}/api/sessions/${sessionId}`)).json()) as {
    messages: { role: string }[];
  };
  check(
    "mensajes persistidos",
    detail.messages.length === 4,
    detail.messages.map((m) => m.role).join(","),
  );

  const workspaceTree = (await (await fetch(`${base}/api/workspace`)).json()) as {
    entries: { name: string }[];
  };
  check("workspace tree", workspaceTree.entries.some((e) => e.name === "out.txt"));
} finally {
  server.close();
  llm.close();
  state.runtime.supervisor.unload().catch(() => undefined);
  state.sessions.close();
  await rm(home, { recursive: true, force: true }).catch(() => undefined);
}

console.log(failures ? `\n${failures} fallo(s)` : "\ntodo correcto");
process.exit(failures ? 1 : 0);
