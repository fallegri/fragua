import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";

const PORT = 7323;
const LLM_PORT = 8894;

// Los checks salen del manifiesto del repo de prueba (no de una variable global).
delete process.env.FRAGUA_MERGE_CHECKS;
delete process.env.CODEAI_MERGE_CHECKS;

const home = await mkdtemp(path.join(tmpdir(), "fragua-merge-home-"));
const workspace = await mkdtemp(path.join(tmpdir(), "fragua-merge-ws-"));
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

/** Lee un archivo normalizando CRLF→LF (git en Windows puede convertir EOL). */
async function readText(file: string): Promise<string> {
  try {
    return (await readFile(file, "utf8")).replace(/\r\n/g, "\n");
  } catch {
    return "";
  }
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  }).trim();
}

function gitTry(cwd: string, args: string[]): { ok: boolean; out: string } {
  try {
    return { ok: true, out: git(cwd, args) };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    return { ok: false, out: String(e.stderr ?? e.stdout ?? "") };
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

interface AgentSseEvent {
  type?: string;
  runId?: string;
  approvalId?: string;
  content?: string;
  isError?: boolean;
  message?: string;
}

/**
 * Envía un chat y consume el SSE. En tareas de proyecto de un member el
 * `autoApprove` no se hereda: las tools mutantes piden aprobación y aquí se
 * aprueban automáticamente (simula el botón «Aprobar» del navegador).
 */
async function chat(cookie: string, sessionId: string, text: string) {
  const res = await fetch(`${base}/api/sessions/${sessionId}/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ text }),
  });
  const events: AgentSseEvent[] = [];
  const rawParts: string[] = [];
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
      const chunk = decoder.decode(value, { stream: true });
      rawParts.push(chunk);
      buffer += chunk;
      let idx: number;
      while ((idx = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        await handleFrame(frame);
      }
    }
    if (buffer.trim()) await handleFrame(buffer);
  } else {
    rawParts.push(await res.text().catch(() => ""));
  }

  const raw = rawParts.join("");
  return {
    res,
    events,
    raw,
    approvals,
    toolTexts: events
      .filter((e) => e.type === "tool_end")
      .map((e) => ({ content: String(e.content ?? ""), isError: e.isError === true })),
  };
}

interface Task {
  id: string;
  projectId: string | null;
  worktreePath: string | null;
  branch: string | null;
  baseBranch: string | null;
  status: string;
  ownerId: string | null;
}

type MergeStatus = "open" | "queued" | "checking" | "merged" | "conflict" | "rejected";

interface MergeView {
  id: string;
  projectId: string;
  sessionId: string;
  authorId: string;
  sourceBranch: string;
  targetBranch: string;
  status: MergeStatus;
  diffStat: {
    files: { path: string; additions: number; deletions: number }[];
    fileCount: number;
    additions: number;
    deletions: number;
  } | null;
  conflictFiles: string[];
  checkOutput: string | null;
  lastError: string | null;
  queuedAt: string | null;
  created: string;
  updated: string;
  mergedAt: string | null;
  approvals: {
    mergeId: string;
    userId: string;
    decision: "approve" | "reject";
    userName: string | null;
  }[];
  title: string | null;
  authorName: string | null;
}

async function createTask(cookie: string, projectId: string, title: string): Promise<Task> {
  const res = await fetch(`${base}/api/projects/${projectId}/tasks`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ title }),
  });
  const body = (await res.json()) as { task?: Task; error?: string };
  if (res.status !== 201 || !body.task) {
    throw new Error(`crear tarea ${res.status}: ${body.error ?? "sin tarea"}`);
  }
  return body.task;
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

async function getMerges(cookie: string, projectId: string) {
  const res = await fetch(`${base}/api/projects/${projectId}/merges`, {
    headers: { cookie },
  });
  const body = (await res.json().catch(() => ({}))) as {
    merges?: MergeView[];
    error?: string;
  };
  return { res, merges: body.merges ?? [], error: body.error };
}

async function getMerge(cookie: string, projectId: string, mergeId: string) {
  const res = await fetch(`${base}/api/projects/${projectId}/merges/${mergeId}`, {
    headers: { cookie },
  });
  const body = (await res.json().catch(() => ({}))) as {
    merge?: MergeView;
    error?: string;
  };
  return { res, merge: body.merge, error: body.error };
}

async function openMerge(cookie: string, projectId: string, sessionId: string) {
  const res = await fetch(`${base}/api/projects/${projectId}/merges`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ sessionId }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    merge?: MergeView;
    error?: string;
  };
  return { res, merge: body.merge, error: body.error };
}

async function mergeAction(
  cookie: string,
  projectId: string,
  mergeId: string,
  action: "approve" | "reject" | "queue" | "cancel",
) {
  const res = await fetch(`${base}/api/projects/${projectId}/merges/${mergeId}/${action}`, {
    method: "POST",
    headers: { cookie },
  });
  const body = (await res.json().catch(() => ({}))) as {
    merge?: MergeView;
    error?: string;
  };
  return { res, merge: body.merge, error: body.error };
}

async function getDiff(cookie: string, projectId: string, mergeId: string) {
  const res = await fetch(`${base}/api/projects/${projectId}/merges/${mergeId}/diff`, {
    headers: { cookie },
  });
  const body = (await res.json().catch(() => ({}))) as {
    merge?: MergeView;
    diff?: string;
    truncated?: boolean;
    files?: { path: string; additions: number; deletions: number }[];
    diffStat?: MergeView["diffStat"];
    error?: string;
  };
  return { res, ...body };
}

async function waitMerge(
  cookie: string,
  projectId: string,
  mergeId: string,
  statuses: MergeStatus[],
  timeoutMs = 25_000,
): Promise<MergeView | undefined> {
  const deadline = Date.now() + timeoutMs;
  let last: MergeView | undefined;
  while (Date.now() < deadline) {
    const { merge } = await getMerge(cookie, projectId, mergeId);
    if (merge) {
      last = merge;
      if (statuses.includes(merge.status)) return merge;
    }
    await sleep(40);
  }
  return last;
}

async function listClaims(cookie: string, projectId: string) {
  const res = await fetch(`${base}/api/projects/${projectId}/claims`, { headers: { cookie } });
  const body = (await res.json()) as { claims?: { pathKey: string; sessionId: string }[] };
  return body.claims ?? [];
}

async function listAudit(cookie: string, projectId: string) {
  const res = await fetch(`${base}/api/projects/${projectId}/audit?limit=500`, {
    headers: { cookie },
  });
  const body = (await res.json().catch(() => ({}))) as {
    entries?: { action: string; detail: string; sessionId: string | null }[];
  };
  return { res, entries: body.entries ?? [] };
}

const manifest = JSON.stringify(
  { checks: [{ name: "gate", cmd: "node scripts/check.cjs" }] },
  null,
  2,
);

const checkScript = `const fs = require("fs");
const gate = fs.existsSync("gate.txt") ? fs.readFileSync("gate.txt", "utf8").trim() : "";
if (gate.startsWith("SLOW")) {
  setTimeout(() => { console.log("CHECK_SLOW_OK " + gate); }, 300);
} else if (gate.startsWith("OK")) {
  console.log("CHECK_OK " + gate);
} else {
  console.error("CHECK_FAIL " + gate);
  process.exit(1);
}
`;

try {
  // --- Cuentas y proyecto --------------------------------------------------
  const alice = await register("alice@example.com", "Alice");
  check("registro de Alice (owner)", alice.res.status === 201 && Boolean(alice.id), String(alice.res.status));
  const bob = await register(
    "bob@example.com",
    "Bob",
    await invite(alice.cookie, "bob@example.com"),
  );
  check("registro de Bob (member)", bob.res.status === 201, String(bob.res.status));
  const carol = await register(
    "carol@example.com",
    "Carol",
    await invite(alice.cookie, "carol@example.com"),
  );
  check("registro de Carol (member)", carol.res.status === 201, String(carol.res.status));
  const dave = await register(
    "dave@example.com",
    "Dave",
    await invite(alice.cookie, "dave@example.com"),
  );
  check("registro de Dave (member, fuera del proyecto)", dave.res.status === 201, String(dave.res.status));

  const projRes = await fetch(`${base}/api/projects`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: alice.cookie },
    body: JSON.stringify({ name: "Merge Demo" }),
  });
  const projBody = (await projRes.json()) as {
    project?: { id: string; workspacePath: string; defaultBranch: string };
  };
  const project = projBody.project!;
  check("proyecto creado con repo propio", projRes.status === 201 && Boolean(project?.id));
  const repo = project.workspacePath;

  for (const email of ["bob@example.com", "carol@example.com"]) {
    const add = await fetch(`${base}/api/projects/${project.id}/members`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: alice.cookie },
      body: JSON.stringify({ email, role: "member" }),
    });
    check(`Alice añade ${email} como member`, add.status === 200, String(add.status));
    await add.text();
  }

  // --- Fase 1: tarea semilla con manifiesto, revisión, aprobaciones y merge -
  const taskSeed = await createTask(alice.cookie, project.id, "Semilla manifiesto");
  check(
    "tarea semilla con worktree y rama",
    Boolean(taskSeed.worktreePath && taskSeed.branch?.startsWith("fragua/alice/")),
    String(taskSeed.branch),
  );
  const wManifest = await agentWrite(alice.cookie, taskSeed.id, "fragua.project.json", manifest);
  const wScript = await agentWrite(alice.cookie, taskSeed.id, "scripts/check.cjs", checkScript);
  const wGate = await agentWrite(alice.cookie, taskSeed.id, "gate.txt", "OK base\n");
  check(
    "agente (owner) escribe manifiesto, script de check y gate en su worktree",
    wroteOk(wManifest, "fragua.project.json") &&
      wroteOk(wScript, "scripts/check.cjs") &&
      wroteOk(wGate, "gate.txt") &&
      (await readText(path.join(taskSeed.worktreePath!, "gate.txt"))) === "OK base\n",
    [wManifest, wScript, wGate]
      .flatMap((r) => r.toolTexts.map((t) => t.content))
      .join(" | ")
      .slice(0, 240),
  );

  const openSeed = await openMerge(alice.cookie, project.id, taskSeed.id);
  const mrSeed = openSeed.merge!;
  check(
    "abrir MR (201, open, diff stat de 3 archivos)",
    openSeed.res.status === 201 &&
      mrSeed?.status === "open" &&
      mrSeed.diffStat?.fileCount === 3 &&
      mrSeed.sourceBranch === taskSeed.branch &&
      mrSeed.targetBranch === "main",
    `${openSeed.res.status} ${JSON.stringify(mrSeed?.diffStat ?? openSeed.error)}`,
  );
  check(
    "abrir MR deja la tarea en review",
    (state.sessions.get(taskSeed.id)?.status ?? "") === "review",
    state.sessions.get(taskSeed.id)?.status,
  );

  const openAgain = await openMerge(alice.cookie, project.id, taskSeed.id);
  check("no se duplica un MR activo para la misma tarea (409)", openAgain.res.status === 409, String(openAgain.res.status));

  const diffSeed = await getDiff(bob.cookie, project.id, mrSeed.id);
  check(
    "miembro lee el diff del MR (diff, archivos y stat)",
    diffSeed.res.status === 200 &&
      typeof diffSeed.diff === "string" &&
      diffSeed.diff.includes("CHECK_OK") &&
      diffSeed.diff.includes("fragua.project.json") &&
      diffSeed.truncated === false &&
      diffSeed.files?.length === 3,
    `${diffSeed.res.status} ${String(diffSeed.error ?? "").slice(0, 120)}`,
  );
  const diffCarol = await getDiff(carol.cookie, project.id, mrSeed.id);
  check("otra miembro revisora también lee el diff (200)", diffCarol.res.status === 200, String(diffCarol.res.status));

  const daveList = await getMerges(dave.cookie, project.id);
  check("no miembro no lista merges (403)", daveList.res.status === 403, String(daveList.res.status));
  const daveDiff = await getDiff(dave.cookie, project.id, mrSeed.id);
  check("no miembro no lee el diff (403)", daveDiff.res.status === 403, String(daveDiff.res.status));
  const daveOpen = await openMerge(dave.cookie, project.id, taskSeed.id);
  check("no miembro no abre MR (403)", daveOpen.res.status === 403, String(daveOpen.res.status));

  const bobList = await getMerges(bob.cookie, project.id);
  check(
    "miembro lista merges con autor, título y aprobaciones",
    bobList.res.status === 200 &&
      bobList.merges.length === 1 &&
      bobList.merges[0]?.id === mrSeed.id &&
      bobList.merges[0]?.authorName === "Alice" &&
      bobList.merges[0]?.title === "Semilla manifiesto" &&
      bobList.merges[0]?.approvals.length === 0,
  );
  const bobOpenAliceTask = await openMerge(bob.cookie, project.id, taskSeed.id);
  check("member no abre revisión de una tarea ajena (403)", bobOpenAliceTask.res.status === 403, String(bobOpenAliceTask.res.status));

  // Four eyes y autorización de encolado.
  const aliceApproveOwn = await mergeAction(alice.cookie, project.id, mrSeed.id, "approve");
  check("el autor no aprueba su propio MR (403)", aliceApproveOwn.res.status === 403, String(aliceApproveOwn.res.status));
  const aliceRejectOwn = await mergeAction(alice.cookie, project.id, mrSeed.id, "reject");
  check("el autor no rechaza su propio MR (403)", aliceRejectOwn.res.status === 403, String(aliceRejectOwn.res.status));
  const bobQueue = await mergeAction(bob.cookie, project.id, mrSeed.id, "queue");
  check("member no encola merges (403)", bobQueue.res.status === 403, String(bobQueue.res.status));
  const carolQueue = await mergeAction(carol.cookie, project.id, mrSeed.id, "queue");
  check("member no encola merges aunque apruebe (403)", carolQueue.res.status === 403, String(carolQueue.res.status));
  const queueNoApproval = await mergeAction(alice.cookie, project.id, mrSeed.id, "queue");
  check(
    "encolar sin aprobación de otro falla (400, four eyes)",
    queueNoApproval.res.status === 400 && (queueNoApproval.error ?? "").includes("aprobación"),
    `${queueNoApproval.res.status} ${queueNoApproval.error ?? ""}`,
  );
  const bobCancelAlice = await mergeAction(bob.cookie, project.id, mrSeed.id, "cancel");
  check("member no cancela el MR ajeno (403)", bobCancelAlice.res.status === 403, String(bobCancelAlice.res.status));

  // Aprobar, rechazar y cambiar de opinión.
  const bobApprove = await mergeAction(bob.cookie, project.id, mrSeed.id, "approve");
  check(
    "Bob aprueba el MR de Alice (200)",
    bobApprove.res.status === 200 &&
      bobApprove.merge?.approvals.some((a) => a.userId === bob.id && a.decision === "approve") === true,
    `${bobApprove.res.status} ${bobApprove.error ?? ""}`,
  );
  const carolReject = await mergeAction(carol.cookie, project.id, mrSeed.id, "reject");
  check(
    "Carol rechaza el MR (200, rejected)",
    carolReject.res.status === 200 &&
      carolReject.merge?.status === "rejected" &&
      (carolReject.merge?.lastError ?? "").includes("Carol"),
    `${carolReject.res.status} ${carolReject.merge?.status} ${carolReject.merge?.lastError ?? ""}`,
  );
  const queueWithReject = await mergeAction(alice.cookie, project.id, mrSeed.id, "queue");
  check(
    "encolar con un rechazo activo falla (409)",
    queueWithReject.res.status === 409 && (queueWithReject.error ?? "").includes("rechazo"),
    `${queueWithReject.res.status} ${queueWithReject.error ?? ""}`,
  );
  const carolApprove = await mergeAction(carol.cookie, project.id, mrSeed.id, "approve");
  check(
    "Carol cambia a aprobar y el MR vuelve a open",
    carolApprove.res.status === 200 &&
      carolApprove.merge?.status === "open" &&
      carolApprove.merge?.lastError === null &&
      carolApprove.merge?.approvals.filter((a) => a.decision === "approve").length === 2,
    `${carolApprove.res.status} ${carolApprove.merge?.status} ${carolApprove.merge?.lastError ?? ""}`,
  );

  // Encolar y mergear de verdad a main.
  const headBeforeSeed = git(repo, ["rev-parse", "HEAD"]);
  const queueSeed = await mergeAction(alice.cookie, project.id, mrSeed.id, "queue");
  check(
    "owner encola el MR aprobado (200, queued)",
    queueSeed.res.status === 200 && queueSeed.merge?.status === "queued",
    `${queueSeed.res.status} ${queueSeed.merge?.status} ${queueSeed.error ?? ""}`,
  );
  const mergedSeed = await waitMerge(alice.cookie, project.id, mrSeed.id, ["merged", "rejected", "conflict"]);
  check(
    "el MR semilla termina merged con checks OK",
    mergedSeed?.status === "merged" &&
      Boolean(mergedSeed.mergedAt) &&
      mergedSeed.lastError === null &&
      mergedSeed.checkOutput?.includes("CHECK_OK OK base") === true,
    `${mergedSeed?.status} ${mergedSeed?.lastError ?? ""} ${mergedSeed?.checkOutput ?? ""}`.slice(0, 220),
  );

  const seedCommit = git(repo, ["log", "-1", "--format=%s"]);
  const seedParents = git(repo, ["rev-list", "--parents", "-n", "1", "HEAD"]).split(/\s+/);
  check(
    "merge --no-ff a main con id del MR en el commit",
    seedCommit.includes(`merge: ${mrSeed.id}`) &&
      seedCommit.includes(taskSeed.branch!) &&
      seedParents.length === 3 &&
      git(repo, ["rev-parse", "HEAD"]) !== headBeforeSeed,
    `${seedCommit} | parents=${seedParents.length}`,
  );
  check(
    "main contiene los archivos integrados de la tarea",
    (await readText(path.join(repo, "gate.txt"))) === "OK base\n" &&
      existsSync(path.join(repo, "scripts", "check.cjs")) &&
      existsSync(path.join(repo, "fragua.project.json")),
  );
  check(
    "worktree/rama de la tarea se limpian tras el merge",
    !existsSync(taskSeed.worktreePath!) &&
      !gitTry(repo, ["show-ref", "--verify", `refs/heads/${taskSeed.branch}`]).ok &&
      git(repo, ["worktree", "list", "--porcelain"]).split(/\r?\n/).filter((l) => l.startsWith("worktree ")).length === 1,
  );
  check(
    "sesión de la tarea queda merged y sin claims",
    state.sessions.get(taskSeed.id)?.status === "merged" &&
      (await listClaims(alice.cookie, project.id)).length === 0,
    state.sessions.get(taskSeed.id)?.status,
  );
  check(
    "worktree temporal de merge eliminado",
    !existsSync(path.join(repo, ".fragua", "merges", project.id, mrSeed.id)),
  );

  // --- Fase 2: checks fallidos y reintento tras corregir --------------------
  const taskBad = await createTask(bob.cookie, project.id, "Check falla");
  const wBad = await agentWrite(bob.cookie, taskBad.id, "gate.txt", "NO pasa\n");
  const wBadFile = await agentWrite(bob.cookie, taskBad.id, "bad.txt", "temporal\n");
  check(
    "member escribe en su tarea (con aprobación explícita del run)",
    wroteOk(wBad, "gate.txt") && wroteOk(wBadFile, "bad.txt") && wBad.approvals > 0,
    `approvals=${wBad.approvals} ${wBad.toolTexts.map((t) => t.content).join(" | ").slice(0, 200)}`,
  );
  const openBad = await openMerge(bob.cookie, project.id, taskBad.id);
  const mrBad = openBad.merge!;
  check("Bob abre su MR (201)", openBad.res.status === 201 && mrBad?.status === "open", `${openBad.res.status} ${openBad.error ?? ""}`);
  const bobApproveOwn = await mergeAction(bob.cookie, project.id, mrBad.id, "approve");
  check("Bob no aprueba su propio MR (403)", bobApproveOwn.res.status === 403, String(bobApproveOwn.res.status));
  const carolApproveBad = await mergeAction(carol.cookie, project.id, mrBad.id, "approve");
  check("Carol aprueba el MR de Bob", carolApproveBad.res.status === 200, String(carolApproveBad.res.status));

  const headBeforeBad = git(repo, ["rev-parse", "HEAD"]);
  const queueBad = await mergeAction(alice.cookie, project.id, mrBad.id, "queue");
  check("owner encola el MR de Bob", queueBad.res.status === 200 && queueBad.merge?.status === "queued", `${queueBad.res.status} ${queueBad.error ?? ""}`);
  const failedBad = await waitMerge(alice.cookie, project.id, mrBad.id, ["merged", "rejected", "conflict"]);
  check(
    "check fallido rechaza el MR con salida del check",
    failedBad?.status === "rejected" &&
      (failedBad.lastError ?? "").includes("checks fallidos: gate") &&
      failedBad.checkOutput?.includes("CHECK_FAIL NO pasa") === true &&
      failedBad.mergedAt === null,
    `${failedBad?.status} ${failedBad?.lastError ?? ""} ${failedBad?.checkOutput ?? ""}`.slice(0, 220),
  );
  check(
    "un check fallido no toca main ni borra el worktree de la tarea",
    git(repo, ["rev-parse", "HEAD"]) === headBeforeBad &&
      (await readText(path.join(repo, "gate.txt"))) === "OK base\n" &&
      !existsSync(path.join(repo, "bad.txt")) &&
      existsSync(taskBad.worktreePath!),
  );
  check(
    "worktree temporal del merge fallido eliminado",
    !existsSync(path.join(repo, ".fragua", "merges", project.id, mrBad.id)),
  );

  // El autor corrige en su worktree y se re-encola el mismo MR.
  const wFix = await agentWrite(bob.cookie, taskBad.id, "gate.txt", "OK fix\n");
  check("Bob corrige gate.txt en su worktree", wroteOk(wFix, "gate.txt"), wFix.toolTexts.map((t) => t.content).join(" | ").slice(0, 160));
  const requeueBad = await mergeAction(alice.cookie, project.id, mrBad.id, "queue");
  check(
    "re-encolar un MR rechazado por checks conserva la aprobación (200)",
    requeueBad.res.status === 200 && requeueBad.merge?.status === "queued",
    `${requeueBad.res.status} ${requeueBad.error ?? ""}`,
  );
  const mergedBad = await waitMerge(alice.cookie, project.id, mrBad.id, ["merged", "rejected", "conflict"]);
  check(
    "tras corregir, el MR se mergea con check OK",
    mergedBad?.status === "merged" &&
      mergedBad.checkOutput?.includes("CHECK_OK OK fix") === true &&
      (await readText(path.join(repo, "gate.txt"))) === "OK fix\n" &&
      (await readText(path.join(repo, "bad.txt"))) === "temporal\n",
    `${mergedBad?.status} ${mergedBad?.lastError ?? ""}`,
  );
  check(
    "commit de merge del MR de Bob con id e integración --no-ff",
    git(repo, ["log", "-1", "--format=%s"]).includes(`merge: ${mrBad.id}`) &&
      git(repo, ["rev-list", "--parents", "-n", "1", "HEAD"]).split(/\s+/).length === 3,
  );

  // --- Fase 3: rechazo explícito, cambio a aprobación y encolado posterior --
  const taskRej = await createTask(bob.cookie, project.id, "Rechazo");
  const wRej = await agentWrite(bob.cookie, taskRej.id, "e.txt", "e\n");
  check("Bob prepara e.txt", wroteOk(wRej, "e.txt"));
  const openRej = await openMerge(bob.cookie, project.id, taskRej.id);
  const mrRej = openRej.merge!;
  check("MR de e.txt abierto", openRej.res.status === 201 && mrRej?.status === "open");
  const aliceReject = await mergeAction(alice.cookie, project.id, mrRej.id, "reject");
  check(
    "Alice rechaza el MR de Bob (200, rejected)",
    aliceReject.res.status === 200 &&
      aliceReject.merge?.status === "rejected" &&
      (aliceReject.merge?.lastError ?? "").includes("rechazado por Alice"),
    `${aliceReject.res.status} ${aliceReject.merge?.status} ${aliceReject.merge?.lastError ?? ""}`,
  );
  const queueRejBlocked = await mergeAction(alice.cookie, project.id, mrRej.id, "queue");
  check("no se encola un MR rechazado sin retirar el rechazo (409)", queueRejBlocked.res.status === 409, String(queueRejBlocked.res.status));
  const aliceApproveRej = await mergeAction(alice.cookie, project.id, mrRej.id, "approve");
  check(
    "la revisora cambia a aprobar: el MR vuelve a open",
    aliceApproveRej.res.status === 200 &&
      aliceApproveRej.merge?.status === "open" &&
      aliceApproveRej.merge?.lastError === null,
    `${aliceApproveRej.res.status} ${aliceApproveRej.merge?.status} ${aliceApproveRej.error ?? ""}`,
  );
  const bobQueueOwn = await mergeAction(bob.cookie, project.id, mrRej.id, "queue");
  check("member (autor) sigue sin poder encolar (403)", bobQueueOwn.res.status === 403, String(bobQueueOwn.res.status));
  const carolQueue2 = await mergeAction(carol.cookie, project.id, mrRej.id, "queue");
  check("otra member tampoco encola (403)", carolQueue2.res.status === 403, String(carolQueue2.res.status));
  const queueRej = await mergeAction(alice.cookie, project.id, mrRej.id, "queue");
  check("owner encola el MR reaprobado", queueRej.res.status === 200 && queueRej.merge?.status === "queued", `${queueRej.res.status} ${queueRej.error ?? ""}`);
  const mergedRej = await waitMerge(alice.cookie, project.id, mrRej.id, ["merged", "rejected", "conflict"]);
  check(
    "e.txt integrado en main tras la aprobación",
    mergedRej?.status === "merged" &&
      (await readText(path.join(repo, "e.txt"))) === "e\n",
    `${mergedRej?.status} ${mergedRej?.lastError ?? ""}`,
  );

  // --- Fase 4: cancelar (autor) y limpieza de la tarea ---------------------
  const taskCancel = await createTask(bob.cookie, project.id, "Cancelar");
  const wCancel = await agentWrite(bob.cookie, taskCancel.id, "f.txt", "f\n");
  check("Bob prepara f.txt", wroteOk(wCancel, "f.txt"));
  const openCancel = await openMerge(bob.cookie, project.id, taskCancel.id);
  const mrCancel = openCancel.merge!;
  check("MR de f.txt abierto", openCancel.res.status === 201 && mrCancel?.status === "open");
  const carolCancel = await mergeAction(carol.cookie, project.id, mrCancel.id, "cancel");
  check("otra member no cancela el MR ajeno (403)", carolCancel.res.status === 403, String(carolCancel.res.status));
  const bobCancel = await mergeAction(bob.cookie, project.id, mrCancel.id, "cancel");
  check(
    "el autor cancela su MR (200, rejected, tarea de vuelta a open)",
    bobCancel.res.status === 200 &&
      bobCancel.merge?.status === "rejected" &&
      (bobCancel.merge?.lastError ?? "").includes("cancelado") &&
      state.sessions.get(taskCancel.id)?.status === "open",
    `${bobCancel.res.status} ${bobCancel.merge?.status} ${state.sessions.get(taskCancel.id)?.status}`,
  );
  const delCancel = await fetch(`${base}/api/sessions/${taskCancel.id}`, {
    method: "DELETE",
    headers: { cookie: bob.cookie },
  });
  check("borrar tarea cancelada limpia worktree/claims", delCancel.status === 200, String(delCancel.status));
  await delCancel.text();

  // --- Fase 5: cola serializada (un checking a la vez) + conflicto ---------
  // C y D nacen de la misma base (main actual) antes de integrar ninguna.
  const taskC = await createTask(alice.cookie, project.id, "Conflicto C");
  const taskD = await createTask(bob.cookie, project.id, "Conflicto D");
  check("tareas C y D con ramas desde main", Boolean(taskC.branch && taskD.branch && taskC.worktreePath && taskD.worktreePath));

  // Cambios directos en los worktrees (sin claims) para forzar el conflicto.
  await writeFile(path.join(taskC.worktreePath!, "conflict.txt"), "de Alice\n", "utf8");
  await writeFile(path.join(taskC.worktreePath!, "gate.txt"), "SLOW C\n", "utf8");
  await writeFile(path.join(taskD.worktreePath!, "conflict.txt"), "de Bob\n", "utf8");

  const openC = await openMerge(alice.cookie, project.id, taskC.id);
  const mrC = openC.merge!;
  const openD = await openMerge(bob.cookie, project.id, taskD.id);
  const mrD = openD.merge!;
  check(
    "MRs C y D abiertos con snapshot de sus cambios sin commitear",
    openC.res.status === 201 &&
      openD.res.status === 201 &&
      mrC.diffStat?.files.some((f) => f.path === "conflict.txt") === true &&
      mrC.diffStat?.files.some((f) => f.path === "gate.txt") === true &&
      mrD.diffStat?.files.length === 1 &&
      mrD.diffStat?.files[0]?.path === "conflict.txt",
    `C=${openC.res.status} D=${openD.res.status} ${openD.error ?? ""} C.files=${JSON.stringify(mrC.diffStat?.files)} D.files=${JSON.stringify(mrD.diffStat?.files)}`,
  );
  const carolApproveC = await mergeAction(carol.cookie, project.id, mrC.id, "approve");
  const carolApproveD = await mergeAction(carol.cookie, project.id, mrD.id, "approve");
  check(
    "Carol aprueba C y D",
    carolApproveC.res.status === 200 && carolApproveD.res.status === 200,
    `${carolApproveC.res.status}/${carolApproveD.res.status}`,
  );

  const headBeforeC = git(repo, ["rev-parse", "HEAD"]);
  const queueC = await mergeAction(alice.cookie, project.id, mrC.id, "queue");
  const queueD = await mergeAction(alice.cookie, project.id, mrD.id, "queue");
  check(
    "C y D quedan encolados (orden FIFO)",
    queueC.res.status === 200 &&
      queueD.res.status === 200 &&
      queueC.merge?.status === "queued" &&
      queueD.merge?.status === "queued",
    `${queueC.res.status}/${queueD.res.status} ${queueC.error ?? ""} ${queueD.error ?? ""}`,
  );

  let maxChecking = 0;
  let sawChecking = false;
  let finalC: MergeView | undefined;
  let finalD: MergeView | undefined;
  const lockDeadline = Date.now() + 25_000;
  while (Date.now() < lockDeadline) {
    const { merges } = await getMerges(alice.cookie, project.id);
    const c = merges.find((m) => m.id === mrC.id);
    const d = merges.find((m) => m.id === mrD.id);
    const checking = merges.filter((m) => m.status === "checking");
    if (checking.length > 0) sawChecking = true;
    maxChecking = Math.max(maxChecking, checking.length);
    finalC = c;
    finalD = d;
    const cDone = c?.status === "merged";
    const dDone = d && ["merged", "conflict", "rejected"].includes(d.status);
    if (cDone && dDone) break;
    await sleep(20);
  }
  check(
    "el lock del proyecto deja un solo MR en checking a la vez (cola serializada)",
    sawChecking && maxChecking === 1,
    `sawChecking=${sawChecking} maxChecking=${maxChecking}`,
  );
  check(
    "C (primero en la cola) se mergea con check lento OK",
    finalC?.status === "merged" &&
      finalC.checkOutput?.includes("CHECK_SLOW_OK SLOW C") === true &&
      git(repo, ["log", "-1", "--format=%s"]).includes(`merge: ${mrC.id}`),
    `${finalC?.status} ${finalC?.lastError ?? ""}`,
  );
  check(
    "D entra después y detecta conflicto en conflict.txt con la lista de archivos",
    finalD?.status === "conflict" &&
      finalD.conflictFiles.includes("conflict.txt") &&
      finalD.lastError !== null &&
      finalD.lastError.includes("conflicto") &&
      finalD.checkOutput === null &&
      finalD.mergedAt === null,
    `${finalD?.status} files=${JSON.stringify(finalD?.conflictFiles)} ${finalD?.lastError ?? ""}`.slice(0, 260),
  );
  const commitsAfterC = Number(
    git(repo, ["rev-list", "--first-parent", "--count", `${headBeforeC}..HEAD`]),
  );
  check(
    "el conflicto de D no bloquea la cola ni deja main a medias",
    commitsAfterC === 1 &&
      git(repo, ["rev-parse", "HEAD"]) !== headBeforeC &&
      (await readText(path.join(repo, "conflict.txt"))) === "de Alice\n" &&
      (await readText(path.join(repo, "gate.txt"))) === "SLOW C\n",
    `commits=${commitsAfterC}`,
  );
  check(
    "el repositorio principal queda limpio y el temporal de D eliminado",
    git(repo, ["status", "--porcelain"]) === "" &&
      !existsSync(path.join(repo, ".fragua", "merges", project.id, mrD.id)) &&
      !gitTry(repo, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).ok,
  );
  check(
    "el conflicto se devuelve al worktree de la tarea D con MERGE_HEAD y marcadores",
    gitTry(taskD.worktreePath!, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).ok &&
      (await readText(path.join(taskD.worktreePath!, "conflict.txt"))).includes("<<<<<<<") &&
      gitTry(repo, ["show-ref", "--verify", `refs/heads/${taskD.branch}`]).ok,
    (await readText(path.join(taskD.worktreePath!, "conflict.txt"))).slice(0, 120),
  );
  check(
    "C se limpió (worktree/rama/sesión merged) mientras D sigue en review",
    !existsSync(taskC.worktreePath!) &&
      !gitTry(repo, ["show-ref", "--verify", `refs/heads/${taskC.branch}`]).ok &&
      state.sessions.get(taskC.id)?.status === "merged" &&
      state.sessions.get(taskD.id)?.status === "review",
  );

  // El autor resuelve en su worktree (con el agente) y se re-encola D.
  const resolveD = await agentWrite(bob.cookie, taskD.id, "conflict.txt", "de Alice + de Bob\n");
  check(
    "Bob resuelve el conflicto en su worktree con el agente",
    wroteOk(resolveD, "conflict.txt") &&
      (await readText(path.join(taskD.worktreePath!, "conflict.txt"))) === "de Alice + de Bob\n" &&
      !(await readText(path.join(taskD.worktreePath!, "conflict.txt"))).includes("<<<<<<<"),
    resolveD.toolTexts.map((t) => t.content).join(" | ").slice(0, 180),
  );
  const requeueD = await mergeAction(alice.cookie, project.id, mrD.id, "queue");
  check(
    "re-encolar D tras resolver el conflicto (200, queued)",
    requeueD.res.status === 200 && requeueD.merge?.status === "queued",
    `${requeueD.res.status} ${requeueD.error ?? ""}`,
  );
  const mergedD = await waitMerge(alice.cookie, project.id, mrD.id, ["merged", "rejected", "conflict"]);
  check(
    "D se mergea tras la resolución: main tiene la versión resuelta y check OK",
    mergedD?.status === "merged" &&
      (await readText(path.join(repo, "conflict.txt"))) === "de Alice + de Bob\n" &&
      mergedD.checkOutput?.includes("CHECK_SLOW_OK SLOW C") === true &&
      git(repo, ["rev-list", "--parents", "-n", "1", "HEAD"]).split(/\s+/).length === 3 &&
      git(repo, ["log", "-1", "--format=%s"]).includes(`merge: ${mrD.id}`),
    `${mergedD?.status} ${mergedD?.lastError ?? ""} ${mergedD?.checkOutput ?? ""}`.slice(0, 220),
  );
  check(
    "D limpia worktree, rama y claims al mergear",
    !existsSync(taskD.worktreePath!) &&
      !gitTry(repo, ["show-ref", "--verify", `refs/heads/${taskD.branch}`]).ok &&
      state.sessions.get(taskD.id)?.status === "merged" &&
      (await listClaims(alice.cookie, project.id)).length === 0,
    JSON.stringify(await listClaims(alice.cookie, project.id)),
  );
  check(
    "solo queda el worktree principal",
    git(repo, ["worktree", "list", "--porcelain"]).split(/\r?\n/).filter((l) => l.startsWith("worktree ")).length === 1 &&
      git(repo, ["status", "--porcelain"]) === "",
    git(repo, ["worktree", "list"]),
  );

  // --- Auditoría ------------------------------------------------------------
  const audit = await listAudit(alice.cookie, project.id);
  const actions = new Set(audit.entries.map((e) => e.action));
  check(
    "auditoría registra todo el ciclo de merge",
    [
      "merge.open",
      "merge.approve",
      "merge.reject",
      "merge.queued",
      "merge.checking",
      "merge.merged",
      "merge.checks_failed",
      "merge.conflict",
      "merge.cancel",
    ].every((action) => actions.has(action)),
    [...actions].sort().join(", "),
  );
  check(
    "merge.merged audita commit y MR",
    audit.entries.some(
      (e) =>
        e.action === "merge.merged" &&
        e.detail.includes(mrSeed.id) &&
        e.detail.includes("commit") &&
        e.detail.includes("checks"),
    ),
  );
  check(
    "merge.conflict audita archivos en conflicto",
    audit.entries.some(
      (e) => e.action === "merge.conflict" && e.detail.includes("conflict.txt") && e.detail.includes(mrD.id),
    ),
  );
  check(
    "merge.checks_failed audita el check fallido",
    audit.entries.some(
      (e) => e.action === "merge.checks_failed" && e.detail.includes(mrBad.id) && e.detail.includes("gate"),
    ),
  );
  const bobAudit = await listAudit(bob.cookie, project.id);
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
