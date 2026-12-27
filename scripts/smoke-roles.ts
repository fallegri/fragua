import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";

const PORT = 7324;
const LLM_PORT = 8893;

const home = await mkdtemp(path.join(tmpdir(), "fragua-roles-home-"));
const workspace = await mkdtemp(path.join(tmpdir(), "fragua-roles-ws-"));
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

/** Mock OpenAI-compatible que ejecuta `TOOL <name> <json>` del mensaje del usuario. */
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
          let args: Record<string, unknown> = { path: "default.txt", content: "hola" };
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

async function readText(file: string): Promise<string> {
  try {
    return (await readFile(file, "utf8")).replace(/\r\n/g, "\n");
  } catch {
    return "";
  }
}

async function register(email: string, name: string, inviteToken?: string) {
  const res = await fetch(`${base}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email,
      name,
      password: "password123",
      ...(inviteToken ? { invite: inviteToken } : {}),
    }),
  });
  const body = (await res.json()) as { user?: { id: string }; error?: string };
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

async function req(
  cookie: string,
  method: string,
  url: string,
  body?: unknown,
): Promise<{ res: Response; body: Record<string, unknown> }> {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: {
      cookie,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const parsed = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { res, body: parsed };
}

interface AgentSseEvent {
  type?: string;
  runId?: string;
  approvalId?: string;
  content?: string;
  isError?: boolean;
  message?: string;
}

/** Envía un chat y consume el SSE; aprueba automáticamente las tools que lo pidan. */
async function chat(cookie: string, sessionId: string, text: string) {
  const res = await fetch(`${base}/api/sessions/${sessionId}/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ text }),
  });
  const events: AgentSseEvent[] = [];
  let runId: string | null = null;
  let approvals = 0;
  if (res.ok && res.body) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const handleFrame = async (frame: string) => {
      const dataLines = frame.split("\n").filter((l) => l.startsWith("data:"));
      if (!dataLines.length) return;
      const data = dataLines.map((l) => l.slice(5).trim()).join("\n");
      if (!data) return;
      let event: AgentSseEvent;
      try {
        event = JSON.parse(data) as AgentSseEvent;
      } catch {
        return;
      }
      events.push(event);
      if (event.type === "run_start" && event.runId) runId = event.runId;
      if (event.type === "approval" && event.approvalId && runId) {
        approvals++;
        await fetch(`${base}/api/runs/${runId}/approve`, {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ approvalId: event.approvalId, approved: true }),
        })
          .then((r) => r.text())
          .catch(() => undefined);
      }
    };
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        await handleFrame(frame);
      }
    }
    if (buffer.trim()) await handleFrame(buffer);
  }
  return {
    res,
    events,
    approvals,
    toolTexts: events
      .filter((e) => e.type === "tool_end")
      .map((e) => ({ content: String(e.content ?? ""), isError: e.isError === true })),
  };
}

interface Task {
  id: string;
  title: string;
  projectId: string | null;
  worktreePath: string | null;
  branch: string | null;
  status: string;
  ownerId: string | null;
  actorId: string | null;
  actorKind: "human" | "agent";
  scopeJson: string | null;
}

async function createTask(
  cookie: string,
  projectId: string,
  input: Record<string, unknown>,
): Promise<{ status: number; task: Task | null; error?: string }> {
  const r = await req(cookie, "POST", `/api/projects/${projectId}/tasks`, input);
  const task = (r.body.task as Task | undefined) ?? null;
  return { status: r.res.status, task, error: r.body.error as string | undefined };
}

async function agentWrite(cookie: string, sessionId: string, relPath: string, content: string) {
  return chat(cookie, sessionId, `TOOL write_file ${JSON.stringify({ path: relPath, content })}`);
}

function wroteOk(
  result: { toolTexts: { content: string; isError: boolean }[] },
  relPath: string,
): boolean {
  return result.toolTexts.some((t) => !t.isError && t.content.includes(`Escrito ${relPath}`));
}

function denied(
  result: { toolTexts: { content: string; isError: boolean }[] },
  fragment = "Denegado",
): boolean {
  return result.toolTexts.some((t) => t.isError && t.content.includes(fragment));
}

async function getScope(cookie: string, taskId: string) {
  const r = await req(cookie, "GET", `/api/tasks/${taskId}/scope`);
  return {
    status: r.res.status,
    body: r.body as {
      scope?: { write: string[]; deny: string[]; tools: string[] };
      expansions?: { id: string; status: string; paths: string[]; expiresAt: string | null }[];
      actorKind?: string;
      actorId?: string | null;
      error?: string;
    },
  };
}

const manifest = {
  domains: {
    frontend: { write: ["web/**"] },
    backend: { write: ["api/**"] },
    dba: { write: ["db/**"] },
  },
  sensitive: ["db/**", "api/auth/**"],
  deny: ["secrets/**"],
  hotspots: ["api/shared/**"],
  checks: [],
};

interface MergeView {
  id: string;
  status: string;
  authorId: string;
  sourceBranch: string;
  targetBranch: string;
  diffStat: { files: { path: string }[]; fileCount: number } | null;
  requiredApprovals: {
    capability: string;
    patterns: string[];
    files: string[];
    satisfiedBy: string[];
  }[];
  approvals: { userId: string; decision: string; userName: string | null }[];
  checkOutput: string | null;
  lastError: string | null;
}

async function getMerge(cookie: string, projectId: string, mergeId: string) {
  const r = await req(cookie, "GET", `/api/projects/${projectId}/merges/${mergeId}`);
  return { status: r.res.status, merge: r.body.merge as MergeView | undefined, error: r.body.error as string | undefined };
}

async function waitMerge(
  cookie: string,
  projectId: string,
  mergeId: string,
  statuses: string[],
  timeoutMs = 15_000,
): Promise<MergeView | undefined> {
  const deadline = Date.now() + timeoutMs;
  let last: MergeView | undefined;
  while (Date.now() < deadline) {
    const { merge } = await getMerge(cookie, projectId, mergeId);
    if (merge) {
      last = merge;
      if (statuses.includes(merge.status)) return merge;
    }
    await sleep(50);
  }
  return last;
}

try {
  // --- Cuentas, proyecto y manifiesto -------------------------------------
  const alice = await register("alice@example.com", "Alice");
  check("registro de Alice (owner)", alice.res.status === 201 && Boolean(alice.id), String(alice.res.status));
  const bob = await register("bob@example.com", "Bob", await invite(alice.cookie, "bob@example.com"));
  const carol = await register("carol@example.com", "Carol", await invite(alice.cookie, "carol@example.com"));
  const dave = await register("dave@example.com", "Dave", await invite(alice.cookie, "dave@example.com"));
  check(
    "registro de Bob, Carol y Dave",
    bob.res.status === 201 && carol.res.status === 201 && dave.res.status === 201,
  );

  const proj = await req(alice.cookie, "POST", "/api/projects", { name: "Roles Demo" });
  const project = proj.body.project as { id: string; workspacePath: string; defaultBranch: string };
  const projectId = project.id;
  const repo = project.workspacePath;
  check("proyecto creado con repo propio", proj.res.status === 201 && Boolean(projectId));

  for (const b of [bob, carol]) {
    const add = await req(alice.cookie, "POST", `/api/projects/${projectId}/members`, {
      email: b === bob ? "bob@example.com" : "carol@example.com",
      role: "member",
    });
    check(`Alice añade a ${b === bob ? "Bob" : "Carol"} como member`, add.res.status === 200, String(add.res.status));
  }

  const defaultManifest = await req(bob.cookie, "GET", `/api/projects/${projectId}/manifest`);
  check(
    "GET manifiesto por un miembro (defaults, sin archivo)",
    defaultManifest.res.status === 200 &&
      defaultManifest.body.exists === false &&
      typeof defaultManifest.body.manifest === "object",
    String(defaultManifest.res.status),
  );
  const bobPut = await req(bob.cookie, "PUT", `/api/projects/${projectId}/manifest`, manifest);
  check("member no edita el manifiesto (403)", bobPut.res.status === 403, String(bobPut.res.status));
  const davePut = await req(dave.cookie, "PUT", `/api/projects/${projectId}/manifest`, manifest);
  check("no miembro no edita el manifiesto (403)", davePut.res.status === 403, String(davePut.res.status));
  const alicePut = await req(alice.cookie, "PUT", `/api/projects/${projectId}/manifest`, manifest);
  check(
    "owner guarda manifiesto y lo commitea en main",
    alicePut.res.status === 200 &&
      existsSync(path.join(repo, "fragua.project.json")) &&
      (await readText(path.join(repo, "fragua.project.json"))).includes('"frontend"'),
    `${alicePut.res.status} ${String(alicePut.body.error ?? "")}`,
  );
  const putManifestNow = await req(alice.cookie, "GET", `/api/projects/${projectId}/manifest`);
  const savedManifest = putManifestNow.body.manifest as {
    domains?: Record<string, { write: string[] }>;
    checks?: unknown[];
  };
  check(
    "GET manifiesto conserva dominios, sensibles y checks",
    putManifestNow.body.exists === true &&
      savedManifest.domains?.backend?.write[0] === "api/**" &&
      Array.isArray(savedManifest.checks),
    JSON.stringify(savedManifest),
  );

  // --- Perfiles de miembro (PATCH) ----------------------------------------
  const bobProfile = await req(alice.cookie, "PATCH", `/api/projects/${projectId}/members/${bob.id}`, {
    specialties: ["frontend"],
  });
  check(
    "admin asigna especialidad frontend a Bob",
    bobProfile.res.status === 200 &&
      (bobProfile.body.member as { specialties: string[] } | null)?.specialties?.[0] === "frontend",
    `${bobProfile.res.status} ${String(bobProfile.body.error ?? "")}`,
  );
  const carolProfile = await req(alice.cookie, "PATCH", `/api/projects/${projectId}/members/${carol.id}`, {
    specialties: ["backend"],
    capabilities: ["approve:merge", "approve:security"],
  });
  check(
    "admin asigna a Carol backend + approve:merge + approve:security",
    carolProfile.res.status === 200 &&
      (carolProfile.body.member as { capabilities: string[] } | null)?.capabilities?.includes(
        "approve:security",
      ) === true,
    `${carolProfile.res.status} ${String(carolProfile.body.error ?? "")}`,
  );
  const bobSelfPatch = await req(bob.cookie, "PATCH", `/api/projects/${projectId}/members/${bob.id}`, {
    capabilities: ["approve:merge"],
  });
  check("member no se auto-asigna capacidades (403)", bobSelfPatch.res.status === 403, String(bobSelfPatch.res.status));
  const badCap = await req(alice.cookie, "PATCH", `/api/projects/${projectId}/members/${bob.id}`, {
    capabilities: ["root"],
  });
  check("capacidad inválida rechazada (400)", badCap.res.status === 400, String(badCap.res.status));
  const badSpec = await req(alice.cookie, "PATCH", `/api/projects/${projectId}/members/${bob.id}`, {
    specialties: ["no valida!"],
  });
  check("especialidad inválida rechazada (400)", badSpec.res.status === 400, String(badSpec.res.status));

  // --- Perfiles de agente y orquestador -----------------------------------
  const profilesRes = await req(bob.cookie, "GET", `/api/projects/${projectId}/profiles`);
  const profiles = (profilesRes.body.profiles ?? []) as {
    id: string;
    specialty: string;
    domains: string[];
    write: string[];
    tools: string[];
  }[];
  check(
    "perfiles de agente derivados del manifiesto (3 dominios, sin run_bash)",
    profilesRes.res.status === 200 &&
      profiles.length === 3 &&
      profiles.find((p) => p.specialty === "frontend")?.write[0] === "web/**" &&
      profiles.find((p) => p.specialty === "dba")?.write[0] === "db/**" &&
      profiles.every((p) => !p.tools.includes("run_bash")),
    JSON.stringify(profiles.map((p) => [p.specialty, p.write])),
  );

  const bobOrch = await req(bob.cookie, "POST", `/api/projects/${projectId}/orchestrate`, {
    tasks: [{ title: "Backend de Bob", specialty: "backend" }],
  });
  check(
    "member no orquesta tareas de una especialidad que no tiene (403)",
    bobOrch.res.status === 403,
    `${bobOrch.res.status} ${String(bobOrch.body.error ?? "")}`,
  );
  const overlapPlan = await req(alice.cookie, "POST", `/api/projects/${projectId}/orchestrate`, {
    tasks: [
      { title: "Front A", specialty: "frontend" },
      { title: "Front B", specialty: "frontend" },
    ],
  });
  check(
    "plan con writeSets solapados se rechaza (409)",
    overlapPlan.res.status === 409 && String(overlapPlan.body.error ?? "").includes("solapado"),
    `${overlapPlan.res.status} ${String(overlapPlan.body.error ?? "")}`,
  );
  const orch = await req(alice.cookie, "POST", `/api/projects/${projectId}/orchestrate`, {
    title: "Feature multiagente",
    tasks: [
      { title: "UI", specialty: "frontend", paths: ["web/**"] },
      { title: "API", specialty: "backend", paths: ["api/**"] },
      { title: "Esquema", specialty: "dba", paths: ["db/**"] },
    ],
  });
  const orchTasks = (orch.body.tasks ?? []) as Task[];
  const orchWrites = orchTasks.map((t) => JSON.parse(t.scopeJson ?? "{}").write as string[]);
  check(
    "orquestador crea 3 tareas agente con writeSets disjuntos",
    orch.res.status === 201 &&
      orchTasks.length === 3 &&
      orchTasks.every((t) => t.actorKind === "agent" && t.actorId === alice.id) &&
      JSON.stringify(orchWrites) ===
        JSON.stringify([["web/**"], ["api/**"], ["db/**"]]),
    `${orch.res.status} ${JSON.stringify(orchWrites)} ${String(orch.body.error ?? "")}`,
  );
  const orchList = await req(alice.cookie, "GET", `/api/projects/${projectId}/tasks`);
  check(
    "las tareas del plan existen con worktrees/ramas propias",
    orchTasks.every(
      (t) =>
        t.worktreePath !== null &&
        existsSync(t.worktreePath) &&
        t.branch?.startsWith("fragua/alice/") === true,
    ),
    JSON.stringify(orchTasks.map((t) => t.branch)),
  );
  const aliceAudit0 = await req(alice.cookie, "GET", `/api/projects/${projectId}/audit?limit=500`);
  const auditActions0 = new Set(
    ((aliceAudit0.body.entries ?? []) as { action: string; detail: string }[]).map((e) => e.action),
  );
  check(
    "auditoría registra manifiesto, perfiles y plan del orquestador",
    ["manifest.update", "member.update", "orchestrator.plan"].every((a) => auditActions0.has(a)),
    [...auditActions0].sort().join(", "),
  );
  check(
    "orchestrator.plan audita actorKind agent y actorId humano",
    ((aliceAudit0.body.entries ?? []) as { action: string; detail: string }[]).some(
      (e) =>
        e.action === "orchestrator.plan" &&
        e.detail.includes('"actorKind":"agent"') &&
        e.detail.includes(alice.id),
    ),
  );

  // Limpia las tareas del plan para seguir con escenarios de alcance.
  for (const t of orchTasks) {
    const del = await req(alice.cookie, "DELETE", `/api/sessions/${t.id}`);
    if (del.res.status !== 200) check(`borrar tarea del plan ${t.title}`, false, String(del.res.status));
  }
  check(
    "tareas del plan eliminadas y worktrees limpios",
    orchTasks.every((t) => !existsSync(t.worktreePath!)),
  );

  // --- Alcance por dominio y enforcement del agente -----------------------
  const bobTaskRes = await createTask(bob.cookie, projectId, { title: "Web de Bob" });
  const bobTask = bobTaskRes.task!;
  check(
    "Bob (frontend) crea tarea con alcance web/** derivado del manifiesto",
    bobTaskRes.status === 201 &&
      JSON.stringify(JSON.parse(bobTask.scopeJson ?? "{}").write) === JSON.stringify(["web/**"]),
    `${bobTaskRes.status} ${bobTask?.scopeJson ?? ""} ${bobTaskRes.error ?? ""}`,
  );
  const bobScope0 = await getScope(bob.cookie, bobTask.id);
  check(
    "GET scope: write web/**, deny del manifiesto+seguros, tools sin run_bash",
    bobScope0.status === 200 &&
      JSON.stringify(bobScope0.body.scope?.write) === JSON.stringify(["web/**"]) &&
      bobScope0.body.scope?.deny.includes("secrets/**") === true &&
      bobScope0.body.scope?.deny.includes(".env") === true &&
      bobScope0.body.scope?.tools.includes("run_bash") === false &&
      bobScope0.body.actorKind === "human" &&
      bobScope0.body.actorId === bob.id,
    JSON.stringify(bobScope0.body.scope),
  );

  const okWeb = await agentWrite(bob.cookie, bobTask.id, "web/app.txt", "hola web\n");
  check(
    "agente de Bob escribe dentro de web/**",
    wroteOk(okWeb, "web/app.txt") &&
      (await readText(path.join(bobTask.worktreePath!, "web/app.txt"))) === "hola web\n",
    okWeb.toolTexts.map((t) => t.content).join(" | ").slice(0, 180),
  );
  const denyApi = await agentWrite(bob.cookie, bobTask.id, "api/server.txt", "fuera\n");
  check(
    "agente de Bob no escribe fuera de su dominio (api/**)",
    denied(denyApi) &&
      !existsSync(path.join(bobTask.worktreePath!, "api/server.txt")),
    denyApi.toolTexts.map((t) => t.content).join(" | ").slice(0, 180),
  );
  const denySecrets = await agentWrite(bob.cookie, bobTask.id, "secrets/key.txt", "x\n");
  check(
    "denySet del manifiesto bloquea secrets/**",
    denied(denySecrets) &&
      !existsSync(path.join(bobTask.worktreePath!, "secrets/key.txt")),
    denySecrets.toolTexts.map((t) => t.content).join(" | ").slice(0, 180),
  );
  const denyManifest = await agentWrite(
    bob.cookie,
    bobTask.id,
    "fragua.project.json",
    JSON.stringify({ domains: {} }),
  );
  check(
    "agente de member no edita fragua.project.json (solo owner/admin)",
    denied(denyManifest, "manifiesto"),
    denyManifest.toolTexts.map((t) => t.content).join(" | ").slice(0, 180),
  );

  const bobBypass = await createTask(bob.cookie, projectId, {
    title: "Bypass scope",
    scope: { write: ["**"], read: [], deny: [], tools: ["write_file"], hotspots: [] },
  });
  check(
    "member no puede saltarse el manifiesto con scope explícito (403)",
    bobBypass.status === 403,
    `${bobBypass.status} ${bobBypass.error ?? ""}`,
  );
  const bobFakeSpec = await createTask(bob.cookie, projectId, {
    title: "Backend falso",
    specialties: ["backend"],
  });
  check(
    "member no puede abrir tarea con especialidad ajena (403)",
    bobFakeSpec.status === 403,
    `${bobFakeSpec.status} ${bobFakeSpec.error ?? ""}`,
  );
  const bobSecond = await createTask(bob.cookie, projectId, { title: "Otra web de Bob" });
  check(
    "dos tareas activas del mismo dominio se solapan (409)",
    bobSecond.status === 409 && (bobSecond.error ?? "").includes("solapa"),
    `${bobSecond.status} ${bobSecond.error ?? ""}`,
  );

  const carolTaskRes = await createTask(carol.cookie, projectId, { title: "API de Carol" });
  const carolTask = carolTaskRes.task!;
  check(
    "Carol (backend) crea tarea disjunta api/**",
    carolTaskRes.status === 201 &&
      JSON.stringify(JSON.parse(carolTask.scopeJson ?? "{}").write) === JSON.stringify(["api/**"]),
    `${carolTaskRes.status} ${carolTask?.scopeJson ?? ""} ${carolTaskRes.error ?? ""}`,
  );
  const carolSecond = await createTask(carol.cookie, projectId, { title: "Otra API de Carol" });
  check(
    "dos tareas backend activas se solapan (409)",
    carolSecond.status === 409,
    `${carolSecond.status} ${carolSecond.error ?? ""}`,
  );
  const daveScope = await getScope(dave.cookie, bobTask.id);
  check("no miembro no ve el alcance de una tarea (403)", daveScope.status === 403, String(daveScope.status));
  const carolSeeBob = await getScope(carol.cookie, bobTask.id);
  check("miembro del proyecto ve el alcance de otra tarea (200)", carolSeeBob.status === 200, String(carolSeeBob.status));

  // --- Ampliaciones de alcance --------------------------------------------
  const expDenied = await req(bob.cookie, "POST", `/api/tasks/${bobTask.id}/scope/expand`, {
    paths: ["secrets/foo.txt"],
    reason: "necesito secreto",
  });
  check("ampliación a ruta denySet se rechaza (400)", expDenied.res.status === 400, String(expDenied.res.status));
  const expCovered = await req(bob.cookie, "POST", `/api/tasks/${bobTask.id}/scope/expand`, {
    paths: ["web/otro.txt"],
    reason: "ya está",
  });
  check("ampliación de ruta ya cubierta se rechaza (400)", expCovered.res.status === 400, String(expCovered.res.status));
  const expBob = await req(bob.cookie, "POST", `/api/tasks/${bobTask.id}/scope/expand`, {
    paths: ["api/shared/x.ts", "api/auth/login.ts"],
    reason: "contrato compartido y login",
  });
  const expBobId = (expBob.body.expansion as { id: string } | undefined)?.id ?? "";
  check(
    "Bob solicita ampliación a api/** (201 pending)",
    expBob.res.status === 201 &&
      Boolean(expBobId) &&
      (expBob.body.expansion as { status: string }).status === "pending" &&
      (expBob.body.expansion as { requiredDomains: string[] }).requiredDomains.includes("backend"),
    `${expBob.res.status} ${String(expBob.body.error ?? "")}`,
  );
  const bobApproveOwn = await req(bob.cookie, "POST", `/api/tasks/${bobTask.id}/scope/approve`, {
    expansionId: expBobId,
  });
  check("solicitante no aprueba su propia ampliación (403)", bobApproveOwn.res.status === 403, String(bobApproveOwn.res.status));
  const scopeBeforeApprove = await getScope(bob.cookie, bobTask.id);
  check(
    "ampliación pendiente aún no está activa en el alcance",
    scopeBeforeApprove.body.scope?.write.includes("api/shared/x.ts") === false,
  );
  const carolApproveExp = await req(carol.cookie, "POST", `/api/tasks/${bobTask.id}/scope/approve`, {
    expansionId: expBobId,
    ttlMs: 60_000,
  });
  check(
    "Carol (backend) aprueba la ampliación y el alcance incluye las rutas",
    carolApproveExp.res.status === 200 &&
      (carolApproveExp.body.scope as { write: string[] }).write.includes("api/shared/x.ts") &&
      (carolApproveExp.body.scope as { write: string[] }).write.includes("api/auth/login.ts") &&
      typeof carolApproveExp.body.expiresAt === "string",
    `${carolApproveExp.res.status} ${String(carolApproveExp.body.error ?? "")}`,
  );
  const okShared = await agentWrite(bob.cookie, bobTask.id, "api/shared/x.ts", "export const x = 1;\n");
  const okLogin = await agentWrite(
    bob.cookie,
    bobTask.id,
    "api/auth/login.ts",
    "export const login = true;\n",
  );
  check(
    "tras la ampliación el agente escribe api/shared/x.ts y api/auth/login.ts",
    wroteOk(okShared, "api/shared/x.ts") &&
      wroteOk(okLogin, "api/auth/login.ts") &&
      (await readText(path.join(bobTask.worktreePath!, "api/auth/login.ts"))).includes("login"),
    [okShared, okLogin].flatMap((r) => r.toolTexts.map((t) => t.content)).join(" | ").slice(0, 220),
  );

  // Ampliación con TTL corto: activa al aprobar y caducada después.
  const expTtl = await req(bob.cookie, "POST", `/api/tasks/${bobTask.id}/scope/expand`, {
    paths: ["api/other.ts"],
    reason: "temporal",
  });
  const expTtlId = (expTtl.body.expansion as { id: string } | undefined)?.id ?? "";
  const ttlApprove = await req(carol.cookie, "POST", `/api/tasks/${bobTask.id}/scope/approve`, {
    expansionId: expTtlId,
    ttlMs: 350,
  });
  const scopeTtlOn = await getScope(bob.cookie, bobTask.id);
  await sleep(550);
  const scopeTtlOff = await getScope(bob.cookie, bobTask.id);
  const denyAfterTtl = await agentWrite(bob.cookie, bobTask.id, "api/other.ts", "caducada\n");
  check(
    "ampliación con TTL: activa al aprobar, caducada después (agente denegado)",
    ttlApprove.res.status === 200 &&
      scopeTtlOn.body.scope?.write.includes("api/other.ts") === true &&
      scopeTtlOff.body.scope?.write.includes("api/other.ts") === false &&
      scopeTtlOff.body.scope?.write.includes("api/shared/x.ts") === true &&
      denied(denyAfterTtl),
    `${ttlApprove.res.status} ${JSON.stringify(scopeTtlOn.body.scope?.write)} -> ${JSON.stringify(scopeTtlOff.body.scope?.write)}`,
  );

  const expCarol = await req(carol.cookie, "POST", `/api/tasks/${carolTask.id}/scope/expand`, {
    paths: ["db/migrations/001.sql"],
    reason: "migración del esquema",
  });
  const expCarolId = (expCarol.body.expansion as { id: string } | undefined)?.id ?? "";
  check(
    "Carol solicita ampliación a db/migrations (dominio dba)",
    expCarol.res.status === 201 &&
      (expCarol.body.expansion as { requiredDomains: string[] }).requiredDomains.includes("dba"),
    `${expCarol.res.status} ${String(expCarol.body.error ?? "")}`,
  );
  const bobApproveCarolExp = await req(bob.cookie, "POST", `/api/tasks/${carolTask.id}/scope/approve`, {
    expansionId: expCarolId,
  });
  check(
    "Bob (frontend) no aprueba ampliación de dominio dba (403)",
    bobApproveCarolExp.res.status === 403,
    String(bobApproveCarolExp.res.status),
  );
  const carolApproveOwnExp = await req(carol.cookie, "POST", `/api/tasks/${carolTask.id}/scope/approve`, {
    expansionId: expCarolId,
  });
  check("Carol no aprueba su propia ampliación (403)", carolApproveOwnExp.res.status === 403, String(carolApproveOwnExp.res.status));
  const aliceApproveCarolExp = await req(alice.cookie, "POST", `/api/tasks/${carolTask.id}/scope/approve`, {
    expansionId: expCarolId,
  });
  check(
    "owner aprueba la ampliación de Carol (dba)",
    aliceApproveCarolExp.res.status === 200 &&
      (aliceApproveCarolExp.body.scope as { write: string[] }).write.includes("db/migrations/001.sql"),
    `${aliceApproveCarolExp.res.status} ${String(aliceApproveCarolExp.body.error ?? "")}`,
  );
  const carolWriteDb = await agentWrite(
    carol.cookie,
    carolTask.id,
    "db/migrations/001.sql",
    "CREATE TABLE t (id INT);\n",
  );
  check(
    "Carol escribe db/migrations/001.sql tras la ampliación",
    wroteOk(carolWriteDb, "db/migrations/001.sql") &&
      (await readText(path.join(carolTask.worktreePath!, "db/migrations/001.sql"))).includes("CREATE TABLE"),
    carolWriteDb.toolTexts.map((t) => t.content).join(" | ").slice(0, 180),
  );

  const expReject = await req(carol.cookie, "POST", `/api/tasks/${carolTask.id}/scope/expand`, {
    paths: ["web/shared.ts"],
    reason: "tocar frontend",
  });
  const expRejectId = (expReject.body.expansion as { id: string } | undefined)?.id ?? "";
  const bobRejectExp = await req(bob.cookie, "POST", `/api/tasks/${carolTask.id}/scope/reject`, {
    expansionId: expRejectId,
    reason: "no es tu dominio",
  });
  const scopeAfterReject = await getScope(carol.cookie, carolTask.id);
  check(
    "Bob (frontend) rechaza la ampliación web de Carol; no se activa",
    bobRejectExp.res.status === 200 &&
      (bobRejectExp.body.expansion as { status: string }).status === "rejected" &&
      scopeAfterReject.body.scope?.write.includes("web/shared.ts") === false,
    `${bobRejectExp.res.status} ${JSON.stringify(scopeAfterReject.body.scope?.write)}`,
  );

  // --- Merge con capacidades approve:merge / approve:security / schema -----
  const bobOpen = await req(bob.cookie, "POST", `/api/projects/${projectId}/merges`, {
    sessionId: bobTask.id,
  });
  const bobMr = bobOpen.body.merge as MergeView | undefined;
  const bobReq = bobMr?.requiredApprovals.find((r) => r.capability === "approve:security");
  check(
    "MR de Bob: diff incluye api/auth/login.ts y exige approve:security",
    bobOpen.res.status === 201 &&
      bobMr?.status === "open" &&
      bobMr.diffStat?.files.some((f) => f.path === "api/auth/login.ts") === true &&
      bobReq?.satisfiedBy.length === 0 &&
      bobReq.files.includes("api/auth/login.ts"),
    `${bobOpen.res.status} ${String(bobOpen.body.error ?? "")} ${JSON.stringify(bobMr?.requiredApprovals)}`,
  );
  const bobQueueNoCap = await req(bob.cookie, "POST", `/api/projects/${projectId}/merges/${bobMr!.id}/queue`);
  check("member sin approve:merge no encola (403)", bobQueueNoCap.res.status === 403, String(bobQueueNoCap.res.status));
  const carolApproveBobMr = await req(
    carol.cookie,
    "POST",
    `/api/projects/${projectId}/merges/${bobMr!.id}/approve`,
  );
  const carolMrView = carolApproveBobMr.body.merge as MergeView | undefined;
  check(
    "Carol (approve:security) satisface el requisito de api/auth/**",
    carolApproveBobMr.res.status === 200 &&
      carolMrView?.requiredApprovals
        .find((r) => r.capability === "approve:security")
        ?.satisfiedBy.includes(carol.id) === true,
    JSON.stringify(carolMrView?.requiredApprovals),
  );
  const bobCapPatch = await req(alice.cookie, "PATCH", `/api/projects/${projectId}/members/${bob.id}`, {
    capabilities: ["approve:merge"],
  });
  check(
    "admin concede approve:merge a Bob",
    bobCapPatch.res.status === 200 &&
      (bobCapPatch.body.member as { capabilities: string[] } | null)?.capabilities?.includes(
        "approve:merge",
      ) === true,
    `${bobCapPatch.res.status} ${String(bobCapPatch.body.error ?? "")}`,
  );
  const bobQueue = await req(bob.cookie, "POST", `/api/projects/${projectId}/merges/${bobMr!.id}/queue`);
  check(
    "Bob con approve:merge encola su MR (200 queued)",
    bobQueue.res.status === 200 && (bobQueue.body.merge as MergeView).status === "queued",
    `${bobQueue.res.status} ${String(bobQueue.body.error ?? "")}`,
  );
  const bobMerged = await waitMerge(bob.cookie, projectId, bobMr!.id, ["merged", "rejected", "conflict"]);
  check(
    "MR de Bob termina merged con api/auth/login.ts y web/app.txt en main",
    bobMerged?.status === "merged" &&
      (await readText(path.join(repo, "api/auth/login.ts"))).includes("login") &&
      (await readText(path.join(repo, "web/app.txt"))) === "hola web\n",
    `${bobMerged?.status} ${bobMerged?.lastError ?? ""}`,
  );

  const carolOpen = await req(carol.cookie, "POST", `/api/projects/${projectId}/merges`, {
    sessionId: carolTask.id,
  });
  const carolMr = carolOpen.body.merge as MergeView | undefined;
  const schemaReq = carolMr?.requiredApprovals.find((r) => r.capability === "approve:schema");
  check(
    "MR de Carol exige approve:schema por db/**",
    carolOpen.res.status === 201 &&
      schemaReq?.files.includes("db/migrations/001.sql") === true &&
      schemaReq.satisfiedBy.length === 0,
    `${carolOpen.res.status} ${String(carolOpen.body.error ?? "")} ${JSON.stringify(carolMr?.requiredApprovals)}`,
  );
  const bobApproveCarolMr = await req(
    bob.cookie,
    "POST",
    `/api/projects/${projectId}/merges/${carolMr!.id}/approve`,
  );
  const bobApproveView = bobApproveCarolMr.body.merge as MergeView | undefined;
  const reqAfterBob = bobApproveView?.requiredApprovals.find((r) => r.capability === "approve:schema");
  check(
    "aprobación de Bob (sin approve:schema) no satisface el requisito",
    bobApproveCarolMr.res.status === 200 && reqAfterBob?.satisfiedBy.length === 0,
    JSON.stringify(reqAfterBob),
  );
  const queueMissingSchema = await req(
    alice.cookie,
    "POST",
    `/api/projects/${projectId}/merges/${carolMr!.id}/queue`,
  );
  check(
    "encolar sin approve:schema falla (400, faltan aprobaciones sensibles)",
    queueMissingSchema.res.status === 400 &&
      String(queueMissingSchema.body.error ?? "").includes("approve:schema"),
    `${queueMissingSchema.res.status} ${String(queueMissingSchema.body.error ?? "")}`,
  );
  const aliceApproveCarolMr = await req(
    alice.cookie,
    "POST",
    `/api/projects/${projectId}/merges/${carolMr!.id}/approve`,
  );
  const viewAfterAlice = aliceApproveCarolMr.body.merge as MergeView | undefined;
  check(
    "owner satisface approve:schema",
    aliceApproveCarolMr.res.status === 200 &&
      viewAfterAlice?.requiredApprovals
        .find((r) => r.capability === "approve:schema")
        ?.satisfiedBy.includes(alice.id) === true,
    JSON.stringify(viewAfterAlice?.requiredApprovals),
  );
  const bobQueueCarol = await req(
    bob.cookie,
    "POST",
    `/api/projects/${projectId}/merges/${carolMr!.id}/queue`,
  );
  check(
    "Bob (approve:merge) encola el MR de Carol ya con aprobaciones completas",
    bobQueueCarol.res.status === 200 && (bobQueueCarol.body.merge as MergeView).status === "queued",
    `${bobQueueCarol.res.status} ${String(bobQueueCarol.body.error ?? "")}`,
  );
  const carolMerged = await waitMerge(bob.cookie, projectId, carolMr!.id, ["merged", "rejected", "conflict"]);
  check(
    "MR de Carol termina merged y main tiene db/migrations/001.sql",
    carolMerged?.status === "merged" &&
      (await readText(path.join(repo, "db/migrations/001.sql"))).includes("CREATE TABLE"),
    `${carolMerged?.status} ${carolMerged?.lastError ?? ""}`,
  );

  // --- Auditoría -----------------------------------------------------------
  const auditRes = await req(alice.cookie, "GET", `/api/projects/${projectId}/audit?limit=1000`);
  const entries = (auditRes.body.entries ?? []) as { action: string; detail: string }[];
  const actions = new Set(entries.map((e) => e.action));
  check(
    "auditoría registra tareas, ampliaciones, denegaciones y merges",
    [
      "task.create",
      "orchestrator.plan",
      "scope.expand.request",
      "scope.expand.approve",
      "scope.expand.reject",
      "policy.deny",
      "merge.open",
      "merge.approve",
      "merge.queued",
      "merge.merged",
    ].every((a) => actions.has(a)),
    [...actions].sort().join(", "),
  );
  check(
    "policy.deny audita manifest_admin_only",
    entries.some(
      (e) => e.action === "policy.deny" && e.detail.includes("manifest_admin_only"),
    ),
  );
  const bobAudit = await req(bob.cookie, "GET", `/api/projects/${projectId}/audit`);
  check("member no ve la auditoría del proyecto (403)", bobAudit.res.status === 403, String(bobAudit.res.status));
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
