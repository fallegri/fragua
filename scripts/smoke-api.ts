import { mkdir, mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { startMockLlm } from "./mock-llm.js";

const LLM_PORT = 8899;
const VISION_PORT = 8898;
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

// F4: AGENTS.md global (home), del proyecto (workspace) y uno ignorado en
// node_modules; el mock captura el prompt de sistema enviado al modelo.
const llmSystems: string[] = [];
const llm = await startMockLlm(LLM_PORT, {
  onRequest: (payload) => {
    for (const m of payload.messages ?? []) {
      if (m.role === "system" && typeof m.content === "string") llmSystems.push(m.content);
    }
  },
});
await writeFile(path.join(home, "AGENTS.md"), "REGLA_GLOBAL_F4: responde en español.");
await writeFile(path.join(workspace, "AGENTS.md"), "REGLA_PROYECTO_F4: usa nombres en kebab-case.");
await mkdir(path.join(workspace, "node_modules", "ruido"), { recursive: true });
await writeFile(
  path.join(workspace, "node_modules", "ruido", "AGENTS.md"),
  "REGLA_RUIDO_F4: no debe llegar al prompt.",
);
/** Endpoint que hace de modelo VL: guarda el último cuerpo y responde texto. */
let lastVisionRequest: Record<string, unknown> | null = null;
const visionLlm = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    try {
      lastVisionRequest = JSON.parse(body || "{}") as Record<string, unknown>;
    } catch {
      lastVisionRequest = {};
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(
      `data: ${JSON.stringify({ choices: [{ delta: { content: "Veo la imagen." } }] })}\n\n`,
    );
    res.write("data: [DONE]\n\n");
    res.end();
  });
});
await new Promise<void>((resolve) =>
  visionLlm.listen(VISION_PORT, "127.0.0.1", () => resolve()),
);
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

  const systemPrompt = llmSystems[0] ?? "";
  check(
    "AGENTS.md: global y de proyecto llegan al prompt",
    systemPrompt.includes("REGLA_GLOBAL_F4") && systemPrompt.includes("REGLA_PROYECTO_F4"),
  );
  check(
    "AGENTS.md: node_modules no llega al prompt",
    llmSystems.every((s) => !s.includes("REGLA_RUIDO_F4")),
  );
  check(
    "AGENTS.md: orden global antes que proyecto",
    systemPrompt.indexOf("REGLA_GLOBAL_F4") >= 0 &&
      systemPrompt.indexOf("REGLA_GLOBAL_F4") < systemPrompt.indexOf("REGLA_PROYECTO_F4"),
  );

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

  async function register(email: string, name: string, invite?: string): Promise<string> {
    const res = await fetch(`${base}/api/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email,
        name,
        password: "password123",
        ...(invite ? { invite } : {}),
      }),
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

  const inviteRes = await fetch(`${base}/api/users/invites`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: alice },
    body: JSON.stringify({ email: "bob@example.com", role: "member" }),
  });
  const inviteJson = (await inviteRes.json()) as { invite?: { token: string } };
  check(
    "invitación para Bob",
    inviteRes.status === 201 && Boolean(inviteJson.invite?.token),
    String(inviteRes.status),
  );
  const bob = await register("bob@example.com", "Bob", inviteJson.invite?.token);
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

  // --- PDF y visión --------------------------------------------------------

  const pdfDoc = await PDFDocument.create();
  const pdfPage = pdfDoc.addPage([400, 300]);
  const pdfFont = await pdfDoc.embedFont(StandardFonts.Helvetica);
  pdfPage.drawText("Factura fragua 2026", { x: 40, y: 200, size: 18, font: pdfFont });
  const pdfBytes = await pdfDoc.save();

  const pdfForm = new FormData();
  pdfForm.append("files", new Blob([pdfBytes], { type: "application/pdf" }), "factura.pdf");
  const pdfUpload = await fetch(
    `${base}/api/sessions/${bobCreated.session.id}/attachments`,
    { method: "POST", headers: { cookie: bob }, body: pdfForm },
  );
  const pdfJson = (await pdfUpload.json()) as {
    attachments?: { name: string; path: string; kind?: string; pages?: number; preview?: string; images?: string[] }[];
  };
  const pdfAtt = pdfJson.attachments?.[0];
  check(
    "PDF: tipo y páginas",
    pdfAtt?.kind === "pdf" && pdfAtt.pages === 1,
    JSON.stringify(pdfJson).slice(0, 200),
  );
  check(
    "PDF: texto extraído",
    Boolean(pdfAtt?.preview?.includes("Factura fragua")),
    pdfAtt?.preview ?? "",
  );
  check("PDF: páginas renderizadas", (pdfAtt?.images?.length ?? 0) === 1);

  const pdfChat = await fetch(`${base}/api/sessions/${bobCreated.session.id}/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: bob },
    body: JSON.stringify({
      text: "lee el pdf",
      attachments: [{ name: pdfAtt?.name ?? "factura.pdf", path: pdfAtt?.path ?? "" }],
    }),
  });
  check("chat con PDF (texto) responde", pdfChat.status === 200, String(pdfChat.status));
  await pdfChat.text();

  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nGQAAAAASUVORK5CYII=",
    "base64",
  );
  const imgForm = new FormData();
  imgForm.append("files", new Blob([pngBytes], { type: "image/png" }), "captura.png");
  const imgUpload = await fetch(
    `${base}/api/sessions/${bobCreated.session.id}/attachments`,
    { method: "POST", headers: { cookie: bob }, body: imgForm },
  );
  const imgJson = (await imgUpload.json()) as {
    attachments?: { name: string; path: string; kind?: string }[];
  };
  const imgAtt = imgJson.attachments?.[0];
  check("imagen: se detecta como visión", imgAtt?.kind === "image", JSON.stringify(imgJson));

  const imgChat = await fetch(`${base}/api/sessions/${bobCreated.session.id}/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: bob },
    body: JSON.stringify({
      text: "mira la imagen",
      model: "mock/mock-1",
      attachments: [{ name: imgAtt?.name ?? "captura.png", path: imgAtt?.path ?? "" }],
    }),
  });
  check(
    "imagen sin visión da error claro",
    imgChat.status === 400,
    String(imgChat.status),
  );
  await imgChat.text();

  // PDF escaneado: sin capa de texto, se renderizan páginas.
  const scanDoc = await PDFDocument.create();
  const scanPage = scanDoc.addPage([400, 300]);
  scanPage.drawRectangle({ x: 50, y: 50, width: 200, height: 120, color: rgb(0.2, 0.4, 0.8) });
  const scanBytes = await scanDoc.save();
  const scanForm = new FormData();
  scanForm.append("files", new Blob([scanBytes], { type: "application/pdf" }), "escaneo.pdf");
  const scanUpload = await fetch(
    `${base}/api/sessions/${bobCreated.session.id}/attachments`,
    { method: "POST", headers: { cookie: bob }, body: scanForm },
  );
  const scanJson = (await scanUpload.json()) as {
    attachments?: { name: string; path: string; kind?: string; preview?: string; images?: string[] }[];
  };
  const scanAtt = scanJson.attachments?.[0];
  check(
    "PDF escaneado: sin texto y con imágenes",
    scanAtt?.kind === "pdf" && !scanAtt.preview && (scanAtt.images?.length ?? 0) === 1,
    JSON.stringify(scanJson).slice(0, 200),
  );

  const scanChat = await fetch(`${base}/api/sessions/${bobCreated.session.id}/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: bob },
    body: JSON.stringify({
      text: "lee el escaneo",
      model: "mock/mock-1",
      attachments: [{ name: scanAtt?.name ?? "escaneo.pdf", path: scanAtt?.path ?? "" }],
    }),
  });
  check(
    "PDF escaneado sin visión da error claro",
    scanChat.status === 400,
    String(scanChat.status),
  );
  await scanChat.text();

  // Bob añade un modelo con visión y comprueba que llegan las imágenes.
  const bobProviderRes = await fetch(`${base}/api/me/providers`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: bob },
    body: JSON.stringify({
      label: "Portátil de Bob",
      baseUrl: `http://127.0.0.1:${VISION_PORT}/v1`,
      models: [{ id: "vision-1", label: "Qwen3-VL", vision: true }],
    }),
  });
  const bobProvider = (await bobProviderRes.json()) as { provider?: { id: string } };
  const bobVisionRef = `mine/${bobProvider.provider?.id ?? ""}/vision-1`;

  const visionChat = await fetch(`${base}/api/sessions/${bobCreated.session.id}/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: bob },
    body: JSON.stringify({
      text: "mira la captura",
      model: bobVisionRef,
      attachments: [{ name: imgAtt?.name ?? "captura.png", path: imgAtt?.path ?? "" }],
    }),
  });
  check("visión: chat con imagen responde", visionChat.status === 200, String(visionChat.status));
  await visionChat.text();
  const visionMessages = (lastVisionRequest?.messages ?? []) as {
    content?: { type?: string; image_url?: { url?: string } }[];
  }[];
  check(
    "visión: la imagen llega como image_url base64",
    visionMessages.some((m) =>
      Array.isArray(m.content) &&
      m.content.some(
        (part) => part.type === "image_url" && part.image_url?.url?.startsWith("data:image/png;base64,"),
      ),
    ),
  );

  const scanVisionChat = await fetch(
    `${base}/api/sessions/${bobCreated.session.id}/chat`,
    {
      method: "POST",
      headers: { "content-type": "application/json", cookie: bob },
      body: JSON.stringify({
        text: "lee el escaneo",
        model: bobVisionRef,
        attachments: [{ name: scanAtt?.name ?? "escaneo.pdf", path: scanAtt?.path ?? "" }],
      }),
    },
  );
  check(
    "visión: PDF escaneado se envía como imagen",
    scanVisionChat.status === 200,
    String(scanVisionChat.status),
  );
  await scanVisionChat.text();

  await fetch(`${base}/api/me/providers/${bobProvider.provider?.id}`, {
    method: "DELETE",
    headers: { cookie: bob },
  });

  // --- Mi IA: providers por usuario ---------------------------------------

  const providerRes = await fetch(`${base}/api/me/providers`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: alice },
    body: JSON.stringify({
      label: "Portátil de Alice",
      baseUrl: `http://127.0.0.1:${LLM_PORT}/v1`,
      apiKey: "secreto-largo",
      models: [{ id: "mock-1", label: "Mock local", vision: false }],
    }),
  });
  const providerJson = (await providerRes.json()) as {
    provider?: { id: string; hasKey: boolean };
  };
  const providerId = providerJson.provider?.id ?? "";
  check(
    "Mi IA: crea provider",
    providerRes.status === 201 && Boolean(providerId),
    String(providerRes.status),
  );
  check(
    "Mi IA: no devuelve la clave",
    !JSON.stringify(providerJson).includes("secreto-largo") &&
      providerJson.provider?.hasKey === true,
  );

  const aliceModels = (await (
    await fetch(`${base}/api/models`, { headers: { cookie: alice } })
  ).json()) as { models: { ref: string; vision?: boolean; scope?: string }[] };
  const mineRef = `mine/${providerId}/mock-1`;
  check(
    "Mi IA: modelo visible para su dueño",
    aliceModels.models.some((m) => m.ref === mineRef && m.scope === "mine"),
  );

  const bobModels = (await (
    await fetch(`${base}/api/models`, { headers: { cookie: bob } })
  ).json()) as { models: { ref: string }[] };
  check("Mi IA: Bob no ve el modelo de Alice", !bobModels.models.some((m) => m.ref === mineRef));

  const bobMineSession = (await (
    await fetch(`${base}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: bob },
      body: JSON.stringify({ model: mineRef, mode: "build" }),
    })
  ).json()) as { session: { id: string } };
  const bobMineChat = await fetch(
    `${base}/api/sessions/${bobMineSession.session.id}/chat`,
    {
      method: "POST",
      headers: { "content-type": "application/json", cookie: bob },
      body: JSON.stringify({ text: "usa el modelo de Alice" }),
    },
  );
  check("Mi IA: Bob no puede usar el modelo de Alice", bobMineChat.status === 400, String(bobMineChat.status));
  await bobMineChat.text();

  const aliceMineSession = (await (
    await fetch(`${base}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: alice },
      body: JSON.stringify({ model: mineRef, mode: "build" }),
    })
  ).json()) as { session: { id: string } };
  const aliceMineChat = await fetch(
    `${base}/api/sessions/${aliceMineSession.session.id}/chat`,
    {
      method: "POST",
      headers: { "content-type": "application/json", cookie: alice },
      body: JSON.stringify({ text: "hola desde mi endpoint" }),
    },
  );
  check("Mi IA: Alice chatea con su endpoint", aliceMineChat.status === 200, String(aliceMineChat.status));
  await aliceMineChat.text();

  const testRes = await fetch(`${base}/api/me/providers/${providerId}/test`, {
    method: "POST",
    headers: { cookie: alice },
  });
  check("Mi IA: test del endpoint", testRes.status === 200, String(testRes.status));

  const deleteProvider = await fetch(`${base}/api/me/providers/${providerId}`, {
    method: "DELETE",
    headers: { cookie: alice },
  });
  check("Mi IA: elimina provider", deleteProvider.status === 200, String(deleteProvider.status));
  const aliceModels2 = (await (
    await fetch(`${base}/api/models`, { headers: { cookie: alice } })
  ).json()) as { models: { ref: string }[] };
  check("Mi IA: el modelo desaparece al borrar", !aliceModels2.models.some((m) => m.ref === mineRef));
} finally {
  server.close();
  llm.close();
  visionLlm.close();
  state.runtime.supervisor.unload().catch(() => undefined);
  state.sessions.close();
  await rm(home, { recursive: true, force: true }).catch(() => undefined);
}

console.log(failures ? `\n${failures} fallo(s)` : "\ntodo correcto");
process.exit(failures ? 1 : 0);
