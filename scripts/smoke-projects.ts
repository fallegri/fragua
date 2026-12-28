import { execFileSync } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";
import { startMockLlm } from "./mock-llm.js";

const PORT = 7321;
const LLM_PORT = 8896;

const home = await mkdtemp(path.join(tmpdir(), "fragua-proj-home-"));
const workspace = await mkdtemp(path.join(tmpdir(), "fragua-proj-ws-"));
const customWorkspace = await mkdtemp(path.join(tmpdir(), "fragua-proj-custom-"));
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
const server = serve({ fetch: app.fetch, port: PORT, hostname: "127.0.0.1" });
const base = `http://127.0.0.1:${PORT}`;

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const json = (res: Response) => res.json() as Promise<Record<string, unknown>>;
const git = (cwd: string, args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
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
  const body = (await res.json()) as { user?: { id: string }; error?: string };
  const cookie = res.headers.getSetCookie()[0]?.split(";")[0] ?? "";
  return { res, body, cookie };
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

async function chat(
  cookie: string,
  sessionId: string,
  text: string,
  mode?: "plan" | "build",
) {
  const res = await fetch(`${base}/api/sessions/${sessionId}/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ text, ...(mode ? { mode } : {}) }),
  });
  const body = await res.text();
  return { res, body };
}

interface Task {
  id: string;
  projectId: string | null;
  worktreePath: string | null;
  branch: string | null;
  baseBranch: string | null;
  scopeJson: string | null;
  status: string;
  ownerId: string | null;
}

try {
  // --- Cuentas -------------------------------------------------------------
  const alice = await register("alice@example.com", "Alice");
  check("registro de Alice (owner)", alice.res.status === 201, String(alice.res.status));
  const bob = await register(
    "bob@example.com",
    "Bob",
    await invite(alice.cookie, "bob@example.com"),
  );
  check("registro de Bob con invitación", bob.res.status === 201, String(bob.res.status));
  const carol = await register(
    "carol@example.com",
    "Carol",
    await invite(alice.cookie, "carol@example.com"),
  );
  check("registro de Carol con invitación", carol.res.status === 201, String(carol.res.status));

  // --- Proyecto con repositorio propio ------------------------------------
  const createRes = await fetch(`${base}/api/projects`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: alice.cookie },
    body: JSON.stringify({ name: "Demo" }),
  });
  const created = await json(createRes);
  const project = created.project as {
    id: string;
    workspacePath: string;
    defaultBranch: string;
    sprintBranch: string;
  };
  check("crear proyecto", createRes.status === 201 && Boolean(project?.id), String(createRes.status));
  check(
    "workspace_path real por defecto bajo FRAGUA_HOME/projects",
    typeof project.workspacePath === "string" &&
      project.workspacePath.startsWith(path.join(home, "projects")),
    project.workspacePath,
  );
  check("repositorio git inicializado", existsSync(path.join(project.workspacePath, ".git")));
  check(
    "ramas por defecto",
    project.defaultBranch === "main" && project.sprintBranch === "sprint",
    `${project.defaultBranch}/${project.sprintBranch}`,
  );
  check(
    "repo con commit inicial en main",
    git(project.workspacePath, ["rev-parse", "--abbrev-ref", "HEAD"]) === "main",
  );

  const listRes = await fetch(`${base}/api/projects`, { headers: { cookie: alice.cookie } });
  const list = (await listRes.json()) as { projects: { id: string; workspacePath?: string }[] };
  check(
    "listado de proyectos incluye workspacePath",
    list.projects.some((p) => p.id === project.id && p.workspacePath === project.workspacePath),
  );

  const bobCustomProject = await fetch(`${base}/api/projects`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: bob.cookie },
    body: JSON.stringify({ name: "Ajeno", workspace: customWorkspace }),
  });
  check(
    "solo el owner elige la ruta del proyecto (403)",
    bobCustomProject.status === 403,
    String(bobCustomProject.status),
  );
  await bobCustomProject.text();

  const customRes = await fetch(`${base}/api/projects`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: alice.cookie },
    body: JSON.stringify({ name: "Existente", workspace: customWorkspace }),
  });
  const custom = (await customRes.json()) as { project?: { workspacePath: string } };
  check(
    "owner crea proyecto sobre carpeta existente",
    customRes.status === 201 && custom.project?.workspacePath === path.resolve(customWorkspace),
    String(customRes.status),
  );

  // --- Tarea de Alice con worktree y rama ---------------------------------
  const taskRes = await fetch(`${base}/api/projects/${project.id}/tasks`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: alice.cookie },
    body: JSON.stringify({
      title: "Tarea A",
      scope: { write: ["src/**", "out.txt"], read: ["**"], deny: [".env"], tools: ["read_file", "write_file"] },
    }),
  });
  const taskJson = await json(taskRes);
  const task = taskJson.task as Task;
  check(
    "crear tarea en proyecto",
    taskRes.status === 201 && task?.projectId === project.id && Boolean(task.worktreePath),
    String(taskRes.status),
  );
  check(
    "rama de tarea fragua/<usuario>/<tarea>",
    task.branch === `fragua/alice/${task.id}`,
    String(task.branch),
  );
  check(
    "worktree propio existe",
    Boolean(task.worktreePath && existsSync(path.join(task.worktreePath, ".git"))),
    task.worktreePath ?? "",
  );
  check(
    "worktree en rama propia",
    Boolean(
      task.worktreePath &&
        git(task.worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]) === task.branch,
    ),
  );
  const scope = JSON.parse(task.scopeJson ?? "{}") as { write?: string[]; deny?: string[] };
  check(
    "alcance (scope) persistido",
    scope.write?.includes("src/**") === true && scope.deny?.includes(".env") === true,
    task.scopeJson ?? "",
  );
  check("estado inicial open", task.status === "open", task.status);
  check(
    "la rama no se mezcla con el repo principal",
    !existsSync(path.join(project.workspacePath, "out.txt")),
  );

  // El agente debe ejecutarse dentro del worktree, no del repo principal.
  const taskChat = await chat(alice.cookie, task.id, "crea out.txt");
  check("chat en tarea responde SSE", taskChat.res.status === 200, String(taskChat.res.status));
  const worktreeFile = path.join(task.worktreePath!, "out.txt");
  check(
    "el agente escribe dentro del worktree",
    (await readFile(worktreeFile, "utf8").catch(() => "")) === "hola",
  );
  check(
    "el repo principal no recibe la escritura",
    !existsSync(path.join(project.workspacePath, "out.txt")),
  );

  const wsSession = await fetch(
    `${base}/api/workspace?sessionId=${encodeURIComponent(task.id)}`,
    { headers: { cookie: alice.cookie } },
  );
  const wsSessionJson = await json(wsSession);
  check(
    "workspace de sesión apunta al worktree",
    wsSession.status === 200 && wsSessionJson.root === task.worktreePath,
    String(wsSessionJson.root),
  );
  const wsEntries = wsSessionJson.entries as { name: string }[] | undefined;
  check(
    "workspace de sesión lista out.txt",
    wsEntries?.some((e) => e.name === "out.txt") === true,
  );

  // --- Aislamiento: Bob no es miembro del proyecto ------------------------
  const bobTasks = await fetch(`${base}/api/projects/${project.id}/tasks`, {
    headers: { cookie: bob.cookie },
  });
  check("no miembro no lista tareas (403)", bobTasks.status === 403, String(bobTasks.status));
  await bobTasks.text();

  const bobCreateTask = await fetch(`${base}/api/projects/${project.id}/tasks`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: bob.cookie },
    body: JSON.stringify({ title: "Intrusa" }),
  });
  check("no miembro no crea tareas (403)", bobCreateTask.status === 403, String(bobCreateTask.status));
  await bobCreateTask.text();

  const bobSession = await fetch(`${base}/api/sessions/${task.id}`, {
    headers: { cookie: bob.cookie },
  });
  check("no miembro no ve la sesión (404)", bobSession.status === 404, String(bobSession.status));
  await bobSession.text();

  const bobWs = await fetch(
    `${base}/api/workspace?projectId=${encodeURIComponent(project.id)}`,
    { headers: { cookie: bob.cookie } },
  );
  check("no miembro no ve el workspace del proyecto (404)", bobWs.status === 404, String(bobWs.status));
  await bobWs.text();

  const bobWsSession = await fetch(
    `${base}/api/workspace?sessionId=${encodeURIComponent(task.id)}`,
    { headers: { cookie: bob.cookie } },
  );
  check("no miembro no ve el worktree (404)", bobWsSession.status === 404, String(bobWsSession.status));
  await bobWsSession.text();

  // --- Bob entra al proyecto ----------------------------------------------
  const addBob = await fetch(`${base}/api/projects/${project.id}/members`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: alice.cookie },
    body: JSON.stringify({ email: "bob@example.com", role: "member" }),
  });
  check("Alice añade a Bob al proyecto", addBob.status === 200, String(addBob.status));
  await addBob.text();

  const bobTasksAfter = await fetch(`${base}/api/projects/${project.id}/tasks`, {
    headers: { cookie: bob.cookie },
  });
  const bobTasksJson = await json(bobTasksAfter);
  const bobTaskList = bobTasksJson.tasks as Task[];
  check(
    "miembro lista las tareas del proyecto",
    bobTasksAfter.status === 200 && bobTaskList.some((t) => t.id === task.id),
    String(bobTasksAfter.status),
  );

  const bobSeesAliceTask = await fetch(`${base}/api/sessions/${task.id}`, {
    headers: { cookie: bob.cookie },
  });
  const bobSeesAliceTaskJson = await json(bobSeesAliceTask);
  check(
    "miembro puede leer la tarea del proyecto",
    bobSeesAliceTask.status === 200 &&
      Array.isArray(bobSeesAliceTaskJson.messages) &&
      typeof bobSeesAliceTaskJson.running === "boolean",
    String(bobSeesAliceTask.status),
  );

  // --- Chat compartido del proyecto ---------------------------------------
  const bobPatchTask = await fetch(`${base}/api/sessions/${task.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", cookie: bob.cookie },
    body: JSON.stringify({ mode: "plan" }),
  });
  const bobPatchJson = await json(bobPatchTask);
  check(
    "miembro cambia el modo del chat compartido (planificación)",
    bobPatchTask.status === 200 &&
      (bobPatchJson.session as { mode?: string } | undefined)?.mode === "plan",
    String(bobPatchTask.status),
  );

  const bobChatAliceTask = await chat(bob.cookie, task.id, "hola equipo");
  check(
    "miembro escribe en el chat compartido de la tarea del owner (200)",
    bobChatAliceTask.res.status === 200,
    String(bobChatAliceTask.res.status),
  );

  const aliceTaskAfter = await fetch(`${base}/api/sessions/${task.id}`, {
    headers: { cookie: alice.cookie },
  });
  const aliceTaskAfterJson = await json(aliceTaskAfter);
  const sharedMessages = aliceTaskAfterJson.messages as {
    role: string;
    text?: string;
  }[];
  check(
    "owner y miembro comparten el historial del chat",
    aliceTaskAfter.status === 200 &&
      sharedMessages.some((m) => m.role === "user" && m.text === "crea out.txt") &&
      sharedMessages.some((m) => m.role === "user" && m.text === "hola equipo"),
    JSON.stringify(sharedMessages.filter((m) => m.role === "user").map((m) => m.text)),
  );

  const bobTaskAfter = await fetch(`${base}/api/sessions/${task.id}`, {
    headers: { cookie: bob.cookie },
  });
  const bobTaskAfterJson = await json(bobTaskAfter);
  check(
    "el miembro ve en la misma sesión los mensajes del owner",
    bobTaskAfter.status === 200 &&
      (bobTaskAfterJson.messages as { text?: string }[]).some(
        (m) => m.text === "crea out.txt",
      ),
    String(bobTaskAfter.status),
  );

  const bobUpload = new FormData();
  bobUpload.append(
    "files",
    new Blob(["nota compartida\n"], { type: "text/plain" }),
    "nota.txt",
  );
  const bobUploadRes = await fetch(`${base}/api/sessions/${task.id}/attachments`, {
    method: "POST",
    headers: { cookie: bob.cookie },
    body: bobUpload,
  });
  check(
    "miembro adjunta archivos en el chat compartido",
    bobUploadRes.status === 200,
    String(bobUploadRes.status),
  );
  await bobUploadRes.text();

  const bobDeleteAliceTask = await fetch(`${base}/api/sessions/${task.id}`, {
    method: "DELETE",
    headers: { cookie: bob.cookie },
  });
  check(
    "miembro no borra la tarea del owner (404)",
    bobDeleteAliceTask.status === 404,
    String(bobDeleteAliceTask.status),
  );
  await bobDeleteAliceTask.text();

  // Los chats personales sin proyecto siguen siendo privados.
  const aliceSoloRes = await fetch(`${base}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: alice.cookie },
    body: JSON.stringify({ model: "mock/mock-1", mode: "plan", title: "Privada" }),
  });
  const aliceSolo = ((await json(aliceSoloRes)).session ?? {}) as { id?: string };
  const bobChatSolo = await chat(bob.cookie, aliceSolo.id ?? "", "hola", "plan");
  check(
    "miembro del proyecto no entra en un chat privado ajeno (404)",
    aliceSoloRes.status === 201 && bobChatSolo.res.status === 404,
    `${aliceSoloRes.status}/${bobChatSolo.res.status}`,
  );

  const bobWsProject = await fetch(
    `${base}/api/workspace?projectId=${encodeURIComponent(project.id)}`,
    { headers: { cookie: bob.cookie } },
  );
  const bobWsProjectJson = await json(bobWsProject);
  check(
    "miembro ve el workspace del proyecto",
    bobWsProject.status === 200 && bobWsProjectJson.root === project.workspacePath,
    String(bobWsProjectJson.root),
  );

  const bobOwnRes = await fetch(`${base}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: bob.cookie },
    body: JSON.stringify({ model: "mock/mock-1", mode: "build", projectId: project.id }),
  });
  const bobOwnJson = await json(bobOwnRes);
  const bobOwn = bobOwnJson.session as Task;
  check(
    "POST /api/sessions con projectId crea worktree y rama",
    bobOwnRes.status === 201 &&
      bobOwn.projectId === project.id &&
      bobOwn.branch === `fragua/bob/${bobOwn.id}` &&
      Boolean(bobOwn.worktreePath && existsSync(bobOwn.worktreePath)),
    `${bobOwnRes.status} ${bobOwn.branch}`,
  );

  const bobTaskViaTasks = await fetch(`${base}/api/projects/${project.id}/tasks`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: bob.cookie },
    body: JSON.stringify({ title: "Tarea B", mode: "plan" }),
  });
  const bobTaskViaTasksJson = await json(bobTaskViaTasks);
  const bobTask = bobTaskViaTasksJson.task as Task;
  check(
    "miembro crea tareas en el proyecto",
    bobTaskViaTasks.status === 201 && bobTask.projectId === project.id,
    String(bobTaskViaTasks.status),
  );

  // --- Carol sigue fuera del proyecto -------------------------------------
  const carolProject = await fetch(`${base}/api/projects/${project.id}`, {
    headers: { cookie: carol.cookie },
  });
  check("otro miembro del servidor no ve el proyecto (403)", carolProject.status === 403, String(carolProject.status));
  await carolProject.text();
  const carolTask = await fetch(`${base}/api/sessions/${bobOwn.id}`, {
    headers: { cookie: carol.cookie },
  });
  check("otro miembro no ve la tarea de Bob (404)", carolTask.status === 404, String(carolTask.status));
  await carolTask.text();
  const carolChat = await chat(carol.cookie, task.id, "intrusa", "plan");
  check(
    "no miembro no escribe en el chat compartido (404)",
    carolChat.res.status === 404,
    String(carolChat.res.status),
  );
  const carolWs = await fetch(
    `${base}/api/workspace?projectId=${encodeURIComponent(project.id)}`,
    { headers: { cookie: carol.cookie } },
  );
  check("otro miembro no ve el workspace del proyecto (404)", carolWs.status === 404, String(carolWs.status));
  await carolWs.text();
  const carolGlobalWs = await fetch(`${base}/api/workspace`, {
    headers: { cookie: carol.cookie },
  });
  check(
    "member no ve el workspace global sin proyecto (403)",
    carolGlobalWs.status === 403,
    String(carolGlobalWs.status),
  );
  await carolGlobalWs.text();
  const ownerGlobalWs = await fetch(`${base}/api/workspace`, {
    headers: { cookie: alice.cookie },
  });
  check("owner sí ve el workspace global", ownerGlobalWs.status === 200, String(ownerGlobalWs.status));
  await ownerGlobalWs.text();

  // El listado del miembro incluye tanto sus tareas como los chats
  // compartidos creados por el owner en el proyecto.
  const bobSessions = (await (
    await fetch(`${base}/api/sessions`, { headers: { cookie: bob.cookie } })
  ).json()) as { sessions: Task[] };
  check(
    "el listado incluye tareas propias y chats compartidos del proyecto",
    bobSessions.sessions.some((s) => s.id === bobOwn.id) &&
      bobSessions.sessions.some((s) => s.id === task.id),
  );
  const bobProjectsRes = await fetch(`${base}/api/projects`, {
    headers: { cookie: bob.cookie },
  });
  const bobProjects = (await json(bobProjectsRes)).projects as { id: string }[];
  check(
    "el miembro ve el proyecto en su listado",
    bobProjectsRes.status === 200 && bobProjects.some((p) => p.id === project.id),
    String(bobProjectsRes.status),
  );

  // --- Borrar tarea limpia worktree y rama --------------------------------
  const treeBefore = git(project.workspacePath, ["worktree", "list"]).replace(/\\/g, "/").toLowerCase();
  const bobWorktree = (bobOwn.worktreePath ?? "").replace(/\\/g, "/").toLowerCase();
  check("worktree registrado en git", treeBefore.includes(bobWorktree), treeBefore);
  const deleteRes = await fetch(`${base}/api/sessions/${bobOwn.id}`, {
    method: "DELETE",
    headers: { cookie: bob.cookie },
  });
  check("Bob borra su tarea", deleteRes.status === 200, String(deleteRes.status));
  await deleteRes.text();
  check("worktree eliminado del disco", !existsSync(bobOwn.worktreePath ?? ""));
  const branchLeft = git(project.workspacePath, ["branch", "--list", bobOwn.branch ?? ""]);
  check("rama de la tarea eliminada", branchLeft === "", branchLeft);
  const gone = await fetch(`${base}/api/sessions/${bobOwn.id}`, {
    headers: { cookie: bob.cookie },
  });
  check("sesión eliminada da 404", gone.status === 404, String(gone.status));
  await gone.text();

  // --- Sesión suelta sigue funcionando ------------------------------------
  const soloRes = await fetch(`${base}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: bob.cookie },
    body: JSON.stringify({ model: "mock/mock-1", mode: "build" }),
  });
  const solo = (await soloRes.json()) as { session: Task };
  check(
    "sesión sin proyecto sigue funcionando",
    soloRes.status === 201 && solo.session.projectId === null && solo.session.worktreePath === null,
  );
} finally {
  server.close();
  llm.close();
  state.runtime.supervisor.unload().catch(() => undefined);
  state.close();
  await rm(home, { recursive: true, force: true }).catch(() => undefined);
  await rm(workspace, { recursive: true, force: true }).catch(() => undefined);
  await rm(customWorkspace, { recursive: true, force: true }).catch(() => undefined);
}

console.log(failures ? `\n${failures} fallo(s)` : "\ntodo correcto");
process.exit(failures ? 1 : 0);
