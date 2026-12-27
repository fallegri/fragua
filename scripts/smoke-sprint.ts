import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";

const PORT = 7325;

// Los checks salen del manifiesto del repo de prueba (no de una variable global).
delete process.env.FRAGUA_MERGE_CHECKS;
delete process.env.CODEAI_MERGE_CHECKS;
delete process.env.FRAGUA_BACKUP_DIR;
delete process.env.CODEAI_BACKUP_DIR;

const home = await mkdtemp(path.join(tmpdir(), "fragua-sprint-home-"));
const workspace = await mkdtemp(path.join(tmpdir(), "fragua-sprint-ws-"));
const remotes = await mkdtemp(path.join(tmpdir(), "fragua-sprint-remotes-"));
process.env.FRAGUA_HOME = home;
process.env.FRAGUA_GITHUB_TOKEN = "SECRET_TOKEN_SENTINEL";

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
        baseURL: "http://127.0.0.1:8896/v1",
        apiKeyEnv: null,
        models: ["mock-1"],
      },
    ],
  }),
);

const { AppState } = await import("../apps/server/src/state.js");
const { createApp } = await import("../apps/server/src/routes.js");
const { withoutCredentials } = await import("@fragua/core");

const state = new AppState();
const app = createApp(state);
const server = serve({ fetch: app.fetch, port: PORT, hostname: "127.0.0.1" });
const base = `http://127.0.0.1:${PORT}`;

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` -> ${detail}` : ""}`);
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

function bareGit(bare: string, args: string[]): string {
  return execFileSync("git", ["--git-dir", bare, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  }).trim();
}

function bareTry(bare: string, args: string[]): { ok: boolean; out: string } {
  try {
    return { ok: true, out: bareGit(bare, args) };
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

async function req(
  cookie: string,
  method: string,
  apiPath: string,
  body?: unknown,
): Promise<{ res: Response; body: Record<string, unknown>; status: number }> {
  const res = await fetch(`${base}${apiPath}`, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      cookie,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const parsed = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { res, body: parsed, status: res.status };
}

interface SprintPushStage {
  stage: "main" | "tag" | "sprint";
  ref: string;
  status: "pending" | "ok" | "error";
  at: string | null;
  error: string | null;
}

interface SprintView {
  id: string;
  projectId: string;
  number: number;
  name: string;
  branch: string;
  targetBranch: string;
  tag: string;
  status: "active" | "closed";
  startedBy: string;
  startedAt: string;
  closedBy: string | null;
  closedAt: string | null;
  mergeCommit: string | null;
  backupPath: string | null;
  codeownersCommit: string | null;
  startedByName: string | null;
  closedByName: string | null;
  pushStages: SprintPushStage[];
}

interface SprintStatus {
  active: SprintView | null;
  sprints: SprintView[];
  remoteUrl: string | null;
  branches: { defaultBranch: string; sprintBranch: string; taskBaseBranch: string };
}

interface PushResult {
  ok: boolean;
  sprint: SprintView;
  failedStage: "main" | "tag" | "sprint" | null;
  error: string | null;
  skipped: string[];
}

interface Task {
  id: string;
  projectId: string | null;
  worktreePath: string | null;
  branch: string | null;
  baseBranch: string | null;
  status: string;
}

interface MergeView {
  id: string;
  sourceBranch: string;
  targetBranch: string;
  status: string;
  diffStat: { fileCount: number } | null;
  lastError: string | null;
  mergedAt: string | null;
  checkOutput: string | null;
}

async function createTask(
  cookie: string,
  projectId: string,
  input: { title: string; specialties?: string[] },
) {
  return req(cookie, "POST", `/api/projects/${projectId}/tasks`, input);
}

async function waitMerge(
  cookie: string,
  projectId: string,
  mergeId: string,
  timeoutMs = 25_000,
): Promise<MergeView | undefined> {
  const deadline = Date.now() + timeoutMs;
  let last: MergeView | undefined;
  while (Date.now() < deadline) {
    const r = await req(cookie, "GET", `/api/projects/${projectId}/merges/${mergeId}`);
    const merge = r.body.merge as MergeView | undefined;
    if (merge) {
      last = merge;
      if (["merged", "rejected", "conflict"].includes(merge.status)) return merge;
    }
    await sleep(40);
  }
  return last;
}

try {
  // El push y los checks de merge usan este saneado: sin tokens en el entorno.
  const cleaned = withoutCredentials({
    PATH: "x",
    HOME: "h",
    GITHUB_TOKEN: "a",
    GH_TOKEN: "b",
    GITHUB_PAT: "c",
    GH_ENTERPRISE_TOKEN: "d",
    NPM_TOKEN: "e",
    FRAGUA_GITHUB_TOKEN: "f",
    CODEAI_GITHUB_TOKEN: "g",
  });
  check(
    "withoutCredentials quita tokens de GitHub/NPM y conserva el resto del entorno",
    cleaned.PATH === "x" &&
      cleaned.HOME === "h" &&
      ["GITHUB_TOKEN", "GH_TOKEN", "GITHUB_PAT", "GH_ENTERPRISE_TOKEN", "NPM_TOKEN", "FRAGUA_GITHUB_TOKEN", "CODEAI_GITHUB_TOKEN"].every(
        (key) => !(key in cleaned),
      ),
    Object.keys(cleaned).join(", "),
  );

  // --- Cuentas y proyecto --------------------------------------------------
  const alice = await register("alice@example.com", "Alice");
  check("registro de Alice (owner)", alice.res.status === 201 && Boolean(alice.id));
  const bob = await register("bob@example.com", "Bob", await invite(alice.cookie, "bob@example.com"));
  check("registro de Bob (member)", bob.res.status === 201);
  const carol = await register(
    "carol@example.com",
    "Carol",
    await invite(alice.cookie, "carol@example.com"),
  );
  check("registro de Carol (member)", carol.res.status === 201);
  const dave = await register("dave@example.com", "Dave", await invite(alice.cookie, "dave@example.com"));
  check("registro de Dave (member, fuera del proyecto)", dave.res.status === 201);

  const projRes = await req(alice.cookie, "POST", "/api/projects", { name: "Sprint Demo" });
  const project = projRes.body.project as unknown as {
    id: string;
    workspacePath: string;
    defaultBranch: string;
    sprintBranch: string;
    remoteUrl: string | null;
  };
  const repo = project.workspacePath;
  check(
    "proyecto con repo propio, rama main y rama de sprint",
    projRes.status === 201 &&
      project.defaultBranch === "main" &&
      project.sprintBranch === "sprint" &&
      project.remoteUrl === null,
    JSON.stringify(project),
  );
  const projectId = project.id;

  for (const member of [
    { email: "bob@example.com", id: bob.id },
    { email: "carol@example.com", id: carol.id },
  ]) {
    const add = await req(alice.cookie, "POST", `/api/projects/${projectId}/members`, {
      email: member.email,
      role: "member",
    });
    check(`Alice anade ${member.email} como member`, add.status === 200, String(add.status));
  }
  const bobProfile = await req(
    alice.cookie,
    "PATCH",
    `/api/projects/${projectId}/members/${bob.id}`,
    { specialties: ["backend"] },
  );
  check(
    "Bob recibe especialidad backend",
    bobProfile.status === 200 && Array.isArray((bobProfile.body.member as { specialties?: string[] })?.specialties),
    `${bobProfile.status} ${String(bobProfile.body.error ?? "")}`,
  );
  await req(alice.cookie, "PATCH", `/api/projects/${projectId}/members/${carol.id}`, {
    specialties: ["docs"],
  });

  const manifest = {
    domains: {
      docs: { write: ["docs/**"] },
      backend: { write: ["src/api/**"] },
      frontend: { write: ["web/**"] },
    },
  };
  const putManifest = await req(alice.cookie, "PUT", `/api/projects/${projectId}/manifest`, manifest);
  check(
    "manifiesto con dominios commiteado en main",
    putManifest.status === 200 && putManifest.body.manifestCommit === true,
    `${putManifest.status} ${String(putManifest.body.error ?? "")}`,
  );
  const mainBase = git(repo, ["rev-parse", "refs/heads/main"]);

  // --- Estado inicial y permisos ------------------------------------------
  const pre = await req(bob.cookie, "GET", `/api/projects/${projectId}/sprints`);
  const preStatus = pre.body as unknown as SprintStatus;
  check(
    "sin sprint: active null, taskBaseBranch main y sin remoto",
    pre.status === 200 &&
      preStatus.active === null &&
      preStatus.sprints.length === 0 &&
      preStatus.remoteUrl === null &&
      preStatus.branches.taskBaseBranch === "main" &&
      preStatus.branches.sprintBranch === "sprint",
    JSON.stringify(pre.body),
  );
  const daveSprints = await req(dave.cookie, "GET", `/api/projects/${projectId}/sprints`);
  check("no miembro no ve los sprints (403)", daveSprints.status === 403, String(daveSprints.status));

  const bare = path.join(remotes, "origin.git");
  mkdirSync(bare, { recursive: true });
  git(remotes, ["init", "--bare", bare]);

  const bobStart = await req(bob.cookie, "POST", `/api/projects/${projectId}/sprints`, {
    name: "No permitido",
  });
  check("member no abre sprint (403)", bobStart.status === 403, String(bobStart.status));
  const bobRemote = await req(bob.cookie, "PUT", `/api/projects/${projectId}/remote`, { url: bare });
  check("member no configura remoto (403)", bobRemote.status === 403, String(bobRemote.status));
  const bobClose = await req(bob.cookie, "POST", `/api/projects/${projectId}/sprints/close`, {});
  check("member no cierra sprint (403)", bobClose.status === 403, String(bobClose.status));
  const bobPush = await req(bob.cookie, "POST", `/api/projects/${projectId}/sprints/push`, {});
  check("member no publica sprint (403)", bobPush.status === 403, String(bobPush.status));

  // --- Abrir sprint y crear tarea sobre la rama del sprint ----------------
  const start1 = await req(alice.cookie, "POST", `/api/projects/${projectId}/sprints`, {
    name: "Sprint Uno",
  });
  const sprint1 = start1.body.sprint as unknown as SprintView;
  check(
    "owner abre sprint-01 (201, active, rama sprint)",
    start1.status === 201 &&
      sprint1.status === "active" &&
      sprint1.number === 1 &&
      sprint1.tag === "sprint-01" &&
      sprint1.branch === "sprint" &&
      sprint1.targetBranch === "main" &&
      sprint1.name === "Sprint Uno" &&
      sprint1.pushStages.every((s) => s.status === "pending"),
    `${start1.status} ${JSON.stringify(start1.body).slice(0, 240)}`,
  );
  check(
    "rama sprint creada desde main (limpia, mismo commit)",
    git(repo, ["rev-parse", "refs/heads/sprint"]) === mainBase &&
      git(repo, ["rev-parse", "refs/heads/main"]) === mainBase,
  );
  const status1 = await req(alice.cookie, "GET", `/api/projects/${projectId}/sprints`);
  const statusView1 = status1.body as unknown as SprintStatus;
  check(
    "GET sprints: activo y taskBaseBranch pasa a sprint",
    statusView1.active?.id === sprint1.id &&
      statusView1.branches.taskBaseBranch === "sprint" &&
      statusView1.sprints.length === 1,
    JSON.stringify(statusView1.branches),
  );
  const startAgain = await req(alice.cookie, "POST", `/api/projects/${projectId}/sprints`, { name: "Otro" });
  check(
    "no se abre un segundo sprint activo (409)",
    startAgain.status === 409 && String(startAgain.body.error ?? "").includes("sprint-01"),
    `${startAgain.status} ${String(startAgain.body.error ?? "")}`,
  );

  const taskBobRes = await createTask(bob.cookie, projectId, {
    title: "Endpoint API y guia",
    specialties: ["backend"],
  });
  const taskBob = taskBobRes.body.task as unknown as Task;
  check(
    "tarea del sprint nace de la rama sprint con worktree propio",
    taskBobRes.status === 201 &&
      taskBob.baseBranch === "sprint" &&
      Boolean(taskBob.branch?.startsWith("fragua/bob/")) &&
      Boolean(taskBob.worktreePath && existsSync(taskBob.worktreePath)),
    JSON.stringify({ base: taskBob?.baseBranch, branch: taskBob?.branch, error: taskBobRes.body.error }),
  );
  const wt = taskBob.worktreePath!;
  mkdirSync(path.join(wt, "src", "api"), { recursive: true });
  mkdirSync(path.join(wt, "docs"), { recursive: true });
  await writeFile(path.join(wt, "src", "api", "hello.ts"), "export const hello = 'hola';\n");
  await writeFile(path.join(wt, "docs", "guia.md"), "# Guia\n\nContenido del sprint.\n");
  git(wt, ["add", "-A"]);
  git(wt, [
    "-c",
    "user.name=Bob",
    "-c",
    "user.email=bob@example.com",
    "commit",
    "--no-verify",
    "-m",
    "feat(api): saludo y guia",
  ]);

  // --- MR de la tarea hacia la rama del sprint ----------------------------
  const open = await req(bob.cookie, "POST", `/api/projects/${projectId}/merges`, {
    sessionId: taskBob.id,
  });
  const mr = open.body.merge as unknown as MergeView;
  check(
    "MR de la tarea apunta a la rama sprint (no a main)",
    open.status === 201 &&
      mr.status === "open" &&
      mr.targetBranch === "sprint" &&
      mr.sourceBranch === taskBob.branch &&
      mr.diffStat?.fileCount === 2,
    `${open.status} ${JSON.stringify({ target: mr?.targetBranch, stat: mr?.diffStat, error: open.body.error })}`,
  );
  const bobApproveOwn = await req(
    bob.cookie,
    "POST",
    `/api/projects/${projectId}/merges/${mr.id}/approve`,
  );
  check("el autor no aprueba su propio MR (403)", bobApproveOwn.status === 403, String(bobApproveOwn.status));
  const aliceApprove = await req(
    alice.cookie,
    "POST",
    `/api/projects/${projectId}/merges/${mr.id}/approve`,
  );
  check("Alice aprueba el MR de Bob (200)", aliceApprove.status === 200, String(aliceApprove.status));
  const queue = await req(alice.cookie, "POST", `/api/projects/${projectId}/merges/${mr.id}/queue`);
  check(
    "owner encola el MR (200, queued)",
    queue.status === 200 && (queue.body.merge as { status?: string })?.status === "queued",
    `${queue.status} ${String(queue.body.error ?? "")}`,
  );
  const merged = await waitMerge(alice.cookie, projectId, mr.id);
  check(
    "el MR se integra en la rama sprint (merged, sin tocar main)",
    merged?.status === "merged" &&
      Boolean(merged.mergedAt) &&
      git(repo, ["rev-parse", "refs/heads/main"]) === mainBase &&
      git(repo, ["rev-parse", "HEAD"]) === mainBase &&
      !existsSync(path.join(repo, "src", "api", "hello.ts")),
    `${merged?.status} ${merged?.lastError ?? ""} main=${git(repo, ["rev-parse", "--short", "refs/heads/main"])}`,
  );
  check(
    "la rama sprint contiene el merge --no-ff del MR",
    git(repo, ["log", "-1", "--format=%s", "refs/heads/sprint"]).includes(`merge: ${mr.id}`) &&
      git(repo, ["rev-list", "--parents", "-n", "1", "refs/heads/sprint"]).split(/\s+/).length === 3,
    git(repo, ["log", "-1", "--format=%s", "refs/heads/sprint"]),
  );

  // --- Cierre bloqueado por tarea activa del sprint ------------------------
  const taskCarolRes = await createTask(carol.cookie, projectId, {
    title: "Docs pendiente",
    specialties: ["docs"],
  });
  const taskCarol = taskCarolRes.body.task as unknown as Task;
  check(
    "tarea de Carol tambien nace de la rama sprint",
    taskCarolRes.status === 201 && taskCarol.baseBranch === "sprint",
    JSON.stringify({ base: taskCarol?.baseBranch, error: taskCarolRes.body.error }),
  );
  const closeBlocked = await req(alice.cookie, "POST", `/api/projects/${projectId}/sprints/close`, {});
  check(
    "cerrar con tarea activa del sprint falla (409)",
    closeBlocked.status === 409 && String(closeBlocked.body.error ?? "").includes("tareas activas"),
    `${closeBlocked.status} ${String(closeBlocked.body.error ?? "")}`,
  );
  const carolDel = await req(carol.cookie, "DELETE", `/api/sessions/${taskCarol.id}`);
  check(
    "Carol descarta su tarea (200) y se limpia su worktree",
    carolDel.status === 200 && !existsSync(taskCarol.worktreePath!),
    String(carolDel.status),
  );

  // --- Cerrar sprint: CODEOWNERS, merge a main, tag y backup ---------------
  const close1 = await req(alice.cookie, "POST", `/api/projects/${projectId}/sprints/close`, {});
  const closed1 = close1.body.sprint as unknown as SprintView;
  const backupPath = String(close1.body.backupPath ?? "");
  check(
    "owner cierra sprint-01 (200, closed, commit, backup, codeowners)",
    close1.status === 200 &&
      closed1?.status === "closed" &&
      closed1.closedBy === alice.id &&
      closed1.closedByName === "Alice" &&
      Boolean(closed1.closedAt) &&
      Boolean(closed1.mergeCommit) &&
      Boolean(closed1.codeownersCommit) &&
      backupPath === closed1.backupPath &&
      backupPath.endsWith(".bundle"),
    `${close1.status} ${String(close1.body.error ?? "")} ${backupPath}`,
  );
  const mergeCommit = closed1.mergeCommit ?? "";
  check(
    "backup bundle creado con todas las refs (main, sprint y tag)",
    existsSync(backupPath) &&
      gitTry(repo, ["bundle", "verify", backupPath]).ok &&
      git(repo, ["bundle", "list-heads", backupPath]).includes("refs/heads/main") &&
      git(repo, ["bundle", "list-heads", backupPath]).includes("refs/heads/sprint") &&
      git(repo, ["bundle", "list-heads", backupPath]).includes("refs/tags/sprint-01") &&
      git(repo, ["bundle", "list-heads", backupPath]).includes(`${closed1.mergeCommit} refs/heads/main`),
    gitTry(repo, ["bundle", "list-heads", backupPath]).out.replace(/\n/g, " | "),
  );
  check(
    "main avanza con merge --no-ff de la rama sprint",
    git(repo, ["symbolic-ref", "--short", "HEAD"]) === "main" &&
      git(repo, ["rev-parse", "refs/heads/main"]) === mergeCommit &&
      git(repo, ["rev-list", "--parents", "-n", "1", mergeCommit]).split(/\s+/).length === 3 &&
      git(repo, ["log", "-1", "--format=%s", mergeCommit]).includes("sprint-01") &&
      git(repo, ["log", "-1", "--format=%s", mergeCommit]).includes("sprint -> main"),
    git(repo, ["log", "-1", "--format=%s", mergeCommit]),
  );
  check(
    "main contiene los cambios integrados del sprint",
    (await readText(path.join(repo, "src", "api", "hello.ts"))) === "export const hello = 'hola';\n" &&
      (await readText(path.join(repo, "docs", "guia.md"))).includes("Contenido del sprint."),
  );
  const coText = await readText(path.join(repo, ".github", "CODEOWNERS"));
  check(
    "CODEOWNERS generado desde manifest.domains (ordenado y determinista)",
    coText.includes("src/api/** @backend") &&
      coText.includes("docs/** @docs") &&
      coText.includes("web/** @frontend") &&
      coText.indexOf("Dominio: backend") < coText.indexOf("Dominio: docs") &&
      coText.indexOf("Dominio: docs") < coText.indexOf("Dominio: frontend") &&
      close1.body.codeowners === coText &&
      gitTry(repo, ["merge-base", "--is-ancestor", closed1.codeownersCommit ?? "", mergeCommit]).ok,
    coText.replace(/\n/g, " | ").slice(0, 260),
  );
  check(
    "tag anotado sprint-01 apunta al commit de consolidacion",
    gitTry(repo, ["rev-parse", "--verify", "refs/tags/sprint-01"]).ok &&
      git(repo, ["cat-file", "-t", "refs/tags/sprint-01"]) === "tag" &&
      git(repo, ["rev-parse", "refs/tags/sprint-01^{commit}"]) === mergeCommit,
  );
  check(
    "repo principal limpio y solo queda su worktree",
    git(repo, ["status", "--porcelain"]) === "" &&
      git(repo, ["worktree", "list", "--porcelain"])
        .split(/\r?\n/)
        .filter((l) => l.startsWith("worktree ")).length === 1,
    git(repo, ["worktree", "list"]),
  );
  const afterClose = await req(alice.cookie, "GET", `/api/projects/${projectId}/sprints`);
  const afterStatus = afterClose.body as unknown as SprintStatus;
  check(
    "tras cerrar: sin sprint activo y taskBaseBranch vuelve a main",
    afterStatus.active === null &&
      afterStatus.branches.taskBaseBranch === "main" &&
      afterStatus.sprints[0]?.status === "closed",
    JSON.stringify(afterStatus.branches),
  );
  const closeAgain = await req(alice.cookie, "POST", `/api/projects/${projectId}/sprints/close`, {});
  check(
    "cerrar sin sprint activo falla (409)",
    closeAgain.status === 409,
    `${closeAgain.status} ${String(closeAgain.body.error ?? "")}`,
  );

  // --- Remoto y push por etapas reanudable ---------------------------------
  const noRemote = await req(alice.cookie, "POST", `/api/projects/${projectId}/sprints/push`, {});
  check(
    "publicar sin remoto falla (409)",
    noRemote.status === 409 && String(noRemote.body.error ?? "").includes("remoto"),
    `${noRemote.status} ${String(noRemote.body.error ?? "")}`,
  );
  const credRemote = await req(alice.cookie, "PUT", `/api/projects/${projectId}/remote`, {
    url: "https://user:secreto@github.com/org/repo.git",
  });
  check(
    "remoto con credenciales embebidas rechazado (400)",
    credRemote.status === 400 && String(credRemote.body.error ?? "").includes("credenciales"),
    `${credRemote.status} ${String(credRemote.body.error ?? "")}`,
  );
  const badRemote = await req(alice.cookie, "PUT", `/api/projects/${projectId}/remote`, {
    url: "not a valid remote",
  });
  check("remoto invalido rechazado (400)", badRemote.status === 400, String(badRemote.status));
  const setRemote = await req(alice.cookie, "PUT", `/api/projects/${projectId}/remote`, { url: bare });
  check(
    "owner guarda remoto local (200)",
    setRemote.status === 200 && setRemote.body.remoteUrl === bare,
    `${setRemote.status} ${String(setRemote.body.error ?? "")}`,
  );

  // El remoto ya tiene un tag sprint-01 que apunta a otro commit: la etapa
  // `main` debe pasar y `tag` fallar, dejando el estado listo para reanudar.
  const seed = path.join(remotes, "seed");
  mkdirSync(seed, { recursive: true });
  git(seed, ["init", "-b", "main"]);
  await writeFile(path.join(seed, "seed.txt"), "semilla\n");
  git(seed, ["add", "-A"]);
  git(seed, [
    "-c",
    "user.name=Seed",
    "-c",
    "user.email=seed@example.com",
    "commit",
    "--no-verify",
    "-m",
    "seed",
  ]);
  git(seed, ["-c", "user.name=Seed", "-c", "user.email=seed@example.com", "tag", "-a", "sprint-01", "-m", "tag conflictiva"]);
  git(seed, ["push", bare, "refs/tags/sprint-01:refs/tags/sprint-01"]);
  const seedTag = git(seed, ["rev-parse", "refs/tags/sprint-01^{commit}"]);

  const push1 = await req(alice.cookie, "POST", `/api/projects/${projectId}/sprints/push`, {});
  const result1 = push1.body as unknown as PushResult;
  const stageOf = (view: SprintView | undefined, name: string) =>
    view?.pushStages.find((s) => s.stage === name);
  check(
    "push por etapas: main ok, tag falla por tag divergente, sprint queda pendiente",
    push1.status === 200 &&
      result1.ok === false &&
      result1.failedStage === "tag" &&
      result1.skipped.length === 0 &&
      stageOf(result1.sprint, "main")?.status === "ok" &&
      stageOf(result1.sprint, "tag")?.status === "error" &&
      Boolean(stageOf(result1.sprint, "tag")?.error) &&
      stageOf(result1.sprint, "sprint")?.status === "pending" &&
      bareTry(bare, ["rev-parse", "--verify", "refs/heads/main"]).out === mergeCommit &&
      bareTry(bare, ["rev-parse", "--verify", "refs/tags/sprint-01^{commit}"]).out === seedTag &&
      !bareTry(bare, ["rev-parse", "--verify", "refs/heads/sprint"]).ok,
    JSON.stringify({
      ok: result1.ok,
      failed: result1.failedStage,
      error: result1.error,
      stages: result1.sprint?.pushStages?.map((s) => `${s.stage}:${s.status}`),
    }).slice(0, 400),
  );
  check(
    "el error de push no expone secretos",
    !JSON.stringify(result1).includes("SECRET_TOKEN_SENTINEL"),
  );

  // Arreglar el remoto (borrar el tag divergente) y reanudar: main se salta.
  bareGit(bare, ["update-ref", "-d", "refs/tags/sprint-01"]);
  const push2 = await req(alice.cookie, "POST", `/api/projects/${projectId}/sprints/push`, {});
  const result2 = push2.body as unknown as PushResult;
  const localSprintHead = git(repo, ["rev-parse", "refs/heads/sprint"]);
  check(
    "reanudar push: salta main, publica tag y sprint",
    push2.status === 200 &&
      result2.ok === true &&
      result2.failedStage === null &&
      JSON.stringify(result2.skipped) === JSON.stringify(["main"]) &&
      result2.sprint.pushStages.every((s) => s.status === "ok" && Boolean(s.at)) &&
      bareTry(bare, ["rev-parse", "--verify", "refs/heads/main"]).out === mergeCommit &&
      bareTry(bare, ["rev-parse", "--verify", "refs/tags/sprint-01^{commit}"]).out === mergeCommit &&
      bareTry(bare, ["rev-parse", "--verify", "refs/heads/sprint"]).out === localSprintHead,
    JSON.stringify({
      ok: result2.ok,
      failed: result2.failedStage,
      error: result2.error,
      skipped: result2.skipped,
      stages: result2.sprint?.pushStages?.map((s) => `${s.stage}:${s.status}`),
    }).slice(0, 500),
  );
  const push3 = await req(alice.cookie, "POST", `/api/projects/${projectId}/sprints/push`, {});
  const result3 = push3.body as unknown as PushResult;
  check(
    "repetir push: todas las etapas ok se saltan (idempotente)",
    push3.status === 200 &&
      result3.ok === true &&
      JSON.stringify(result3.skipped) === JSON.stringify(["main", "tag", "sprint"]),
    JSON.stringify(result3.skipped),
  );

  // --- Segundo sprint: la rama sprint se reposiciona en main --------------
  const start2 = await req(alice.cookie, "POST", `/api/projects/${projectId}/sprints`, {
    name: "Sprint Dos",
  });
  const sprint2 = start2.body.sprint as unknown as SprintView;
  check(
    "nuevo sprint es sprint-02 y reinicia la rama sprint desde main",
    start2.status === 201 &&
      sprint2.tag === "sprint-02" &&
      sprint2.number === 2 &&
      sprint2.status === "active" &&
      git(repo, ["rev-parse", "refs/heads/sprint"]) === git(repo, ["rev-parse", "refs/heads/main"]) &&
      git(repo, ["rev-parse", "refs/heads/sprint"]) === mergeCommit,
    `${start2.status} ${String(start2.body.error ?? "")}`,
  );
  const taskBob2Res = await createTask(bob.cookie, projectId, {
    title: "Segunda tarea",
    specialties: ["backend"],
  });
  const taskBob2 = taskBob2Res.body.task as unknown as Task;
  check(
    "tarea del segundo sprint tambien parte de la rama sprint",
    taskBob2Res.status === 201 && taskBob2.baseBranch === "sprint",
    `${taskBob2Res.status} ${String(taskBob2Res.body.error ?? "")}`,
  );
  const bobDel = await req(bob.cookie, "DELETE", `/api/sessions/${taskBob2.id}`);
  check("Bob descarta su tarea (200)", bobDel.status === 200, String(bobDel.status));
  const close2 = await req(alice.cookie, "POST", `/api/projects/${projectId}/sprints/close`, {});
  const closed2 = close2.body.sprint as unknown as SprintView;
  check(
    "cerrar sprint-02 sin cambios: tag y backup sin merge nuevo",
    close2.status === 200 &&
      closed2?.status === "closed" &&
      closed2.tag === "sprint-02" &&
      closed2.mergeCommit === mergeCommit &&
      git(repo, ["rev-parse", "refs/tags/sprint-02^{commit}"]) === mergeCommit &&
      existsSync(String(close2.body.backupPath ?? "")),
    JSON.stringify({
      status: close2.status,
      error: close2.body.error,
      s: closed2?.status,
      tag: closed2?.tag,
      mc: closed2?.mergeCommit,
      expected: mergeCommit,
      tagRef: gitTry(repo, ["rev-parse", "refs/tags/sprint-02^{commit}"]).out,
      backup: close2.body.backupPath,
    }),
  );

  // --- Auditoria -----------------------------------------------------------
  const audit = await req(alice.cookie, "GET", `/api/projects/${projectId}/audit?limit=500`);
  const entries = (audit.body.entries ?? []) as { action: string; detail: string }[];
  const actions = entries.map((e) => e.action);
  check(
    "auditoria registra el ciclo del sprint",
    audit.status === 200 &&
      ["sprint.start", "sprint.backup", "sprint.close", "sprint.remote", "sprint.push"].every((a) =>
        actions.includes(a),
      ),
    [...new Set(actions)].filter((a) => a.startsWith("sprint.")).sort().join(", "),
  );
  const closeAuditDetail = (detail: string): Record<string, unknown> => {
    try {
      return JSON.parse(detail) as Record<string, unknown>;
    } catch {
      return {};
    }
  };
  check(
    "sprint.close audita mergeCommit, tag, backup y codeowners",
    entries.some((e) => {
      if (e.action !== "sprint.close") return false;
      const d = closeAuditDetail(e.detail);
      const co = (d.codeowners ?? {}) as { path?: string };
      return (
        d.mergeCommit === mergeCommit &&
        d.tag === "sprint-01" &&
        d.backupPath === backupPath &&
        co.path === ".github/CODEOWNERS"
      );
    }),
  );
  check(
    "sprint.backup audita bundle y commit consolidado",
    entries.some((e) => {
      if (e.action !== "sprint.backup") return false;
      const d = closeAuditDetail(e.detail);
      return d.backupPath === backupPath && d.mergeCommit === mergeCommit && d.tag === "sprint-01";
    }),
  );
  check(
    "sprint.push audita ok y error por etapa",
    entries.some((e) => e.action === "sprint.push" && e.detail.includes('"ok":true')) &&
      entries.some((e) => e.action === "sprint.push" && e.detail.includes('"ok":false')),
  );
  check(
    "ninguna entrada de auditoria expone el token de GitHub",
    entries.every((e) => !e.detail.includes("SECRET_TOKEN_SENTINEL")),
  );
  const bobAudit = await req(bob.cookie, "GET", `/api/projects/${projectId}/audit`);
  check("member no ve la auditoria (403)", bobAudit.status === 403, String(bobAudit.status));
} finally {
  server.close();
  state.runtime.supervisor.unload().catch(() => undefined);
  state.close();
  await rm(home, { recursive: true, force: true }).catch(() => undefined);
  await rm(workspace, { recursive: true, force: true }).catch(() => undefined);
  await rm(remotes, { recursive: true, force: true }).catch(() => undefined);
}

console.log(failures ? `\n${failures} fallo(s)` : "\ntodo correcto");
process.exit(failures ? 1 : 0);
