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

  // --- Cuentas: sesiones aisladas por usuario ------------------------------

  async function register(email: string, name: string): Promise<string> {
    const res = await fetch(`${base}/api/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, name, password: "password123" }),
    });
    check(`registro ${email}`, res.status === 201, String(res.status));
    const cookies = res.headers.getSetCookie();
    return cookies[0]?.split(";")[0] ?? "";
  }

  const alice = await register("alice@example.com", "Alice");
  const aliceSessions = (await (
    await fetch(`${base}/api/sessions`, { headers: { cookie: alice } })
  ).json()) as { sessions: { id: string }[] };
  check(
    "el owner hereda las sesiones previas",
    aliceSessions.sessions.some((s) => s.id === sessionId),
  );

  const bob = await register("bob@example.com", "Bob");
  const bobSessions = (await (
    await fetch(`${base}/api/sessions`, { headers: { cookie: bob } })
  ).json()) as { sessions: { id: string }[] };
  check("Bob no ve las sesiones de Alice", bobSessions.sessions.length === 0);

  const cross = await fetch(`${base}/api/sessions/${sessionId}`, {
    headers: { cookie: bob },
  });
  check("GET de sesión ajena da 404", cross.status === 404, String(cross.status));
  const crossChat = await fetch(`${base}/api/sessions/${sessionId}/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: bob },
    body: JSON.stringify({ text: "hola" }),
  });
  check("chat en sesión ajena da 404", crossChat.status === 404, String(crossChat.status));

  // --- Adjuntos ------------------------------------------------------------

  const bobCreated = (await (
    await fetch(`${base}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: bob },
      body: JSON.stringify({ model: "mock/mock-1", mode: "build" }),
    })
  ).json()) as { session: { id: string } };

  const form = new FormData();
  form.append(
    "files",
    new Blob(["nombre,edad\nana,34\nluis,41\n"], { type: "text/csv" }),
    "datos.csv",
  );
  const upload = await fetch(`${base}/api/sessions/${bobCreated.session.id}/attachments`, {
    method: "POST",
    headers: { cookie: bob },
    body: form,
  });
  const uploaded = (await upload.json()) as {
    attachments?: { name: string; path: string; size: number }[];
  };
  check(
    "subida de adjunto",
    upload.status === 200 &&
      uploaded.attachments?.[0]?.path ===
        `.fragua/uploads/${bobCreated.session.id}/datos.csv`,
    JSON.stringify(uploaded),
  );

  const attachmentChat = await fetch(
    `${base}/api/sessions/${bobCreated.session.id}/chat`,
    {
      method: "POST",
      headers: { "content-type": "application/json", cookie: bob },
      body: JSON.stringify({
        text: "resume el csv",
        attachments: (uploaded.attachments ?? []).map(({ name, path }) => ({ name, path })),
      }),
    },
  );
  check("chat con adjunto responde", attachmentChat.status === 200);
  await attachmentChat.text();

  const bobDetail = (await (
    await fetch(`${base}/api/sessions/${bobCreated.session.id}`, {
      headers: { cookie: bob },
    })
  ).json()) as {
    messages: {
      role: string;
      text?: string;
      attachments?: { name: string; preview?: string }[];
    }[];
  };
  const withAttachment = bobDetail.messages.find(
    (m) => m.role === "user" && m.attachments?.length,
  );
  check("adjunto persistido en el mensaje", withAttachment?.attachments?.[0]?.name === "datos.csv");
  check(
    "extracto del adjunto",
    Boolean(withAttachment?.attachments?.[0]?.preview?.includes("ana,34")),
    withAttachment?.attachments?.[0]?.preview ?? "",
  );

  const escape = await fetch(`${base}/api/sessions/${bobCreated.session.id}/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: bob },
    body: JSON.stringify({
      text: "intento de fuga",
      attachments: [{ name: "auth.key", path: "../auth.key" }],
    }),
  });
  check("rechaza rutas fuera de uploads", escape.status === 200);
  await escape.text();
  const afterEscape = (await (
    await fetch(`${base}/api/sessions/${bobCreated.session.id}`, {
      headers: { cookie: bob },
    })
  ).json()) as {
    messages: { role: string; text?: string; attachments?: unknown[] }[];
  };
  const escapeMsg = afterEscape.messages.find((m) => m.text === "intento de fuga");
  check("no adjunta archivos fuera de uploads", (escapeMsg?.attachments?.length ?? 0) === 0);
} finally {
  server.close();
  llm.close();
  state.runtime.supervisor.unload().catch(() => undefined);
  state.sessions.close();
  await rm(home, { recursive: true, force: true }).catch(() => undefined);
}

console.log(failures ? `\n${failures} fallo(s)` : "\ntodo correcto");
process.exit(failures ? 1 : 0);
