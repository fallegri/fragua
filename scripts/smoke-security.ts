import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { serve } from "@hono/node-server";
import { isCredentialEnvKey, withoutCredentials } from "@fragua/core";
import { configureSqlite } from "../packages/core/src/sqlite.js";
import {
  ApiError,
  classifyAgentError,
  classifyHttpError,
  classifyNetworkError,
} from "../apps/web/src/errors.js";

const PORT = 7320;
const home = await mkdtemp(path.join(tmpdir(), "fragua-sec-home-"));
const workspace = await mkdtemp(path.join(tmpdir(), "fragua-sec-ws-"));
process.env.FRAGUA_HOME = home;
process.env.FRAGUA_CORS_ORIGINS = "http://app.local:3000";

const SECRET_KEY = "super-secreta-123";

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
        baseURL: "http://127.0.0.1:8897/v1",
        apiKey: SECRET_KEY,
        apiKeyEnv: null,
        models: ["mock-1"],
      },
    ],
  }),
);

const { AppState } = await import("../apps/server/src/state.js");
const { createApp } = await import("../apps/server/src/routes.js");

const state = new AppState();
const app = createApp(state);
const server = serve({ fetch: app.fetch, port: PORT, hostname: "127.0.0.1" });
const base = `http://127.0.0.1:${PORT}`;

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

function cookieOf(res: Response): string {
  return res.headers.getSetCookie()[0]?.split(";")[0] ?? "";
}

async function register(email: string, name: string, invite?: string) {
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
  const body = (await res.json()) as {
    user?: { id: string; email: string; serverRole?: string };
    error?: string;
  };
  return { res, body, cookie: cookieOf(res) };
}

async function inviteAs(cookie: string, email?: string, role?: string) {
  const res = await fetch(`${base}/api/users/invites`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({
      ...(email ? { email } : {}),
      ...(role ? { role } : {}),
    }),
  });
  const body = (await res.json()) as {
    invite?: { token: string; role: string; email: string | null };
    error?: string;
  };
  return { res, body };
}

const json = (res: Response) => res.json() as Promise<Record<string, unknown>>;

try {
  // --- F4: scrub de credenciales en el entorno -----------------------------
  const cleaned = withoutCredentials({
    PATH: "x",
    HOME: "h",
    USERPROFILE: "u",
    TEMP: "t",
    FRAGUA_HOME: "fh",
    FRAGUA_CONFIG: "fc",
    OPENAI_API_KEY: "a",
    ANTHROPIC_API_KEY: "b",
    OPENROUTER_API_KEY: "c",
    GEMINI_API_KEY: "d",
    MISTRAL_API_KEY: "e",
    AWS_ACCESS_KEY_ID: "f",
    AWS_SECRET_ACCESS_KEY: "g",
    AWS_SESSION_TOKEN: "h",
    AZURE_OPENAI_API_KEY: "i",
    GOOGLE_APPLICATION_CREDENTIALS: "j",
    GITHUB_TOKEN: "k",
    GH_TOKEN: "l",
    GH_ENTERPRISE_TOKEN: "m",
    NPM_TOKEN: "n",
    FRAGUA_GITHUB_TOKEN: "o",
    CODEAI_GITHUB_TOKEN: "p",
    JWT_SECRET: "q",
    SESSION_SECRET: "r",
    DATABASE_URL: "postgres://user:pass@host/db",
    REDIS_URL: "redis://:pass@host",
    MONGO_URI: "mongodb://user:pass@host",
    FRAGUA_API_KEY: "s",
    MY_SERVICE_PASSWORD: "u",
    DOCKER_AUTH_CONFIG: "v",
    "npm_config_//registry.npmjs.org/:_authToken": "w",
  } as NodeJS.ProcessEnv);
  const kept = ["PATH", "HOME", "USERPROFILE", "TEMP", "FRAGUA_HOME", "FRAGUA_CONFIG"];
  const removed = [
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "OPENROUTER_API_KEY",
    "GEMINI_API_KEY",
    "MISTRAL_API_KEY",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AZURE_OPENAI_API_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GITHUB_TOKEN",
    "GH_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "NPM_TOKEN",
    "FRAGUA_GITHUB_TOKEN",
    "CODEAI_GITHUB_TOKEN",
    "JWT_SECRET",
    "SESSION_SECRET",
    "DATABASE_URL",
    "REDIS_URL",
    "MONGO_URI",
    "FRAGUA_API_KEY",
    "MY_SERVICE_PASSWORD",
    "DOCKER_AUTH_CONFIG",
    "npm_config_//registry.npmjs.org/:_authToken",
  ];
  check(
    "env: withoutCredentials quita proveedores, nube y secretos",
    kept.every((k) => cleaned[k] !== undefined) &&
      removed.every((k) => !(k in cleaned)),
    Object.keys(cleaned).join(", "),
  );
  check(
    "env: isCredentialEnvKey no confunde variables normales",
    isCredentialEnvKey("OPENAI_API_KEY") &&
      isCredentialEnvKey("AWS_SECRET_ACCESS_KEY") &&
      isCredentialEnvKey("apiKey") &&
      !isCredentialEnvKey("PATH") &&
      !isCredentialEnvKey("FRAGUA_HOME") &&
      !isCredentialEnvKey("MONKEY") &&
      !isCredentialEnvKey("TOKENIZERS_PARALLELISM"),
  );

  // --- F4: WAL + busy_timeout en SQLite ------------------------------------
  // journal_mode es persistente en el archivo; busy_timeout es por conexión.
  for (const name of ["team.db", "sessions.db"]) {
    const db = new DatabaseSync(path.join(home, name));
    const row = db.prepare("PRAGMA journal_mode").get() as { journal_mode?: string };
    db.close();
    check(
      `sqlite: ${name} usa WAL`,
      row.journal_mode?.toLowerCase() === "wal",
      String(row.journal_mode),
    );
  }
  const probeDb = new DatabaseSync(":memory:");
  configureSqlite(probeDb);
  const probeTimeout = probeDb.prepare("PRAGMA busy_timeout").get() as { timeout?: number };
  const probeFk = probeDb.prepare("PRAGMA foreign_keys").get() as { foreign_keys?: number };
  probeDb.close();
  check(
    "sqlite: configureSqlite activa busy_timeout y foreign_keys",
    (probeTimeout.timeout ?? 0) >= 5000 && probeFk.foreign_keys === 1,
    `${probeTimeout.timeout} / ${probeFk.foreign_keys}`,
  );

  // --- F4: diagnóstico de errores en la UI ---------------------------------
  const ui401 = classifyHttpError(401, "no autenticado", "Unauthorized", "/api/sessions");
  check(
    "errores UI: 401 de sesión explica que caducó",
    ui401.kind === "auth" && /sesión ha caducado/i.test(ui401.message),
    ui401.message,
  );
  const uiLogin = classifyHttpError(401, "credenciales inválidas", "Unauthorized", "/api/auth/login");
  check(
    "errores UI: 401 de login conserva el mensaje de la API",
    uiLogin.kind === "auth" && uiLogin.message === "credenciales inválidas",
    uiLogin.message,
  );
  const ui403 = classifyHttpError(403, "solo el owner puede...", "Forbidden", "/api/config");
  check(
    "errores UI: 403 conserva detalle o da mensaje de permiso",
    ui403.kind === "forbidden" && ui403.message === "solo el owner puede...",
  );
  const ui404 = classifyHttpError(404, "", "Not Found", "/api/x");
  check("errores UI: 404 sin cuerpo da mensaje legible", ui404.kind === "not_found" && Boolean(ui404.message));
  const ui409 = classifyHttpError(409, "", "Conflict", "/api/x");
  check("errores UI: 409 se clasifica como conflicto", ui409.kind === "conflict");
  const ui429 = classifyHttpError(429, "", "Too Many Requests", "/api/x");
  check("errores UI: 429 se clasifica como límite", ui429.kind === "rate_limit");
  const ui500 = classifyHttpError(500, "boom", "Server Error", "/api/x");
  check(
    "errores UI: 500 muestra error del servidor con código",
    ui500.kind === "server" && ui500.message.includes("500") && ui500.message.includes("boom"),
  );
  const ui418 = classifyHttpError(418, "", "I'm a teapot", "/api/x");
  check("errores UI: otros HTTP conservan el código", ui418.kind === "http" && ui418.message.includes("418"));

  const offline = classifyNetworkError(new TypeError("Failed to fetch"), { online: true });
  check(
    "errores UI: fetch rechazado → servidor apagado (no 'Failed to fetch')",
    offline.kind === "offline" && /servidor/i.test(offline.message) && !/failed to fetch/i.test(offline.message),
    offline.message,
  );
  const offlineNet = classifyNetworkError(new TypeError("Failed to fetch"), { online: false });
  check(
    "errores UI: sin red → aviso de conexión",
    offlineNet.kind === "offline" && /sin conexión/i.test(offlineNet.message),
  );
  const streamErr = classifyNetworkError(new Error("socket hang up"), { stream: true });
  check(
    "errores UI: corte durante streaming se explica",
    streamErr.kind === "offline" && /se perdió la conexión/i.test(streamErr.message),
  );
  const timeoutErr = classifyNetworkError(Object.assign(new Error("aborted"), { name: "AbortError" }));
  check("errores UI: timeout se clasifica como timeout", timeoutErr.kind === "timeout");
  const apiErr = new ApiError("offline", "x");
  check("errores UI: ApiError conserva kind", apiErr instanceof Error && apiErr.kind === "offline");
  const agentNet = classifyAgentError("fetch failed");
  check(
    "errores UI: error SSE de red explica modelo/servidor no disponible",
    /modelo/i.test(agentNet) && /no está disponible/i.test(agentNet) && !/fetch failed/i.test(agentNet),
  );
  const agentKey = classifyAgentError("401 Unauthorized: invalid api key");
  check("errores UI: error SSE de API key pide revisar Mi IA", /API key/i.test(agentKey) && /Mi IA/i.test(agentKey));
  check(
    "errores UI: error SSE desconocido se conserva",
    classifyAgentError("detalle concreto del agente") === "detalle concreto del agente",
  );

  // --- Bootstrap y configuración sin secretos ------------------------------
  const configBefore = await json(await fetch(`${base}/api/config`));
  const configText = JSON.stringify(configBefore);
  check("bootstrap: /api/config no filtra apiKey", !configText.includes(SECRET_KEY));
  const providersBefore = configBefore.providers as { hasKey?: boolean }[];
  check("bootstrap: /api/config expone hasKey", providersBefore?.[0]?.hasKey === true);

  const me0 = await json(await fetch(`${base}/api/auth/me`));
  check("bootstrap: auth/me sin usuario", me0.bootstrap === true && me0.user === null);
  const invitesBoot = await fetch(`${base}/api/users/invites`);
  check("bootstrap: invitar sin owner da 401", invitesBoot.status === 401, String(invitesBoot.status));

  // --- Primer usuario = owner ---------------------------------------------
  const alice = await register("alice@example.com", "Alice");
  check("registro: primer usuario es owner", alice.res.status === 201 && alice.body.user?.serverRole === "owner", JSON.stringify(alice.body));
  check("registro: cookie emitida", Boolean(alice.cookie));

  const meAlice = await json(await fetch(`${base}/api/auth/me`, { headers: { cookie: alice.cookie } }));
  check("auth/me: Alice es owner", (meAlice.user as { serverRole?: string } | null)?.serverRole === "owner");

  const loginAlice = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "alice@example.com", password: "password123" }),
  });
  const loginAliceJson = await json(loginAlice);
  check(
    "login: devuelve serverRole",
    loginAlice.status === 200 && (loginAliceJson.user as { serverRole?: string })?.serverRole === "owner",
  );

  // --- Registro cerrado sin invitación ------------------------------------
  const eve = await register("eve@example.com", "Eve");
  check("registro sin invitación rechazado (403)", eve.res.status === 403, String(eve.res.status));
  const bobFake = await register("bob@example.com", "Bob", "inventada");
  check("registro con invitación falsa rechazado (403)", bobFake.res.status === 403, String(bobFake.res.status));

  // --- Invitaciones --------------------------------------------------------
  const noAuthInvites = await fetch(`${base}/api/users/invites`);
  check("invites sin sesión da 401", noAuthInvites.status === 401, String(noAuthInvites.status));

  const invBob = await inviteAs(alice.cookie, "bob@example.com", "member");
  check("owner crea invitación para Bob", invBob.res.status === 201 && Boolean(invBob.body.invite?.token), String(invBob.res.status));

  const mismatch = await register("otro@example.com", "Otro", invBob.body.invite?.token);
  check("invitación de otro email rechazada (403)", mismatch.res.status === 403, String(mismatch.res.status));

  const bob = await register("bob@example.com", "Bob", invBob.body.invite?.token);
  check("Bob se registra con invitación como member", bob.res.status === 201 && bob.body.user?.serverRole === "member", JSON.stringify(bob.body));

  const bobLogin = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "bob@example.com", password: "password123" }),
  });
  const bobLoginJson = await json(bobLogin);
  check(
    "login de Bob devuelve serverRole member",
    bobLogin.status === 200 && (bobLoginJson.user as { serverRole?: string })?.serverRole === "member",
  );

  const reused = await register("carol@example.com", "Carol", invBob.body.invite?.token);
  check("invitación usada no se puede reutilizar (403)", reused.res.status === 403, String(reused.res.status));

  const invMismatch = await inviteAs(alice.cookie, "dave@example.com", "member");
  const wrongEmail = await register("carol@example.com", "Carol", invMismatch.body.invite?.token);
  check("invitación con email distinto rechazada (403)", wrongEmail.res.status === 403, String(wrongEmail.res.status));

  const invRevoked = await inviteAs(alice.cookie);
  const revokedRes = await fetch(`${base}/api/users/invites/${invRevoked.body.invite?.token}`, {
    method: "DELETE",
    headers: { cookie: alice.cookie },
  });
  check("owner revoca invitación", revokedRes.status === 200, String(revokedRes.status));
  const useRevoked = await register("carol@example.com", "Carol", invRevoked.body.invite?.token);
  check("invitación revocada rechazada (403)", useRevoked.res.status === 403, String(useRevoked.res.status));

  const expiredInvite = state.team.createInvite({
    createdBy: alice.body.user?.id ?? "",
    email: "carol@example.com",
    ttlMs: -1000,
  });
  const useExpired = await register("carol@example.com", "Carol", expiredInvite.token);
  check("invitación caducada rechazada (403)", useExpired.res.status === 403, String(useExpired.res.status));

  // Invitación de admin
  const invAdmin = await inviteAs(alice.cookie, "carol@example.com", "admin");
  const carol = await register("carol@example.com", "Carol", invAdmin.body.invite?.token);
  check("invitación admin crea admin", carol.res.status === 201 && carol.body.user?.serverRole === "admin", JSON.stringify(carol.body));

  // --- Permisos: member no puede administrar ------------------------------
  const bobInvitesGet = await fetch(`${base}/api/users/invites`, { headers: { cookie: bob.cookie } });
  check("member no lista invitaciones (403)", bobInvitesGet.status === 403, String(bobInvitesGet.status));
  const bobInvitePost = await inviteAs(bob.cookie);
  check("member no crea invitaciones (403)", bobInvitePost.res.status === 403, String(bobInvitePost.res.status));
  const bobInviteDel = await fetch(`${base}/api/users/invites/loquesea`, {
    method: "DELETE",
    headers: { cookie: bob.cookie },
  });
  check("member no revoca invitaciones (403)", bobInviteDel.status === 403, String(bobInviteDel.status));

  const bobPatchConfig = await fetch(`${base}/api/config`, {
    method: "PATCH",
    headers: { "content-type": "application/json", cookie: bob.cookie },
    body: JSON.stringify({ autoApprove: false }),
  });
  check("member no cambia config (403)", bobPatchConfig.status === 403, String(bobPatchConfig.status));

  const adminPatchConfig = await fetch(`${base}/api/config`, {
    method: "PATCH",
    headers: { "content-type": "application/json", cookie: carol.cookie },
    body: JSON.stringify({ autoApprove: false }),
  });
  check("admin no cambia config (403, solo owner)", adminPatchConfig.status === 403, String(adminPatchConfig.status));

  const adminListInvites = await fetch(`${base}/api/users/invites`, { headers: { cookie: carol.cookie } });
  check("admin sí lista invitaciones", adminListInvites.status === 200, String(adminListInvites.status));

  const bobConfigGet = await fetch(`${base}/api/config`, { headers: { cookie: bob.cookie } });
  const bobConfigText = await bobConfigGet.text();
  check("member lee config pero sin apiKey", bobConfigGet.status === 200 && !bobConfigText.includes(SECRET_KEY));

  for (const [label, url, body] of [
    ["download", "/api/models/mock/download", undefined],
    ["cancel", "/api/models/mock/cancel", undefined],
    ["load", "/api/models/mock/load", undefined],
    ["unload", "/api/models/unload", undefined],
    ["stop", "/api/models/stop", undefined],
    ["custom", "/api/models/custom", { repo: "x/y" }],
    ["import", "/api/models/import", { path: "C:/no/existe.gguf" }],
    ["binary/check-update", "/api/models/binary/check-update", undefined],
    ["binary/install", "/api/models/binary/install", { backend: "cpu" }],
  ] as [string, string, unknown?][]) {
    const res = await fetch(`${base}${url}`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: bob.cookie },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    check(`member no puede ${label} modelos (403)`, res.status === 403, String(res.status));
    await res.text();
  }
  const bobModelDelete = await fetch(`${base}/api/models/mock`, {
    method: "DELETE",
    headers: { cookie: bob.cookie },
  });
  check("member no puede borrar modelos (403)", bobModelDelete.status === 403, String(bobModelDelete.status));
  const bobBrowse = await fetch(`${base}/api/models/browse`, {
    headers: { cookie: bob.cookie },
  });
  check("member no puede explorar archivos del servidor (403)", bobBrowse.status === 403, String(bobBrowse.status));
  await bobBrowse.text();

  // --- Owner sí puede; validación de PATCH config -------------------------
  const badField = await fetch(`${base}/api/config`, {
    method: "PATCH",
    headers: { "content-type": "application/json", cookie: alice.cookie },
    body: JSON.stringify({ providers: [] }),
  });
  check("PATCH config rechaza campos no permitidos (400)", badField.status === 400, String(badField.status));
  const badType = await fetch(`${base}/api/config`, {
    method: "PATCH",
    headers: { "content-type": "application/json", cookie: alice.cookie },
    body: JSON.stringify({ autoApprove: "sí" }),
  });
  check("PATCH config valida tipos (400)", badType.status === 400, String(badType.status));
  const okPatch = await fetch(`${base}/api/config`, {
    method: "PATCH",
    headers: { "content-type": "application/json", cookie: alice.cookie },
    body: JSON.stringify({ autoApprove: false }),
  });
  const okPatchText = await okPatch.text();
  check(
    "owner cambia config sin filtrar apiKey",
    okPatch.status === 200 && !okPatchText.includes(SECRET_KEY) && state.config.autoApprove === false,
    String(okPatch.status),
  );

  // --- CORS allowlist ------------------------------------------------------
  async function preflight(origin: string) {
    return fetch(`${base}/api/info`, {
      method: "OPTIONS",
      headers: {
        Origin: origin,
        "Access-Control-Request-Method": "GET",
      },
    });
  }
  const corsLocal = await preflight("http://localhost:5173");
  check(
    "CORS permite localhost",
    corsLocal.headers.get("access-control-allow-origin") === "http://localhost:5173",
    String(corsLocal.headers.get("access-control-allow-origin")),
  );
  const corsLan = await preflight("http://192.168.1.50:5173");
  check(
    "CORS permite LAN privada",
    corsLan.headers.get("access-control-allow-origin") === "http://192.168.1.50:5173",
    String(corsLan.headers.get("access-control-allow-origin")),
  );
  const corsExtra = await preflight("http://app.local:3000");
  check(
    "CORS permite orígenes de FRAGUA_CORS_ORIGINS",
    corsExtra.headers.get("access-control-allow-origin") === "http://app.local:3000",
    String(corsExtra.headers.get("access-control-allow-origin")),
  );
  const corsEvil = await preflight("http://evil.example");
  check(
    "CORS bloquea orígenes externos",
    !corsEvil.headers.get("access-control-allow-origin"),
    String(corsEvil.headers.get("access-control-allow-origin")),
  );

  // --- Rate limit de login -------------------------------------------------
  for (let i = 1; i <= 4; i++) {
    const res = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "alice@example.com", password: "mal" }),
    });
    check(`login fallido ${i} da 401`, res.status === 401, String(res.status));
  }
  const fifth = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "alice@example.com", password: "mal" }),
  });
  check("5.º fallo bloquea con 429", fifth.status === 429 && Boolean(fifth.headers.get("retry-after")), `${fifth.status} retry=${fifth.headers.get("retry-after")}`);
  const blocked = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "alice@example.com", password: "password123" }),
  });
  check("bloqueado no permite login ni con contraseña correcta (429)", blocked.status === 429, String(blocked.status));
  const bobUnaffected = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "bob@example.com", password: "password123" }),
  });
  check("el bloqueo es por cuenta, Bob sigue pudiendo entrar", bobUnaffected.status === 200, String(bobUnaffected.status));
  await bobUnaffected.text();
} finally {
  server.close();
  state.runtime.supervisor.unload().catch(() => undefined);
  state.close();
  await rm(home, { recursive: true, force: true }).catch(() => undefined);
  await rm(workspace, { recursive: true, force: true }).catch(() => undefined);
}

console.log(failures ? `\n${failures} fallo(s)` : "\ntodo correcto");
process.exit(failures ? 1 : 0);
