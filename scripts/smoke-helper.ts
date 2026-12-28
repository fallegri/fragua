import { createServer } from "node:http";
import { availableParallelism, tmpdir } from "node:os";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { serve } from "@hono/node-server";
import type {
  HelperLoadOptions,
  LlamaSupervisor,
  LocalModel,
  RuntimeStatus,
  SupervisorOptions,
} from "@fragua/runtime";

const API_PORT = 7326;
const MAIN_LLM_PORT = 8896;
const HELPER_LLM_PORT = 8897;

const home = await mkdtemp(path.join(tmpdir(), "fragua-helper-home-"));
const workspace = await mkdtemp(path.join(tmpdir(), "fragua-helper-ws-"));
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
        baseURL: `http://127.0.0.1:${MAIN_LLM_PORT}/v1`,
        apiKeyEnv: null,
        models: ["mock-1"],
      },
    ],
  }),
);

interface ParsedRequest {
  model?: string;
  stream?: boolean;
  messages?: { role?: string; content?: unknown }[];
  tools?: { function?: { name?: string } }[];
  [key: string]: unknown;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Mock del modelo principal: ejecuta `TOOL <name> <json>` si la tool está ofrecida. */
const mainRequests: ParsedRequest[] = [];
const mainLlm = createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    let payload: ParsedRequest = {};
    try {
      payload = JSON.parse(raw || "{}") as ParsedRequest;
    } catch {
      payload = {};
    }
    mainRequests.push(payload);
    const messages = payload.messages ?? [];
    const last = messages[messages.length - 1];
    const content = typeof last?.content === "string" ? last.content.trim() : "";
    const tools = (payload.tools ?? [])
      .map((t) => t?.function?.name)
      .filter((name): name is string => typeof name === "string");
    const match = /^TOOL\s+(\S+)\s+([\s\S]+)$/.exec(content);
    const writeFrame = (frame: unknown) => {
      res.write(`data: ${JSON.stringify(frame)}\n\n`);
    };

    res.writeHead(200, { "content-type": "text/event-stream" });
    if (last?.role === "user" && match && tools.includes(match[1]!)) {
      const name = match[1]!;
      let args = "{}";
      try {
        args = JSON.stringify(JSON.parse(match[2]!));
      } catch {
        args = "{}";
      }
      const mid = Math.floor(args.length / 2);
      writeFrame({ choices: [{ delta: { role: "assistant" } }] });
      writeFrame({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  function: { name, arguments: args.slice(0, mid) },
                },
              ],
            },
          },
        ],
      });
      writeFrame({
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, function: { arguments: args.slice(mid) } }],
            },
          },
        ],
      });
      writeFrame({ choices: [{ delta: {}, finish_reason: "tool_calls" }] });
    } else if (last?.role === "user" && match) {
      writeFrame({ choices: [{ delta: { content: "herramienta no disponible" } }] });
      writeFrame({ choices: [{ delta: {}, finish_reason: "stop" }] });
    } else if (last?.role === "tool") {
      writeFrame({ choices: [{ delta: { content: "fin: ok" } }] });
      writeFrame({ choices: [{ delta: {}, finish_reason: "stop" }] });
    } else {
      writeFrame({ choices: [{ delta: { content: "hola" } }] });
      writeFrame({ choices: [{ delta: {}, finish_reason: "stop" }] });
    }
    res.write("data: [DONE]\n\n");
    res.end();
  });
});
await new Promise<void>((resolve) =>
  mainLlm.listen(MAIN_LLM_PORT, "127.0.0.1", () => resolve()),
);

/** Mock del ayudante: JSON cuando `stream:false` (ask_helper), SSE si es el modelo de sesión. */
const helperRequests: ParsedRequest[] = [];
const helperLlm = createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    let payload: ParsedRequest = {};
    try {
      payload = JSON.parse(raw || "{}") as ParsedRequest;
    } catch {
      payload = {};
    }
    helperRequests.push(payload);
    if (payload.stream) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const text of ["respuesta ", "del ayudante"]) {
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`,
        );
      }
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "helper-mock",
        choices: [
          { index: 0, message: { role: "assistant", content: "4" }, finish_reason: "stop" },
        ],
      }),
    );
  });
});
await new Promise<void>((resolve) =>
  helperLlm.listen(HELPER_LLM_PORT, "127.0.0.1", () => resolve()),
);

/** Supervisor falso: registra las opciones reales de carga y sirve el mock HTTP. */
class FakeHelperSupervisor {
  status: RuntimeStatus = { state: "idle", log: [] };
  loadCalls: { modelId: string; opts: HelperLoadOptions }[] = [];

  constructor(private readonly opts: SupervisorOptions) {}

  get running(): boolean {
    return this.status.state === "ready" || this.status.state === "loading";
  }

  resolveBinary(): string {
    return "fake-llama-server";
  }

  setBinaryPath(): void {}

  async load(model: LocalModel, loadOpts: HelperLoadOptions = {}): Promise<RuntimeStatus> {
    this.loadCalls.push({ modelId: model.id, opts: loadOpts });
    this.status = { state: "loading", modelId: model.id, log: [] };
    this.opts.onLog?.("fake: cargando ayudante en RAM");
    await sleep(25);
    this.status = {
      state: "ready",
      modelId: model.id,
      port: loadOpts.port,
      // Endpoint "publicado" en LAN y endpoint loopback interno: el servidor
      // debe usar `localURL` para hablar con el ayudante.
      baseURL: `http://192.168.1.77:${HELPER_LLM_PORT}/v1`,
      localURL: `http://127.0.0.1:${HELPER_LLM_PORT}/v1`,
      log: ["fake: listo"],
    };
    return this.status;
  }

  async unload(): Promise<void> {
    this.status = { state: "idle", log: this.status.log };
  }
}

const { AppState } = await import("../apps/server/src/state.js");
const { createApp } = await import("../apps/server/src/routes.js");

const state = new AppState({
  createHelperSupervisor: (opts) =>
    new FakeHelperSupervisor(opts) as unknown as LlamaSupervisor,
});
const app = createApp(state);
const server = serve({ fetch: app.fetch, port: API_PORT, hostname: "127.0.0.1" });
const base = `http://127.0.0.1:${API_PORT}`;

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

async function req(
  cookie: string,
  method: string,
  url: string,
  body?: unknown,
): Promise<{ res: Response; status: number; body: Record<string, any> }> {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const parsed = (await res.json().catch(() => ({}))) as Record<string, any>;
  return { res, status: res.status, body: parsed };
}

async function register(
  email: string,
  name: string,
  invite?: string,
): Promise<{ res: Response; cookie: string; body: Record<string, any> }> {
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
  const body = (await res.json().catch(() => ({}))) as Record<string, any>;
  const cookie = res.headers.getSetCookie()[0]?.split(";")[0] ?? "";
  return { res, cookie, body };
}

async function invite(cookie: string, email: string, role: "admin" | "member"): Promise<string> {
  const r = await req(cookie, "POST", "/api/users/invites", { email, role });
  return typeof r.body.invite?.token === "string" ? r.body.invite.token : "";
}

async function waitFor(fn: () => Promise<boolean>, timeoutMs = 4000): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await fn()) return true;
    await sleep(25);
  }
  return false;
}

interface AgentEvent {
  type?: string;
  content?: string;
  isError?: boolean;
  [key: string]: unknown;
}

/** Envía un chat y consume todo su SSE. */
async function chat(cookie: string, sessionId: string, text: string) {
  const res = await fetch(`${base}/api/sessions/${sessionId}/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ text }),
  });
  const events: AgentEvent[] = [];
  if (res.ok && res.body) {
    const reader = res.body.getReader();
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
        const data = frame
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim())
          .join("\n");
        if (!data || data === "{}") continue;
        try {
          events.push(JSON.parse(data) as AgentEvent);
        } catch {
          // ping/end
        }
      }
    }
  }
  return { res, events };
}

/** Suscribe a /api/models/events para comprobar los eventos SSE nuevos. */
async function openModelEvents(cookie: string) {
  const ac = new AbortController();
  const res = await fetch(`${base}/api/models/events`, {
    signal: ac.signal,
    headers: { cookie },
  });
  const events: Record<string, any>[] = [];
  const done = (async () => {
    try {
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const { done: ended, value } = await reader.read();
        if (ended) break;
        buffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const data = frame
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim())
            .join("\n");
          if (!data || data === "{}") continue;
          try {
            events.push(JSON.parse(data) as Record<string, any>);
          } catch {
            // ping
          }
        }
      }
    } catch (err) {
      if ((err as Error).name !== "AbortError") throw err;
    }
  })();
  return {
    events,
    close: async () => {
      ac.abort();
      await done;
    },
  };
}

try {
  // --- modelo de prueba instalado -----------------------------------------
  const importedPath = path.join(workspace, "ayudante-chico.gguf");
  await writeFile(importedPath, "GGUF-ayudante-falso");
  const imported = await state.runtime.importModel({ path: importedPath });
  check("modelo de prueba importado", Boolean(imported.id), imported.id);

  // --- defaults y estado dual ---------------------------------------------
  const logical = Math.max(1, availableParallelism());
  const expectedThreads = Math.max(1, Math.floor(logical / 2));
  const info0 = await req("", "GET", "/api/info");
  check("info: helper idle al arrancar", info0.body.helper?.state === "idle");
  const cfg0 = info0.body.helperConfig ?? {};
  check(
    "defaults ayudante: contexto 4096",
    cfg0.context === 4096,
    String(cfg0.context),
  );
  check(
    "defaults ayudante: hilos = mitad de lógicos",
    cfg0.threads === expectedThreads,
    `${cfg0.threads} de ${logical}`,
  );
  check("defaults ayudante: puerto 8124", cfg0.port === 8124, String(cfg0.port));
  check("defaults ayudante: autostart false", cfg0.autostart === false);
  check("defaults ayudante: sin modeloId", cfg0.modelId === undefined);
  const models0 = await req("", "GET", "/api/models");
  check(
    "models expone helper y helperConfig",
    models0.body.helper?.state === "idle" &&
      models0.body.helperConfig?.context === 4096,
  );

  // --- cuentas y permisos --------------------------------------------------
  const owner = await register("owner@example.com", "Owner");
  check(
    "registro owner",
    owner.res.status === 201 && Boolean(owner.cookie),
    String(owner.res.status),
  );
  const admin = await register(
    "admin@example.com",
    "Admin",
    await invite(owner.cookie, "admin@example.com", "admin"),
  );
  check(
    "registro admin invitado",
    admin.res.status === 201 && Boolean(admin.cookie),
    String(admin.res.status),
  );
  const member = await register(
    "member@example.com",
    "Member",
    await invite(owner.cookie, "member@example.com", "member"),
  );
  check(
    "registro member invitado",
    member.res.status === 201 && Boolean(member.cookie),
    String(member.res.status),
  );

  const memberCfg = await req(member.cookie, "PUT", "/api/models/helper/config", {
    context: 2048,
  });
  check(
    "member no configura el ayudante (403)",
    memberCfg.status === 403,
    String(memberCfg.status),
  );
  const memberLoad = await req(member.cookie, "POST", "/api/models/helper/load");
  check(
    "member no carga el ayudante (403)",
    memberLoad.status === 403,
    String(memberLoad.status),
  );
  const memberUnload = await req(member.cookie, "POST", "/api/models/helper/unload");
  check(
    "member no descarga el ayudante (403)",
    memberUnload.status === 403,
    String(memberUnload.status),
  );
  const memberModelLoad = await req(
    member.cookie,
    "POST",
    `/api/models/${imported.id}/load`,
  );
  check(
    "member no carga modelo GPU (403)",
    memberModelLoad.status === 403,
    String(memberModelLoad.status),
  );
  const anonLoad = await req("", "POST", "/api/models/helper/load");
  check("sin sesión no carga el ayudante (401)", anonLoad.status === 401, String(anonLoad.status));
  const memberModels = await req(member.cookie, "GET", "/api/models");
  check(
    "member ve el panel en modo lectura",
    memberModels.status === 200 &&
      memberModels.body.helperConfig?.context === 4096 &&
      memberModels.body.helper?.state === "idle",
  );
  const adminConfig = await req(admin.cookie, "PATCH", "/api/config", {
    autoApprove: true,
  });
  check(
    "admin no toca /api/config (solo owner)",
    adminConfig.status === 403,
    String(adminConfig.status),
  );

  // --- validación de config ------------------------------------------------
  const badField = await req(owner.cookie, "PUT", "/api/models/helper/config", {
    bogus: 1,
  });
  check("config: campo desconocido 400", badField.status === 400);
  const badContext = await req(owner.cookie, "PUT", "/api/models/helper/config", {
    context: 256,
  });
  check("config: contexto mínimo 400", badContext.status === 400);
  const badThreads = await req(owner.cookie, "PUT", "/api/models/helper/config", {
    threads: 0,
  });
  check("config: hilos 0 da 400", badThreads.status === 400);
  const tooManyThreads = await req(owner.cookie, "PUT", "/api/models/helper/config", {
    threads: logical + 1,
  });
  check("config: hilos por encima de lógicos da 400", tooManyThreads.status === 400);
  const badPort = await req(owner.cookie, "PUT", "/api/models/helper/config", {
    port: 80,
  });
  check("config: puerto bajo da 400", badPort.status === 400);
  const badAutostart = await req(owner.cookie, "PUT", "/api/models/helper/config", {
    autostart: "yes",
  });
  check("config: autostart no booleano da 400", badAutostart.status === 400);
  const unknownModel = await req(owner.cookie, "PUT", "/api/models/helper/config", {
    modelId: "no-existe",
  });
  check("config: modelo desconocido da 404", unknownModel.status === 404);
  const notDownloaded = state.runtime.list().find((m) => !m.downloaded);
  check("catálogo tiene un modelo no descargado", Boolean(notDownloaded));
  if (notDownloaded) {
    const pending = await req(owner.cookie, "PUT", "/api/models/helper/config", {
      modelId: notDownloaded.id,
    });
    check(
      "config: modelo no descargado da 400",
      pending.status === 400,
      String(pending.status),
    );
  }

  // --- antes de cargar el ayudante: ask_helper no se ofrece ----------------
  const mainSessionRes = await req(owner.cookie, "POST", "/api/sessions", {
    model: "mock/mock-1",
    mode: "build",
  });
  const mainSessionId: string = mainSessionRes.body.session?.id ?? "";
  check(
    "sesión principal creada",
    mainSessionRes.status === 201 && Boolean(mainSessionId),
    String(mainSessionRes.status),
  );
  mainRequests.length = 0;
  const beforeChat = await chat(owner.cookie, mainSessionId, "hola");
  check("chat principal antes de cargar", beforeChat.res.status === 200);
  const beforeReq = mainRequests[mainRequests.length - 1];
  const beforeTools = (beforeReq?.tools ?? []).map((t) => t.function?.name);
  check(
    "sin ayudante: ask_helper no se ofrece",
    !beforeTools.includes("ask_helper"),
    beforeTools.join(","),
  );
  const beforeSystem =
    typeof beforeReq?.messages?.[0]?.content === "string"
      ? beforeReq.messages[0].content
      : "";
  check(
    "sin ayudante: no hay nota en el system",
    !beforeSystem.includes("Hay un ayudante cargado en RAM/CPU"),
  );

  // --- config persistente (admin) -----------------------------------------
  const chosenThreads = Math.min(2, logical);
  const helperPort = 8134;
  const updated = await req(admin.cookie, "PUT", "/api/models/helper/config", {
    modelId: imported.id,
    context: 2048,
    threads: chosenThreads,
    port: helperPort,
    autostart: false,
  });
  check(
    "admin guarda config del ayudante (200)",
    updated.status === 200 &&
      updated.body.helperConfig?.modelId === imported.id &&
      updated.body.helperConfig?.context === 2048 &&
      updated.body.helperConfig?.threads === chosenThreads &&
      updated.body.helperConfig?.port === helperPort &&
      updated.body.helperConfig?.autostart === false,
    JSON.stringify(updated.body),
  );
  const persisted = JSON.parse(
    await readFile(path.join(home, "config.json"), "utf8"),
  ) as { local?: { helper?: Record<string, unknown> } };
  check(
    "config del ayudante persiste en config.json",
    persisted.local?.helper?.modelId === imported.id &&
      persisted.local?.helper?.context === 2048 &&
      persisted.local?.helper?.threads === chosenThreads &&
      persisted.local?.helper?.port === helperPort &&
      persisted.local?.helper?.autostart === false,
    JSON.stringify(persisted.local?.helper ?? null),
  );
  const infoCfg = await req(owner.cookie, "GET", "/api/info");
  check(
    "info refleja helperConfig guardada",
    infoCfg.body.helperConfig?.modelId === imported.id &&
      infoCfg.body.helperConfig?.context === 2048,
  );

  // --- carga en RAM + SSE + publicación helper/<id> ------------------------
  const helperEvents = await openModelEvents(owner.cookie);
  await sleep(100);
  const loadRes = await req(admin.cookie, "POST", "/api/models/helper/load");
  check(
    "POST helper/load devuelve 202",
    loadRes.status === 202 && loadRes.body.started === true,
    `${loadRes.status} ${JSON.stringify(loadRes.body)}`,
  );
  const helperReady = await waitFor(async () => {
    const i = await req(owner.cookie, "GET", "/api/info");
    return i.body.helper?.state === "ready";
  });
  check("ayudante en estado ready", helperReady);
  await sleep(100);
  await helperEvents.close();
  check(
    "SSE emite helper_status ready",
    helperEvents.events.some(
      (e) => e.type === "helper_status" && e.status?.state === "ready",
    ),
    helperEvents.events.map((e) => e.type).join(","),
  );
  check(
    "SSE emite helper_log",
    helperEvents.events.some(
      (e) =>
        e.type === "helper_log" &&
        typeof e.line === "string" &&
        e.line.includes("fake: cargando ayudante en RAM"),
    ),
  );

  const fake = state.runtime.helperSupervisor as unknown as FakeHelperSupervisor;
  const lastLoad = fake.loadCalls[fake.loadCalls.length - 1];
  check(
    "loadHelper usa -ngl 0, sin mmproj, contexto, hilos y puerto",
    lastLoad?.modelId === imported.id &&
      lastLoad?.opts.ngl === 0 &&
      lastLoad?.opts.includeMmproj === false &&
      lastLoad?.opts.context === 2048 &&
      lastLoad?.opts.threads === chosenThreads &&
      lastLoad?.opts.port === helperPort,
    JSON.stringify(lastLoad?.opts ?? null),
  );

  const readyInfo = await req(owner.cookie, "GET", "/api/info");
  check(
    "info expone helper ready con endpoint LAN y localURL",
    readyInfo.body.helper?.state === "ready" &&
      readyInfo.body.helper?.modelId === imported.id &&
      readyInfo.body.helper?.baseURL ===
        `http://192.168.1.77:${HELPER_LLM_PORT}/v1` &&
      readyInfo.body.helper?.localURL ===
        `http://127.0.0.1:${HELPER_LLM_PORT}/v1`,
    JSON.stringify(readyInfo.body.helper),
  );

  const helperRef = `helper/${imported.id}`;
  const modelsReady = await req(member.cookie, "GET", "/api/models");
  const published = (modelsReady.body.models ?? []).find(
    (m: { ref: string }) => m.ref === helperRef,
  ) as
    | { ref: string; provider: string; label: string; vision?: boolean; local?: boolean }
    | undefined;
  check(
    "ayudante publicado como helper/<id> sin visión",
    Boolean(published) &&
      published?.provider === "helper" &&
      published?.label === `${imported.id} (RAM)` &&
      published?.vision !== true &&
      published?.local !== true,
    JSON.stringify(published),
  );
  check(
    "solo se publica el modelo cargado en RAM",
    (modelsReady.body.models ?? []).filter((m: { provider: string }) => m.provider === "helper")
      .length === 1,
  );
  const localModels = (modelsReady.body.local ?? []) as LocalModel[];
  check(
    "el modelo sigue listado como GGUF instalado",
    localModels.some((m) => m.id === imported.id),
  );

  // --- ask_helper: el principal consulta al ayudante ------------------------
  mainRequests.length = 0;
  helperRequests.length = 0;
  const askChat = await chat(
    owner.cookie,
    mainSessionId,
    'TOOL ask_helper {"prompt":"cuanto es 2+2"}',
  );
  check(
    "chat principal con ask_helper responde",
    askChat.res.status === 200 && askChat.events.some((e) => e.type === "done"),
    String(askChat.res.status),
  );
  const toolEnd = askChat.events.find((e) => e.type === "tool_end");
  check(
    "ask_helper devuelve el texto del ayudante",
    toolEnd?.content === "4" && toolEnd?.isError !== true,
    JSON.stringify(toolEnd ?? null),
  );
  const mainAskReq = mainRequests.find((r) =>
    (r.messages ?? []).some(
      (m) =>
        m.role === "user" &&
        typeof m.content === "string" &&
        m.content.includes("TOOL ask_helper"),
    ),
  );
  const mainAskTools = (mainAskReq?.tools ?? [])
    .map((t) => t.function?.name)
    .filter((name): name is string => typeof name === "string");
  check(
    "con ayudante listo: ask_helper se ofrece al principal",
    mainAskTools.includes("ask_helper"),
    mainAskTools.join(","),
  );
  const mainAskSystem =
    typeof mainAskReq?.messages?.[0]?.content === "string"
      ? mainAskReq.messages[0].content
      : "";
  check(
    "con ayudante listo: nota en el system del principal",
    mainAskSystem.includes("ask_helper") && mainAskSystem.includes("RAM/CPU"),
  );

  const helperAskReq = helperRequests.find((r) => r.stream === false);
  check(
    "ask_helper llama al endpoint del ayudante sin tools",
    Boolean(helperAskReq) &&
      helperAskReq?.model === imported.id &&
      helperAskReq?.tools === undefined,
    JSON.stringify(helperAskReq?.tools ?? null),
  );
  const helperAskMessages = helperAskReq?.messages ?? [];
  const helperAskSystem =
    typeof helperAskMessages[0]?.content === "string"
      ? helperAskMessages[0].content
      : "";
  check(
    "el ayudante recibe system sin acceso a archivos",
    helperAskSystem.includes("No tienes acceso a archivos"),
  );
  check(
    "el prompt llega íntegro al ayudante",
    helperAskMessages.some(
      (m) => m.role === "user" && m.content === "cuanto es 2+2",
    ),
  );

  // --- miembro usa helper/<id> como modelo de sesión ------------------------
  helperRequests.length = 0;
  mainRequests.length = 0;
  const helperSessionRes = await req(member.cookie, "POST", "/api/sessions", {
    model: helperRef,
    mode: "build",
  });
  const helperSessionId: string = helperSessionRes.body.session?.id ?? "";
  check(
    "member crea sesión con helper/<id>",
    helperSessionRes.status === 201 && Boolean(helperSessionId),
    String(helperSessionRes.status),
  );
  const helperChat = await chat(member.cookie, helperSessionId, "hola ayudante");
  check(
    "member usa el modelo ayudante cargado",
    helperChat.res.status === 200 &&
      helperChat.events.some((e) => e.type === "done"),
    String(helperChat.res.status),
  );
  const directHelperReq = helperRequests[helperRequests.length - 1];
  const directTools = (directHelperReq?.tools ?? [])
    .map((t) => t.function?.name)
    .filter((name): name is string => typeof name === "string");
  check(
    "ask_helper se oculta si la sesión usa el ayudante",
    !directTools.includes("ask_helper"),
    directTools.join(","),
  );
  const directSystem =
    typeof directHelperReq?.messages?.[0]?.content === "string"
      ? directHelperReq.messages[0].content
      : "";
  check(
    "sin nota de ask_helper en sesión del ayudante",
    !directSystem.includes("Hay un ayudante cargado en RAM/CPU"),
  );
  check("la sesión del ayudante no llama al principal", mainRequests.length === 0);

  // --- descarga del ayudante ------------------------------------------------
  const unloadRes = await req(admin.cookie, "POST", "/api/models/helper/unload");
  check("POST helper/unload responde 200", unloadRes.status === 200);
  const helperIdle = await waitFor(async () => {
    const i = await req(owner.cookie, "GET", "/api/info");
    return i.body.helper?.state === "idle";
  });
  check("ayudante descargado de RAM", helperIdle);
  const modelsIdle = await req(member.cookie, "GET", "/api/models");
  check(
    "helper/<id> desaparece al descargar",
    !(modelsIdle.body.models ?? []).some(
      (m: { ref: string }) => m.ref === helperRef,
    ),
  );
  check(
    "helperConfig se conserva tras descargar",
    modelsIdle.body.helperConfig?.modelId === imported.id,
  );

  mainRequests.length = 0;
  const afterChat = await chat(owner.cookie, mainSessionId, "hola");
  check("chat principal tras descargar", afterChat.res.status === 200);
  const afterReq = mainRequests[mainRequests.length - 1];
  const afterTools = (afterReq?.tools ?? []).map((t) => t.function?.name);
  check(
    "sin ayudante: ask_helper vuelve a ocultarse",
    !afterTools.includes("ask_helper"),
    afterTools.join(","),
  );
  const afterSystem =
    typeof afterReq?.messages?.[0]?.content === "string"
      ? afterReq.messages[0].content
      : "";
  check(
    "sin ayudante: desaparece la nota del system",
    !afterSystem.includes("Hay un ayudante cargado en RAM/CPU"),
  );

  // --- borrar el modelo limpia modelId del ayudante -------------------------
  const secondPath = path.join(workspace, "segundo.gguf");
  await writeFile(secondPath, "GGUF-segundo");
  const second = await state.runtime.importModel({ path: secondPath });
  const setSecond = await req(admin.cookie, "PUT", "/api/models/helper/config", {
    modelId: second.id,
  });
  check(
    "config acepta segundo modelo para el ayudante",
    setSecond.status === 200 && setSecond.body.helperConfig?.modelId === second.id,
  );
  const memberDelete = await req(member.cookie, "DELETE", `/api/models/${second.id}`);
  check(
    "member no borra modelos (403)",
    memberDelete.status === 403,
    String(memberDelete.status),
  );
  const deleteRes = await req(admin.cookie, "DELETE", `/api/models/${second.id}`);
  check("admin borra el modelo (200)", deleteRes.status === 200);
  const persistedAfterDelete = JSON.parse(
    await readFile(path.join(home, "config.json"), "utf8"),
  ) as { local?: { helper?: Record<string, unknown> } };
  check(
    "borrar modelo limpia local.helper.modelId",
    persistedAfterDelete.local?.helper?.modelId === undefined,
    JSON.stringify(persistedAfterDelete.local?.helper ?? null),
  );
  const infoAfterDelete = await req(owner.cookie, "GET", "/api/info");
  check(
    "helperConfig.modelId queda vacío tras borrar",
    infoAfterDelete.body.helperConfig?.modelId === undefined,
  );
} finally {
  await state.runtime.unloadAll().catch(() => undefined);
  state.close();
  server.close();
  mainLlm.close();
  helperLlm.close();
  await rm(home, { recursive: true, force: true }).catch(() => undefined);
  await rm(workspace, { recursive: true, force: true }).catch(() => undefined);
}

console.log(failures ? `\n${failures} fallo(s)` : "\ntodo correcto");
process.exit(failures ? 1 : 0);
