import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { withoutCredentials } from "./env.js";
import { homeDir } from "./config.js";
import { readProjectManifest, type ProjectManifest } from "./manifest.js";
import type { SessionStore } from "./session.js";
import type {
  Project,
  Sprint,
  SprintPatch,
  SprintPushStageName,
  SprintPushStageState,
  TeamStore,
  TeamUser,
} from "./team.js";
import {
  abortMerge,
  branchExists,
  commitAllInWorktree,
  commitMergeInWorktree,
  createBranchWorktree,
  createBundle,
  createDetachedWorktree,
  createTag,
  currentBranchAt,
  dirtyFiles,
  gitExec,
  mergeBranchInto,
  mergeInProgress,
  removeWorktree,
  resetHard,
  revParse,
  setBranchRef,
  tagExists,
  unmergedFiles,
} from "./worktree.js";

/** Error de negocio de sprints (status HTTP sugerido). */
export class SprintError extends Error {
  constructor(
    public readonly status: 400 | 403 | 404 | 409 | 502,
    message: string,
  ) {
    super(message);
    this.name = "SprintError";
  }
}

/** Etapas del push a GitHub/mirror, en orden. */
export const SPRINT_PUSH_STAGES: SprintPushStageName[] = ["main", "tag", "sprint"];

export const CODEOWNERS_PATH = ".github/CODEOWNERS";

export interface SprintPushStage {
  stage: SprintPushStageName;
  ref: string;
  status: "pending" | "ok" | "error";
  at: string | null;
  error: string | null;
}

export interface SprintView extends Omit<Sprint, "pushStatus"> {
  startedByName: string | null;
  closedByName: string | null;
  pushStages: SprintPushStage[];
}

export interface SprintStatusView {
  active: SprintView | null;
  sprints: SprintView[];
  remoteUrl: string | null;
  branches: {
    defaultBranch: string;
    sprintBranch: string;
    /** Rama desde la que se crean las tareas ahora mismo. */
    taskBaseBranch: string;
  };
}

export interface SprintPushResult {
  ok: boolean;
  sprint: SprintView;
  failedStage: SprintPushStageName | null;
  error: string | null;
  /** Etapas ya completadas antes de esta llamada. */
  skipped: SprintPushStageName[];
}

export interface SprintCloseResult {
  sprint: SprintView;
  codeowners: string;
  backupPath: string;
}

/**
 * Genera `.github/CODEOWNERS` desde los dominios del manifiesto. Determinista:
 * un bloque por dominio ordenado y un patrón por línea con `@<dominio>`.
 */
export function buildCodeowners(manifest: ProjectManifest): string {
  const lines = [
    "# Codeowners generado por Fragua desde fragua.project.json.",
    "# No editar a mano: se regenera al consolidar el sprint.",
  ];
  const domains = Object.keys(manifest.domains).sort();
  for (const domain of domains) {
    const patterns = [...new Set(manifest.domains[domain]?.write ?? [])].sort();
    if (!patterns.length) continue;
    lines.push("", `# Dominio: ${domain}`, ...patterns.map((pattern) => `${pattern} @${domain}`));
  }
  if (domains.length === 0) {
    lines.push("", "# Sin dominios en el manifiesto: owner por defecto", "* @owner");
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Valida el remoto de publicación. No acepta credenciales embebidas en URLs
 * http(s): el token, si hace falta, se toma de `FRAGUA_GITHUB_TOKEN`/`GITHUB_TOKEN`
 * en el proceso servidor y solo viaja en el entorno del `git push`.
 */
export function normalizeRemoteUrl(raw: string): string {
  const url = raw.trim();
  if (!url) throw new SprintError(400, "la URL del remoto está vacía");
  if (/[\s\u0000-\u001f\u007f]/.test(url)) {
    throw new SprintError(400, "la URL del remoto no puede contener espacios ni caracteres de control");
  }
  if (url.startsWith("-")) throw new SprintError(400, "la URL del remoto no puede empezar por «-»");
  if (path.isAbsolute(url)) return url;

  if (/^file:\/\//i.test(url)) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new SprintError(400, "URL de remoto inválida");
    }
    if (parsed.username || parsed.password) {
      throw new SprintError(400, "no incluyas credenciales en la URL del remoto");
    }
    return url;
  }

  if (/^https?:\/\//i.test(url)) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new SprintError(400, "URL de remoto inválida");
    }
    if (!parsed.hostname) throw new SprintError(400, "URL de remoto inválida: falta host");
    if (parsed.username || parsed.password) {
      throw new SprintError(
        400,
        "no incluyas credenciales en la URL del remoto (usa FRAGUA_GITHUB_TOKEN en el servidor)",
      );
    }
    return url;
  }

  if (/^ssh:\/\//i.test(url)) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new SprintError(400, "URL de remoto inválida");
    }
    if (!parsed.hostname) throw new SprintError(400, "URL de remoto inválida: falta host");
    if (parsed.password) throw new SprintError(400, "no incluyas contraseñas en la URL del remoto");
    return url;
  }

  if (/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^\s]+$/.test(url)) return url;

  throw new SprintError(
    400,
    "remoto inválido: usa https://github.com/org/repo.git, git@github.com:org/repo.git o una ruta local absoluta",
  );
}

function pushStateFromJson(raw: string | null | undefined): Partial<
  Record<SprintPushStageName, SprintPushStageState>
> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Partial<Record<SprintPushStageName, SprintPushStageState>> = {};
    for (const stage of SPRINT_PUSH_STAGES) {
      const item = (parsed as Record<string, unknown>)[stage];
      if (!item || typeof item !== "object") continue;
      const obj = item as { status?: unknown; at?: unknown; error?: unknown };
      if (obj.status !== "ok" && obj.status !== "error" && obj.status !== "pending") continue;
      out[stage] = {
        status: obj.status,
        at: typeof obj.at === "string" ? obj.at : null,
        error: typeof obj.error === "string" ? obj.error : null,
      };
    }
    return out;
  } catch {
    return {};
  }
}

function githubToken(): string | undefined {
  return (
    process.env.FRAGUA_GITHUB_TOKEN ||
    process.env.GITHUB_TOKEN ||
    process.env.GH_TOKEN ||
    undefined
  );
}

function redact(text: string, token: string | undefined): string {
  if (!token) return text;
  return text.split(token).join("***");
}

function capText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 12)}\n… (recortado)`;
}

/**
 * Sprints y publicación (F2.5): rama de sprint, consolidación a la rama
 * principal con tag y backup, `.github/CODEOWNERS` desde el manifiesto y push
 * a GitHub/mirror por etapas reanudables.
 */
export class SprintService {
  private readonly backupRoot: string;

  constructor(
    private readonly team: TeamStore,
    private readonly sessions: SessionStore,
    opts: { backupRoot?: string } = {},
  ) {
    const envRoot =
      process.env.FRAGUA_BACKUP_DIR ?? process.env.CODEAI_BACKUP_DIR ?? undefined;
    this.backupRoot = opts.backupRoot || envRoot || path.join(homeDir(), "backups");
  }

  // --- Permisos ------------------------------------------------------------

  private requireProject(projectId: string): Project {
    const project = this.team.getProject(projectId);
    if (!project) throw new SprintError(404, "proyecto no encontrado");
    return project;
  }

  private requireMembership(projectId: string, actor: TeamUser): void {
    if (!this.team.getMembership(projectId, actor.id)) {
      throw new SprintError(403, "sin acceso al proyecto");
    }
  }

  isProjectAdmin(projectId: string, actor: TeamUser): boolean {
    if (actor.serverRole === "owner" || actor.serverRole === "admin") return true;
    const membership = this.team.getMembership(projectId, actor.id);
    return membership?.role === "owner" || membership?.role === "admin";
  }

  private requireAdmin(projectId: string, actor: TeamUser): void {
    this.requireMembership(projectId, actor);
    if (!this.isProjectAdmin(projectId, actor)) {
      throw new SprintError(403, "solo owner/admin del servidor o del proyecto pueden gestionar sprints y el remoto");
    }
  }

  // --- Vistas --------------------------------------------------------------

  private stageRef(
    stage: SprintPushStageName,
    sprint: Sprint,
    defaultBranch: string,
  ): string {
    if (stage === "main") return `refs/heads/${defaultBranch}`;
    if (stage === "tag") return `refs/tags/${sprint.tag}`;
    return `refs/heads/${sprint.branch}`;
  }

  private pushStages(sprint: Sprint, project: Project): SprintPushStage[] {
    const defaultBranch = project.defaultBranch || "main";
    const state = pushStateFromJson(sprint.pushStatus);
    return SPRINT_PUSH_STAGES.map((stage) => {
      const saved = state[stage];
      return {
        stage,
        ref: this.stageRef(stage, sprint, defaultBranch),
        status: saved?.status ?? "pending",
        at: saved?.at ?? null,
        error: saved?.error ?? null,
      };
    });
  }

  private view(sprint: Sprint, project: Project): SprintView {
    const { pushStatus: _pushStatus, ...rest } = sprint;
    return {
      ...rest,
      startedByName: this.team.getUser(sprint.startedBy)?.name ?? null,
      closedByName: sprint.closedBy ? (this.team.getUser(sprint.closedBy)?.name ?? null) : null,
      pushStages: this.pushStages(sprint, project),
    };
  }

  status(projectId: string, actor: TeamUser): SprintStatusView {
    const project = this.requireProject(projectId);
    this.requireMembership(projectId, actor);
    const defaultBranch = project.defaultBranch || "main";
    const active = this.team.getActiveSprint(projectId);
    return {
      active: active ? this.view(active, project) : null,
      sprints: this.team.listSprints(projectId).map((s) => this.view(s, project)),
      remoteUrl: project.remoteUrl ?? null,
      branches: {
        defaultBranch,
        sprintBranch: project.sprintBranch || "sprint",
        taskBaseBranch: active?.branch ?? defaultBranch,
      },
    };
  }

  // --- Inicio --------------------------------------------------------------

  start(projectId: string, actor: TeamUser, input: { name?: unknown } = {}): SprintView {
    const project = this.requireProject(projectId);
    this.requireAdmin(projectId, actor);

    const active = this.team.getActiveSprint(projectId);
    if (active) {
      throw new SprintError(409, `ya hay un sprint activo (${active.tag}); ciérralo antes de abrir otro`);
    }
    const defaultBranch = project.defaultBranch || "main";
    const branch = project.sprintBranch || "sprint";
    if (branch === defaultBranch) {
      throw new SprintError(409, "la rama de sprint no puede ser la rama principal del proyecto");
    }
    const repo = project.workspacePath;
    const activeBranch = currentBranchAt(repo);
    if (activeBranch !== defaultBranch) {
      throw new SprintError(
        409,
        `el repo principal debe estar en «${defaultBranch}» para abrir un sprint (está en «${activeBranch || "?"}»)`,
      );
    }
    const dirty = dirtyFiles(repo);
    if (dirty.length) {
      throw new SprintError(
        409,
        `el repo principal tiene cambios sin commitear: ${dirty.slice(0, 10).join(", ")}`,
      );
    }

    const existing = this.team.listSprints(projectId);
    const number = existing.reduce((max, s) => Math.max(max, s.number), 0) + 1;
    const tag = `sprint-${String(number).padStart(2, "0")}`;
    const requestedName = typeof input.name === "string" ? input.name.trim() : "";
    const name = (requestedName || `Sprint ${number}`).slice(0, 80);

    const reset = setBranchRef(repo, branch, defaultBranch);
    if (!reset.ok) {
      throw new SprintError(
        409,
        `no se pudo preparar la rama de sprint «${branch}»: ${(reset.stderr || reset.stdout || "error").trim().slice(0, 300)}`,
      );
    }

    const sprint = this.team.createSprint({
      projectId,
      number,
      name,
      branch,
      targetBranch: defaultBranch,
      tag,
      startedBy: actor.id,
    });
    this.team.audit({
      projectId,
      userId: actor.id,
      sessionId: null,
      action: "sprint.start",
      detail: {
        sprintId: sprint.id,
        number,
        name,
        branch,
        targetBranch: defaultBranch,
        tag,
      },
    });
    return this.view(sprint, project);
  }

  // --- Cierre (consolidación) ---------------------------------------------

  close(
    projectId: string,
    actor: TeamUser,
    opts: { sprintId?: string } = {},
  ): SprintCloseResult {
    const project = this.requireProject(projectId);
    this.requireAdmin(projectId, actor);

    let sprint: Sprint | undefined;
    if (opts.sprintId) {
      sprint = this.team.getSprint(opts.sprintId);
      if (!sprint || sprint.projectId !== projectId) {
        throw new SprintError(404, "sprint no encontrado");
      }
      if (sprint.status !== "active") {
        throw new SprintError(409, `el sprint ${sprint.tag} ya está cerrado`);
      }
    } else {
      sprint = this.team.getActiveSprint(projectId);
      if (!sprint) throw new SprintError(409, "no hay ningún sprint activo que cerrar");
    }

    const repo = project.workspacePath;
    const defaultBranch = project.defaultBranch || "main";
    const sprintBranch = sprint.branch;
    const activeBranch = currentBranchAt(repo);
    if (activeBranch !== defaultBranch) {
      throw new SprintError(
        409,
        `el repo principal debe estar en «${defaultBranch}» para cerrar el sprint (está en «${activeBranch || "?"}»)`,
      );
    }
    const dirty = dirtyFiles(repo);
    if (dirty.length) {
      throw new SprintError(
        409,
        `el repo principal tiene cambios sin commitear: ${dirty.slice(0, 10).join(", ")}`,
      );
    }
    if (!branchExists(repo, sprintBranch)) {
      throw new SprintError(409, `la rama de sprint «${sprintBranch}» no existe en el repo`);
    }

    // Nada de trabajo vivo del sprint: tareas abiertas sobre su rama y MRs activos.
    const activeTasks = this.sessions
      .listByProject(projectId)
      .filter(
        (s) =>
          ["open", "running", "review"].includes(s.status ?? "open") &&
          s.baseBranch === sprintBranch,
      );
    if (activeTasks.length) {
      const names = activeTasks.map((s) => `«${s.title}» (${s.id})`).join(", ");
      throw new SprintError(
        409,
        `hay tareas activas sobre la rama de sprint: ${names}; ciérralas o descártalas antes de consolidar`,
      );
    }
    const pendingMerges = this.team
      .listMergeRequests(projectId)
      .filter(
        (mr) =>
          mr.status === "queued" ||
          mr.status === "checking" ||
          (mr.targetBranch === sprintBranch &&
            ["open", "conflict"].includes(mr.status)),
      );
    if (pendingMerges.length) {
      const names = pendingMerges.map((mr) => `${mr.id} (${mr.status})`).join(", ");
      throw new SprintError(
        409,
        `hay merges pendientes para el sprint: ${names}; resuélvelos antes de consolidar`,
      );
    }

    // 1. `.github/CODEOWNERS` derivado del manifiesto, commiteado en la rama de sprint.
    const manifest = readProjectManifest(repo).manifest;
    const codeowners = buildCodeowners(manifest);
    const workRoot = path.join(repo, ".fragua", "sprints", project.id, sprint.id);
    const codeownersDir = path.join(workRoot, "codeowners");
    let codeownersCommit = sprint.codeownersCommit;
    try {
      removeWorktree(repo, codeownersDir);
      rmSync(codeownersDir, { recursive: true, force: true });
      createBranchWorktree(repo, codeownersDir, sprintBranch);
      try {
        const file = path.join(codeownersDir, ".github", "CODEOWNERS");
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, codeowners, "utf8");
        const snap = commitAllInWorktree({
          worktreePath: codeownersDir,
          message: "chore(sprint): generar .github/CODEOWNERS",
          authorName: actor.name,
          authorEmail: actor.email,
        });
        codeownersCommit = snap.hash ?? revParse(repo, sprintBranch) ?? null;
      } finally {
        removeWorktree(repo, codeownersDir);
        rmSync(codeownersDir, { recursive: true, force: true });
      }
    } catch (err) {
      throw new SprintError(
        409,
        `no se pudo generar ${CODEOWNERS_PATH}: ${(err as Error).message}`,
      );
    }

    // 2. Merge `--no-ff` de la rama de sprint a la rama principal.
    const mergeDir = path.join(workRoot, "merge");
    const mergeMsg = `merge: ${sprint.tag} - ${sprint.name} (${sprintBranch} -> ${defaultBranch})`;
    let mergeCommit: string;
    try {
      removeWorktree(repo, mergeDir);
      rmSync(mergeDir, { recursive: true, force: true });
      createDetachedWorktree(repo, mergeDir, defaultBranch);
    } catch (err) {
      throw new SprintError(502, `no se pudo preparar la consolidación: ${(err as Error).message}`);
    }
    try {
      const mergeRes = mergeBranchInto({
        repo: mergeDir,
        branch: sprintBranch,
        message: mergeMsg,
        noCommit: true,
      });
      if (!mergeRes.ok) {
        const files = unmergedFiles(mergeDir);
        if (mergeInProgress(mergeDir)) abortMerge(mergeDir);
        this.team.audit({
          projectId,
          userId: actor.id,
          sessionId: null,
          action: "sprint.conflict",
          detail: { sprintId: sprint.id, tag: sprint.tag, sprintBranch, targetBranch: defaultBranch, files },
        });
        throw new SprintError(
          409,
          files.length
            ? `conflicto al consolidar el sprint (${sprintBranch} -> ${defaultBranch}): ${files.join(", ")}`
            : `git merge falló: ${(mergeRes.stderr || mergeRes.stdout || "error").trim().slice(0, 400)}`,
        );
      }
      if (mergeInProgress(mergeDir)) {
        const commitRes = commitMergeInWorktree(mergeDir, mergeMsg);
        if (!commitRes.ok) {
          throw new SprintError(
            502,
            `no se pudo crear el commit de consolidación: ${(commitRes.stderr || commitRes.stdout || "error").trim().slice(0, 400)}`,
          );
        }
        const hash = revParse(mergeDir, "HEAD");
        if (!hash) throw new SprintError(502, "no se pudo leer el commit de consolidación");
        const reset = resetHard(repo, hash);
        if (!reset.ok) {
          throw new SprintError(
            502,
            `no se pudo avanzar «${defaultBranch}»: ${(reset.stderr || reset.stdout || "error").trim().slice(0, 400)}`,
          );
        }
        mergeCommit = hash;
      } else {
        // La rama de sprint ya estaba contenida en la principal: se etiqueta su HEAD.
        const head = revParse(mergeDir, "HEAD");
        if (!head) throw new SprintError(502, "no se pudo leer HEAD de la rama principal");
        mergeCommit = head;
      }
    } finally {
      removeWorktree(repo, mergeDir);
      rmSync(mergeDir, { recursive: true, force: true });
    }

    // 3. Tag anotado `sprint-NN` sobre el commit de consolidación.
    if (!tagExists(repo, sprint.tag)) {
      const tagRes = createTag(
        repo,
        sprint.tag,
        mergeCommit,
        `${sprint.tag}: ${sprint.name}`,
      );
      if (!tagRes.ok) {
        throw new SprintError(
          502,
          `no se pudo crear el tag «${sprint.tag}»: ${(tagRes.stderr || tagRes.stdout || "error").trim().slice(0, 400)}`,
        );
      }
    } else if (revParse(repo, `refs/tags/${sprint.tag}`) !== mergeCommit) {
      throw new SprintError(
        409,
        `el tag «${sprint.tag}» ya existe y apunta a otro commit; usa otro sprint`,
      );
    }

    // 4. Backup del sprint ya consolidado (bundle con main, rama sprint y tag).
    const backupDir = path.join(this.backupRoot, project.id);
    mkdirSync(backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupPath = path.join(backupDir, `${sprint.tag}-${stamp}.bundle`);
    const bundle = createBundle(repo, backupPath);
    if (!bundle.ok) {
      throw new SprintError(
        502,
        `no se pudo crear el backup del sprint: ${(bundle.stderr || bundle.stdout || "error").trim().slice(0, 400)}`,
      );
    }
    this.team.audit({
      projectId,
      userId: actor.id,
      sessionId: null,
      action: "sprint.backup",
      detail: { sprintId: sprint.id, tag: sprint.tag, backupPath, mergeCommit },
    });

    // 5. Cierre registrado + auditoría.
    const closedAt = new Date().toISOString();
    const patch: SprintPatch = {
      status: "closed",
      closedBy: actor.id,
      closedAt,
      mergeCommit,
      backupPath,
      ...(codeownersCommit ? { codeownersCommit } : {}),
    };
    const closed = this.team.updateSprint(sprint.id, patch);
    this.team.audit({
      projectId,
      userId: actor.id,
      sessionId: null,
      action: "sprint.close",
      detail: {
        sprintId: closed.id,
        number: closed.number,
        name: closed.name,
        tag: closed.tag,
        branch: sprintBranch,
        targetBranch: defaultBranch,
        mergeCommit,
        backupPath,
        codeowners: {
          path: CODEOWNERS_PATH,
          commit: codeownersCommit,
          domains: Object.keys(manifest.domains).sort(),
        },
      },
    });
    return {
      sprint: this.view(closed, project),
      codeowners,
      backupPath,
    };
  }

  // --- Remoto --------------------------------------------------------------

  setRemote(projectId: string, actor: TeamUser, raw: unknown): string | null {
    this.requireProject(projectId);
    this.requireAdmin(projectId, actor);
    let next: string | null = null;
    if (raw !== null && raw !== undefined) {
      if (typeof raw !== "string") {
        throw new SprintError(400, "«url» debe ser un string o null");
      }
      if (raw.trim()) next = normalizeRemoteUrl(raw);
    }
    this.team.setProjectRemote(projectId, next);
    this.team.audit({
      projectId,
      userId: actor.id,
      sessionId: null,
      action: "sprint.remote",
      detail: { remoteUrl: next },
    });
    return next;
  }

  // --- Push por etapas -----------------------------------------------------

  push(
    projectId: string,
    actor: TeamUser,
    opts: { sprintId?: string } = {},
  ): SprintPushResult {
    const project = this.requireProject(projectId);
    this.requireAdmin(projectId, actor);
    if (!project.remoteUrl) {
      throw new SprintError(
        409,
        "el proyecto no tiene remoto configurado; guarda primero la URL del repositorio de GitHub",
      );
    }
    const remoteUrl = normalizeRemoteUrl(project.remoteUrl);

    let sprint: Sprint | undefined;
    if (opts.sprintId) {
      sprint = this.team.getSprint(opts.sprintId);
      if (!sprint || sprint.projectId !== projectId) {
        throw new SprintError(404, "sprint no encontrado");
      }
    } else {
      sprint = this.team.listSprints(projectId).find((s) => s.status === "closed");
    }
    if (!sprint) {
      throw new SprintError(409, "no hay ningún sprint cerrado para publicar");
    }
    if (sprint.status !== "closed") {
      throw new SprintError(409, `el sprint ${sprint.tag} aún está activo; ciérralo antes de publicar`);
    }

    const defaultBranch = project.defaultBranch || "main";
    const token = githubToken();
    const state = pushStateFromJson(sprint.pushStatus);
    const skipped: SprintPushStageName[] = [];
    const auditStage = (
      stage: SprintPushStageName,
      ref: string,
      ok: boolean,
      error: string | null,
    ) => {
      this.team.audit({
        projectId,
        userId: actor.id,
        sessionId: null,
        action: "sprint.push",
        detail: { sprintId: sprint!.id, tag: sprint!.tag, stage, ref, ok, ...(error ? { error } : {}) },
      });
    };

    for (const stage of SPRINT_PUSH_STAGES) {
      if (state[stage]?.status === "ok") {
        skipped.push(stage);
        continue;
      }
      const ref = this.stageRef(stage, sprint, defaultBranch);

      // La ref local debe existir antes de intentar publicarla.
      const localExists =
        stage === "tag"
          ? Boolean(revParse(project.workspacePath, ref))
          : branchExists(project.workspacePath, stage === "main" ? defaultBranch : sprint.branch);
      if (!localExists) {
        const error = `la ref local ${ref} no existe; no se puede publicar la etapa «${stage}»`;
        state[stage] = { status: "error", at: new Date().toISOString(), error };
        const persisted = this.team.updateSprint(sprint.id, {
          pushStatus: JSON.stringify(state),
        });
        auditStage(stage, ref, false, error);
        return {
          ok: false,
          sprint: this.view(persisted, project),
          failedStage: stage,
          error,
          skipped,
        };
      }

      const env: NodeJS.ProcessEnv = { ...withoutCredentials(), GIT_TERMINAL_PROMPT: "0" };
      if (/^https?:\/\//i.test(remoteUrl) && token) {
        env.GIT_CONFIG_COUNT = "1";
        env.GIT_CONFIG_KEY_0 = "http.extraHeader";
        env.GIT_CONFIG_VALUE_0 = `Authorization: Bearer ${token}`;
      }
      const res = gitExec(
        project.workspacePath,
        ["push", "--porcelain", remoteUrl, `${ref}:${ref}`],
        { env, timeoutMs: 120_000 },
      );
      if (res.ok) {
        state[stage] = { status: "ok", at: new Date().toISOString(), error: null };
        const persisted = this.team.updateSprint(sprint.id, {
          pushStatus: JSON.stringify(state),
        });
        auditStage(stage, ref, true, null);
        sprint = persisted;
        continue;
      }
      const error = capText(
        redact((res.stderr || res.stdout || "git push falló").trim(), token) || "git push falló",
        1000,
      );
      state[stage] = { status: "error", at: new Date().toISOString(), error };
      const persisted = this.team.updateSprint(sprint.id, {
        pushStatus: JSON.stringify(state),
      });
      auditStage(stage, ref, false, error);
      return {
        ok: false,
        sprint: this.view(persisted, project),
        failedStage: stage,
        error,
        skipped,
      };
    }

    return {
      ok: true,
      sprint: this.view(sprint, project),
      failedStage: null,
      error: null,
      skipped,
    };
  }
}
