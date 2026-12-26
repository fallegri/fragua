import { createServer } from "node:http";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";

const PORT = 7322;
const LLM_PORT = 8895;
const TTL_MS = 2500;

const home = await mkdtemp(path.join(tmpdir(), "fragua-claims-home-"));
const workspace = await mkdtemp(path.join(tmpdir(), "fragua-claims-ws-"));
process.env.FRAGUA_HOME = home;
process.env.FRAGUA_CLAIM_TTL_MS = String(TTL_MS);
process.env.FRAGUA_CLAIM_WAIT_MS = "180";
process.env.FRAGUA_CLAIM_BASE_MS = "40";
process.env.FRAGUA_CLAIM_MAX_MS = "80";
process.env.FRAGUA_CLAIM_HEARTBEAT_MS = "100";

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

/** Mock que ejecuta la herramienta indicada en el mensaje `TOOL <name> <json>`. */
function startToolLlm(port: number): Promise<ReturnType<typeof createServer>> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        const payload = JSON.parse(raw || "{}") as {
          messages?: { role: string; content?: unknown }[];
        };
        const messages = payload.messages ?? [];
        const last = messages[messages.length - 1];
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (last?.role === "user") {
          const text = typeof last.content === "string" ? last.content.trim() : "";
          let name = "write_file";
          let args: Record<string, unknown> = { path: "out.txt", content: "hola" };
          const match = /^TOOL\s+(\S+)\s+([\s\S]+)$/.exec(text);
          if (match) {
            name = match[1]!;
            args = JSON.parse(match[2]!) as Record<string, unknown>;
          }
          const frame = {
            choices: [
              {
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_1",
                      function: { name, arguments: JSON.stringify(args) },
                    },
                  ],
                },
              },
            ],
          };
          res.write(`data: ${JSON.stringify(frame)}\n\n`);
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n\n`,
          );
        } else {
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: { content: "fin: ok" } }] })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
          );
        }
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

const llm = await startToolLlm(LLM_PORT);
const { AppState } = await import("../apps/server/src/state.js");
const { createApp } = await import("../apps/server/src/routes.js");
const { resolveInside } = await import("../packages/core/src/tools/util.js");
const { checkTool, checkWrite, parseScopeJson } = await import("../packages/core/src/policy.js");

const state = new AppState();
const app = createApp(state);
const server = serve({ fetch: app.fetch, port: PORT, hostname: "127.0.0.1" });
const base = `http://127.0.0.1:${PORT}`;

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const json = (res: Response) => res.json() as Promise<Record<string, unknown>>;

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
  const body = (await res.json()) as { user?: { id: string } };
  const cookie = res.headers.getSetCookie()[0]?.split(";")[0] ?? "";
  return { res, body, cookie, id: body.user?.id ?? "" };
}

async function invite(cookie: string, email: string) {
  const res = await fetch(`${base}/api/users/invites`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ email, role: "member" }),
  });
  const body = (await res.json()) as { invite?: { token: string } };
  return body.invite?.token ?? "";
}

interface AgentSseEvent {
  type?: string;
  call?: { name?: string };
  content?: string;
  isError?: boolean;
  message?: string;
}

/** Envía un chat y devuelve los eventos SSE ya parseados. */
async function chat(cookie: string, sessionId: string, text: string) {
  const res = await fetch(`${base}/api/sessions/${sessionId}/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ text }),
  });
  const raw = await res.text();
  const events: AgentSseEvent[] = [];
  for (const block of raw.split("\n\n")) {
    const line = block.split("\n").find((l) => l.startsWith("data:"));
    if (!line) continue;
    const data = line.slice(5).trim();
    if (!data) continue;
    try {
      events.push(JSON.parse(data) as AgentSseEvent);
    } catch {
      // ignorar frames raros
    }
  }
  return { res, events, raw, toolTexts: toolTexts(events) };
}

function toolTexts(events: AgentSseEvent[]): { content: string; isError: boolean }[] {
  return events
    .filter((e) => e.type === "tool_end")
    .map((e) => ({ content: String(e.content ?? ""), isError: e.isError === true }));
}

interface Task {
  id: string;
  projectId: string | null;
  worktreePath: string | null;
  branch: string | null;
  scopeJson: string | null;
}

interface FileClaim {
  pathKey: string;
  userId: string;
  sessionId: string;
  reason: string | null;
  acquired: string;
  renewed: string;
  expires: string;
}

async function createTask(
  cookie: string,
  projectId: string,
  input: { title?: string; scope?: Record<string, unknown> },
): Promise<Task> {
  const res = await fetch(`${base}/api/projects/${projectId}/tasks`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ title: input.title ?? "Tarea", ...(input.scope ? { scope: input.scope } : {}) }),
  });
  const body = (await res.json()) as { task?: Task; error?: string };
  if (res.status !== 201 || !body.task) {
    throw new Error(`crear tarea ${res.status}: ${body.error ?? "sin tarea"}`);
  }
  return body.task;
}

async function listClaims(cookie: string, projectId: string) {
  const res = await fetch(`${base}/api/projects/${projectId}/claims`, {
    headers: { cookie },
  });
  const body = (await res.json()) as { claims?: FileClaim[]; error?: string };
  return { res, claims: body.claims ?? [], error: body.error };
}

async function listAudit(cookie: string, projectId: string) {
  const res = await fetch(`${base}/api/projects/${projectId}/audit?limit=200`, {
    headers: { cookie },
  });
  const body = (await res.json()) as {
    entries?: { action: string; detail: string; userId: string | null }[];
    error?: string;
  };
  return { res, entries: body.entries ?? [], error: body.error };
}

async function releaseClaim(
  cookie: string,
  projectId: string,
  key: string,
  reason?: string,
) {
  const res = await fetch(
    `${base}/api/projects/${projectId}/claims/${encodeURIComponent(key)}/release`,
    {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify(reason ? { reason } : {}),
    },
  );
  const body = (await res.json().catch(() => ({}))) as { ok?: boolean; broken?: boolean; error?: string };
  return { res, body };
}

const baseScope = {
  write: ["out.txt", "src/**", "package.json"],
  read: ["**"],
  deny: [".env", "src/secret/**"],
  tools: ["read_file", "write_file", "edit_file", "run_bash"],
  hotspots: [],
};

try {
  // --- Policy engine y jail (unitario) ------------------------------------
  const parsed = parseScopeJson(JSON.stringify(baseScope));
  check("policy: parsea scope_json", Boolean(parsed), JSON.stringify(parsed));
  check(
    "policy: writeSet permite archivo del alcance",
    checkWrite(parsed!, "out.txt") === "allow" && checkWrite(parsed!, "src/a.ts") === "allow",
  );
  check("policy: fuera del writeSet deniega", checkWrite(parsed!, "secret.txt") === "deny");
  check(
    "policy: denySet gana sobre writeSet",
    checkWrite(parsed!, "src/secret/x.ts") === "deny",
  );
  check(
    "policy: traversal denegado",
    checkWrite(parsed!, "../fuera.txt") === "deny" && checkWrite(parsed!, "src/../../x") === "deny",
  );
  check(
    "policy: herramienta no habilitada deniega",
    checkTool(parsed!, "list_dir") === "deny" && checkTool(parsed!, "run_bash") === "allow",
  );

  const jailWs = await mkdtemp(path.join(tmpdir(), "fragua-claims-jail-"));
  const outside = await mkdtemp(path.join(tmpdir(), "fragua-claims-out-"));
  let lexicalThrew = false;
  try {
    resolveInside(jailWs, "../fuera.txt");
  } catch {
    lexicalThrew = true;
  }
  check("jail: ruta léxica fuera rechazada", lexicalThrew);

  let linkThrew = false;
  try {
    await symlink(outside, path.join(jailWs, "escape"), process.platform === "win32" ? "junction" : "dir");
    try {
      resolveInside(jailWs, "escape/secret.txt");
    } catch {
      linkThrew = true;
    }
  } catch (err) {
    console.log(`aviso: no se pudo crear symlink/junction de prueba: ${(err as Error).message}`);
  }
  check("jail: symlink/junction fuera rechazado por realpath", linkThrew);
  await rm(jailWs, { recursive: true, force: true }).catch(() => undefined);
  await rm(outside, { recursive: true, force: true }).catch(() => undefined);

  // --- Cuentas y proyecto --------------------------------------------------
  const alice = await register("alice@example.com", "Alice");
  check("registro Alice (owner)", alice.res.status === 201 && Boolean(alice.id));
  const bob = await register(
    "bob@example.com",
    "Bob",
    await invite(alice.cookie, "bob@example.com"),
  );
  check("registro Bob (member)", bob.res.status === 201, String(bob.res.status));
  const carol = await register(
    "carol@example.com",
    "Carol",
    await invite(alice.cookie, "carol@example.com"),
  );
  check("registro Carol (member)", carol.res.status === 201, String(carol.res.status));

  const projRes = await fetch(`${base}/api/projects`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: alice.cookie },
    body: JSON.stringify({ name: "Claims Demo" }),
  });
  const projBody = (await projRes.json()) as { project?: { id: string; workspacePath: string } };
  const project = projBody.project!;
  check("proyecto creado", projRes.status === 201 && Boolean(project?.id));

  const carolClaims = await listClaims(carol.cookie, project.id);
  check("no miembro no lista claims (403)", carolClaims.res.status === 403, String(carolClaims.res.status));
  const carolAudit = await listAudit(carol.cookie, project.id);
  check("no miembro no ve auditoría (403)", carolAudit.res.status === 403, String(carolAudit.res.status));

  // --- Tarea A: escribe out.txt y adquiere claim ---------------------------
  const taskA = await createTask(alice.cookie, project.id, { title: "A", scope: baseScope });
  check("tarea A con scope persistido", parseScopeJson(taskA.scopeJson)?.tools.includes("run_bash") === true);

  const writeA = await chat(
    alice.cookie,
    taskA.id,
    'TOOL write_file {"path":"out.txt","content":"de A"}',
  );
  check(
    "A escribe out.txt dentro de su worktree",
    writeA.res.status === 200 &&
      writeA.toolTexts.some((t) => !t.isError && t.content.includes("Escrito out.txt")) &&
      (await readFile(path.join(taskA.worktreePath!, "out.txt"), "utf8").catch(() => "")) === "de A",
    writeA.toolTexts.map((t) => t.content).join(" | ").slice(0, 180),
  );

  const claimsAfterA = await listClaims(alice.cookie, project.id);
  const claimA = claimsAfterA.claims.find((c) => c.pathKey === "out.txt");
  check(
    "claim out.txt registrado con dueño/tarea/TTL",
    claimsAfterA.res.status === 200 &&
      claimA?.userId === alice.id &&
      claimA?.sessionId === taskA.id &&
      new Date(claimA.expires).getTime() > Date.now(),
    JSON.stringify(claimA),
  );
  const auditAfterA = await listAudit(alice.cookie, project.id);
  check(
    "claim.acquire auditado",
    auditAfterA.entries.some((e) => e.action === "claim.acquire" && e.detail.includes("out.txt")),
  );

  // Bob entra al proyecto como member (sin permisos de admin).
  const addBob = await fetch(`${base}/api/projects/${project.id}/members`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: alice.cookie },
    body: JSON.stringify({ email: "bob@example.com", role: "member" }),
  });
  check("Alice añade a Bob como member", addBob.status === 200, String(addBob.status));
  await addBob.text();

  // --- Tarea B (mismo dueño humano, otra sesión) choca con el claim --------
  const taskBRes = await fetch(`${base}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: alice.cookie },
    body: JSON.stringify({ model: "mock/mock-1", mode: "build", projectId: project.id, title: "B" }),
  });
  const taskB = (await (await taskBRes.json()) as { session: Task }).session;
  check("tarea B vía /api/sessions", taskBRes.status === 201 && taskB.projectId === project.id);

  const writeB = await chat(
    alice.cookie,
    taskB.id,
    'TOOL write_file {"path":"out.txt","content":"de B"}',
  );
  const blocked = writeB.toolTexts.find((t) => t.isError)?.content ?? "";
  check(
    "segunda tarea recibe aviso de claim ocupado",
    blocked.includes("No se pudo reservar") && blocked.includes("Alice"),
    blocked.slice(0, 220),
  );
  check(
    "la segunda tarea no escribe el archivo ajeno",
    !existsSync(path.join(taskB.worktreePath!, "out.txt")),
  );
  const stillA = await listClaims(alice.cookie, project.id);
  check(
    "el claim sigue siendo de la tarea A",
    stillA.claims.length === 1 && stillA.claims[0]?.sessionId === taskA.id,
  );

  // --- Petición de relevo y liberación ------------------------------------
  const bobClaims = await listClaims(bob.cookie, project.id);
  check(
    "miembro ve los claims del proyecto",
    bobClaims.res.status === 200 && bobClaims.claims.some((c) => c.pathKey === "out.txt"),
  );
  const bobAudit = await listAudit(bob.cookie, project.id);
  check("member no ve auditoría (403)", bobAudit.res.status === 403, String(bobAudit.res.status));

  const requestRes = await fetch(
    `${base}/api/projects/${project.id}/claims/${encodeURIComponent("out.txt")}/request`,
    { method: "POST", headers: { cookie: bob.cookie } },
  );
  check("miembro pide relevo (200)", requestRes.status === 200, String(requestRes.status));
  await requestRes.text();

  const bobBreak = await releaseClaim(bob.cookie, project.id, "out.txt", "quiero yo");
  check("member no puede romper un claim ajeno (403)", bobBreak.res.status === 403, String(bobBreak.res.status));

  const aliceRelease = await releaseClaim(alice.cookie, project.id, "out.txt");
  check(
    "titular libera su claim (200)",
    aliceRelease.res.status === 200 && aliceRelease.body.broken === false,
    `${aliceRelease.res.status} ${JSON.stringify(aliceRelease.body)}`,
  );
  const afterRelease = await listClaims(alice.cookie, project.id);
  check("claim liberado desaparece", afterRelease.claims.length === 0);

  // --- Carol (admin del proyecto) escribe; Alice hace break-glass ----------
  const addCarol = await fetch(`${base}/api/projects/${project.id}/members`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: alice.cookie },
    body: JSON.stringify({ email: "carol@example.com", role: "admin" }),
  });
  check("Alice añade a Carol como admin del proyecto", addCarol.status === 200, String(addCarol.status));
  await addCarol.text();

  const taskC = await createTask(carol.cookie, project.id, { title: "C", scope: baseScope });
  const writeC = await chat(
    carol.cookie,
    taskC.id,
    'TOOL write_file {"path":"out.txt","content":"de C"}',
  );
  check(
    "admin del proyecto (Carol) escribe y reclama out.txt",
    writeC.toolTexts.some((t) => !t.isError && t.content.includes("Escrito out.txt")),
    writeC.toolTexts.map((t) => t.content).join(" | ").slice(0, 180),
  );
  const claimC = (await listClaims(alice.cookie, project.id)).claims.find((c) => c.pathKey === "out.txt");
  check("claim de Carol registrado", claimC?.userId === carol.id && claimC?.sessionId === taskC.id);

  const bobBreakCarol = await releaseClaim(bob.cookie, project.id, "out.txt", "motivo");
  check("member no rompe claim de admin (403)", bobBreakCarol.res.status === 403, String(bobBreakCarol.res.status));

  const noReason = await releaseClaim(alice.cookie, project.id, "out.txt");
  check("break-glass sin motivo se rechaza (400)", noReason.res.status === 400, String(noReason.res.status));
  const broken = await releaseClaim(alice.cookie, project.id, "out.txt", "relevo urgente de prueba");
  check(
    "owner rompe claim ajeno con motivo (200)",
    broken.res.status === 200 && broken.body.broken === true,
    `${broken.res.status} ${JSON.stringify(broken.body)}`,
  );
  const afterBreak = await listClaims(alice.cookie, project.id);
  check("claim roto desaparece", afterBreak.claims.length === 0);

  // --- Tarea B vuelve a escribir, hotspot y borrado -----------------------
  const writeB2 = await chat(
    alice.cookie,
    taskB.id,
    'TOOL write_file {"path":"out.txt","content":"de B"}',
  );
  check(
    "tras el break-glass, la tarea B puede escribir out.txt",
    writeB2.toolTexts.some((t) => !t.isError && t.content.includes("Escrito out.txt")) &&
      (await readFile(path.join(taskB.worktreePath!, "out.txt"), "utf8").catch(() => "")) === "de B",
    writeB2.toolTexts.map((t) => t.content).join(" | ").slice(0, 180),
  );
  const releaseB = await releaseClaim(alice.cookie, project.id, "out.txt");
  check("liberar claim de B", releaseB.res.status === 200, String(releaseB.res.status));

  const hotspotWrite = await chat(
    alice.cookie,
    taskB.id,
    'TOOL write_file {"path":"package.json","content":"{}"}',
  );
  check(
    "hotspot package.json se escribe y se marca como hotspot",
    hotspotWrite.toolTexts.some((t) => !t.isError && t.content.includes("Escrito package.json")),
    hotspotWrite.toolTexts.map((t) => t.content).join(" | ").slice(0, 180),
  );
  const hotspotClaim = (await listClaims(alice.cookie, project.id)).claims.find(
    (c) => c.pathKey === "package.json",
  );
  check("claim de hotspot con reason=hotspot", hotspotClaim?.reason === "hotspot", JSON.stringify(hotspotClaim));

  const deleteB = await fetch(`${base}/api/sessions/${taskB.id}`, {
    method: "DELETE",
    headers: { cookie: alice.cookie },
  });
  check("borrar tarea B (200)", deleteB.status === 200, String(deleteB.status));
  await deleteB.text();
  const afterDelete = await listClaims(alice.cookie, project.id);
  check("borrar tarea libera sus claims", afterDelete.claims.length === 0);

  // --- Policy enforcement real sobre la tarea A ---------------------------
  const outsideWrite = await chat(
    alice.cookie,
    taskA.id,
    'TOOL write_file {"path":"secret.txt","content":"no"}',
  );
  check(
    "agente no escribe fuera del writeSet",
    outsideWrite.toolTexts.some((t) => t.isError && t.content.includes("fuera del writeSet")) &&
      !existsSync(path.join(taskA.worktreePath!, "secret.txt")),
    outsideWrite.toolTexts.map((t) => t.content).join(" | ").slice(0, 180),
  );

  const denyWrite = await chat(
    alice.cookie,
    taskA.id,
    'TOOL write_file {"path":"src/secret/x.ts","content":"no"}',
  );
  check(
    "denySet gana sobre writeSet también en el agente",
    denyWrite.toolTexts.some((t) => t.isError) &&
      !existsSync(path.join(taskA.worktreePath!, "src", "secret", "x.ts")),
    denyWrite.toolTexts.map((t) => t.content).join(" | ").slice(0, 180),
  );

  const denyRead = await chat(
    alice.cookie,
    taskA.id,
    'TOOL read_file {"path":".env"}',
  );
  check(
    "agente no lee denySet (.env)",
    denyRead.toolTexts.some((t) => t.isError && t.content.includes("fuera del readSet")),
    denyRead.toolTexts.map((t) => t.content).join(" | ").slice(0, 180),
  );

  const toolDeny = await chat(
    alice.cookie,
    taskA.id,
    'TOOL list_dir {"path":"."}',
  );
  check(
    "herramienta no habilitada en scope se deniega",
    toolDeny.toolTexts.some((t) => t.isError && t.content.includes('no está habilitada')),
    toolDeny.toolTexts.map((t) => t.content).join(" | ").slice(0, 180),
  );

  const staleHash = await chat(
    alice.cookie,
    taskA.id,
    'TOOL write_file {"path":"out.txt","content":"pisado","expectedHash":"0000"}',
  );
  check(
    "expectedHash obsolete rechaza la escritura",
    staleHash.toolTexts.some((t) => t.isError && t.content.includes("cambió")) &&
      (await readFile(path.join(taskA.worktreePath!, "out.txt"), "utf8").catch(() => "")) === "de A",
    staleHash.toolTexts.map((t) => t.content).join(" | ").slice(0, 180),
  );
  // El intento fallido ya reservó el claim antes de comprobar el hash: se libera.
  await releaseClaim(alice.cookie, project.id, "out.txt");

  const nestedWrite = await chat(
    alice.cookie,
    taskA.id,
    'TOOL write_file {"path":"src/a.ts","content":"export const a = 1;\\n"}',
  );
  check(
    "A escribe archivo anidado permitido",
    nestedWrite.toolTexts.some((t) => !t.isError && t.content.includes("Escrito src/a.ts")),
    nestedWrite.toolTexts.map((t) => t.content).join(" | ").slice(0, 180),
  );
  const nestedClaim = (await listClaims(alice.cookie, project.id)).claims.find(
    (c) => c.pathKey === "src/a.ts",
  );
  check("claim con ruta normalizada src/a.ts", nestedClaim?.sessionId === taskA.id);
  const releaseNested = await releaseClaim(alice.cookie, project.id, "src/a.ts");
  check(
    "liberar claim con ruta codificada (src%2Fa.ts)",
    releaseNested.res.status === 200 &&
      (await listClaims(alice.cookie, project.id)).claims.every((c) => c.pathKey !== "src/a.ts"),
    `${releaseNested.res.status} ${JSON.stringify(releaseNested.body)}`,
  );

  const runBashA = await chat(
    alice.cookie,
    taskA.id,
    'TOOL run_bash {"command":"echo HOLA_BASH"}',
  );
  check(
    "owner/admin puede ejecutar run_bash (si está en scope)",
    runBashA.toolTexts.some((t) => !t.isError && t.content.includes("HOLA_BASH")),
    runBashA.toolTexts.map((t) => t.content).join(" | ").slice(0, 180),
  );

  // --- Member no puede ejecutar run_bash ----------------------------------
  const taskD = await createTask(bob.cookie, project.id, {
    title: "D",
    scope: {
      write: ["out.txt"],
      read: ["**"],
      deny: [],
      tools: ["read_file", "write_file", "run_bash"],
      hotspots: [],
    },
  });
  const runBashBob = await chat(
    bob.cookie,
    taskD.id,
    'TOOL run_bash {"command":"echo NO_PUEDO"}',
  );
  check(
    "member no ejecuta run_bash aunque esté en su scope",
    runBashBob.toolTexts.some(
      (t) => t.isError && t.content.includes("requiere autorización de un owner/admin"),
    ),
    runBashBob.toolTexts.map((t) => t.content).join(" | ").slice(0, 180),
  );

  // --- TTL: el claim de Carol caduca sin renovación ------------------------
  const writeC2 = await chat(
    carol.cookie,
    taskC.id,
    'TOOL write_file {"path":"out.txt","content":"de C2","expectedHash":""}',
  );
  // expectedHash vacío se ignora; el archivo ya existe en el worktree de C.
  check(
    "Carol vuelve a reclamar out.txt",
    writeC2.toolTexts.some((t) => !t.isError) &&
      (await listClaims(alice.cookie, project.id)).claims.some((c) => c.sessionId === taskC.id),
    writeC2.toolTexts.map((t) => t.content).join(" | ").slice(0, 180),
  );
  await sleep(TTL_MS + 250);
  const afterTtl = await listClaims(alice.cookie, project.id);
  check("claim caducado por TTL desaparece", afterTtl.claims.length === 0, JSON.stringify(afterTtl.claims));

  // --- Auditoría completa --------------------------------------------------
  const audit = await listAudit(alice.cookie, project.id);
  const actions = new Set(audit.entries.map((e) => e.action));
  check(
    "auditoría contiene acciones clave",
    ["claim.acquire", "claim.busy", "claim.request", "claim.break", "policy.deny", "tool.run_bash"].every(
      (action) => actions.has(action),
    ),
    [...actions].sort().join(", "),
  );
  check(
    "break-glass auditado con motivo",
    audit.entries.some((e) => e.action === "claim.break" && e.detail.includes("relevo urgente de prueba")),
  );
  check(
    "run_bash auditado con comando y salida",
    audit.entries.some(
      (e) =>
        e.action === "tool.run_bash" &&
        e.detail.includes("HOLA_BASH") &&
        e.detail.includes("echo HOLA_BASH"),
    ),
  );
  const carolAuditAfter = await listAudit(carol.cookie, project.id);
  check("admin del proyecto sí ve auditoría", carolAuditAfter.res.status === 200, String(carolAuditAfter.res.status));
  void carolAuditAfter;
} finally {
  server.close();
  llm.close();
  state.runtime.supervisor.unload().catch(() => undefined);
  state.close();
  await rm(home, { recursive: true, force: true }).catch(() => undefined);
  await rm(workspace, { recursive: true, force: true }).catch(() => undefined);
}

console.log(failures ? `\n${failures} fallo(s)` : "\ntodo correcto");
process.exit(failures ? 1 : 0);
