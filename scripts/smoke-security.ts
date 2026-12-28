import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";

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
