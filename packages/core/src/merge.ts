import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import type {
  MergeApproval,
  MergeDecision,
  MergeRequest,
  MergeRequestPatch,
  MergeStatus,
  Project,
  TeamStore,
  TeamUser,
} from "./team.js";
import type { Session, SessionStore } from "./session.js";
import {
  DEFAULT_MANIFEST,
  readProjectManifest,
  requiredCapabilitiesForPaths,
  type ProjectManifest,
  type RequiredCapability,
} from "./manifest.js";
import {
  abortMerge,
  branchExists,
  commitAllInWorktree,
  commitMergeInWorktree,
  createDetachedWorktree,
  currentBranchAt,
  diffNumStat,
  diffText,
  dirtyFiles,
  ensureFraguaExcluded,
  gitExec,
  mergeBranchInto,
  mergeInProgress,
  removeTaskWorktree,
  removeWorktree,
  resetHard,
  unresolvedConflictFiles,
  unmergedFiles,
  type GitDiffStat,
} from "./worktree.js";

/** Error de negocio del merge queue (status HTTP sugerido). */
export class MergeError extends Error {
  constructor(
    public readonly status: 400 | 403 | 404 | 409,
    message: string,
  ) {
    super(message);
    this.name = "MergeError";
  }
}

export interface MergeCheck {
  name: string;
  cmd: string;
}

export type MergeDiffStat = GitDiffStat;

export interface MergeApprovalView extends MergeApproval {
  userName: string | null;
}

/** Aprobación extra que exige el manifiesto para rutas sensibles. */
export interface MergeRequirement extends RequiredCapability {
  /** Usuarios cuya aprobación (four eyes) satisface la capacidad. */
  satisfiedBy: string[];
}

export interface MergeView extends Omit<MergeRequest, "diffStat" | "conflictFiles"> {
  diffStat: MergeDiffStat | null;
  conflictFiles: string[];
  approvals: MergeApprovalView[];
  requiredApprovals: MergeRequirement[];
  title: string | null;
  authorName: string | null;
}

export interface MergeDiffResult {
  merge: MergeView;
  diff: string;
  truncated: boolean;
  files: MergeDiffStat["files"];
  diffStat: MergeDiffStat;
}

export interface MergeServiceOptions {
  /** `null` = auto (manifiesto / scripts de package.json); `[]` = sin checks. */
  checksOverride?: MergeCheck[] | null;
  checkTimeoutMs?: number;
}

const MAX_CHECK_OUTPUT = 50_000;
const MAX_STORED_CHECK_OUTPUT = 30_000;

function capText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 20)}\n… (recortado)`;
}

function parseStringArray(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === "string");
  } catch {
    return [];
  }
}

function parseProjectManifest(team: TeamStore, projectId: string): ProjectManifest {
  const project = team.getProject(projectId);
  if (!project) return DEFAULT_MANIFEST;
  return readProjectManifest(project.workspacePath).manifest;
}

function parseDiffStat(raw: string | null): MergeDiffStat | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<MergeDiffStat>;
    if (!parsed || !Array.isArray(parsed.files)) return null;
    const files = parsed.files.filter(
      (f): f is MergeDiffStat["files"][number] =>
        Boolean(f) &&
        typeof f === "object" &&
        typeof (f as { path?: unknown }).path === "string",
    );
    return {
      files: files.map((f) => ({
        path: f.path,
        additions: Number(f.additions) || 0,
        deletions: Number(f.deletions) || 0,
      })),
      fileCount: files.length,
      additions: files.reduce((n, f) => n + (Number(f.additions) || 0), 0),
      deletions: files.reduce((n, f) => n + (Number(f.deletions) || 0), 0),
    };
  } catch {
    return null;
  }
}

function parseManifestCheck(item: unknown, index: number): MergeCheck {
  if (typeof item === "string") {
    const cmd = item.trim();
    if (!cmd) throw new Error(`checks[${index}] está vacío`);
    return { name: `check-${index + 1}`, cmd };
  }
  if (item && typeof item === "object" && !Array.isArray(item)) {
    const obj = item as { name?: unknown; cmd?: unknown };
    if (typeof obj.cmd !== "string" || !obj.cmd.trim()) {
      throw new Error(`checks[${index}].cmd debe ser un comando no vacío`);
    }
    return {
      name: typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : `check-${index + 1}`,
      cmd: obj.cmd.trim(),
    };
  }
  throw new Error(`checks[${index}] inválido`);
}

interface CheckResult {
  ok: boolean;
  output: string;
  code: number | null;
  timedOut: boolean;
}

function runCheckCommand(check: MergeCheck, cwd: string, timeoutMs: number): Promise<CheckResult> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) {
      if (/^(GITHUB_TOKEN|GH_TOKEN|GITHUB_PAT|GH_ENTERPRISE_TOKEN|NPM_TOKEN)$/i.test(key)) {
        delete env[key];
      }
    }
    let child: ChildProcess;
    try {
      child = spawn(check.cmd, { cwd, shell: true, windowsHide: true, env });
    } catch (err) {
      resolve({
        ok: false,
        output: `[${check.name}] $ ${check.cmd}\n[error] ${(err as Error).message}`,
        code: null,
        timedOut: false,
      });
      return;
    }
    let stdout = "";
    let stderr = "";
    let done = false;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (code: number | null, error?: Error) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      const parts = [`[${check.name}] $ ${check.cmd}`];
      if (stdout.trim()) parts.push(stdout.trimEnd());
      if (stderr.trim()) parts.push(stderr.trimEnd());
      if (error) parts.push(`[error] ${error.message}`);
      parts.push(timedOut ? `[exit timeout ${timeoutMs} ms]` : `[exit ${code ?? "?"}]`);
      resolve({
        ok: code === 0 && !timedOut && !error,
        output: parts.join("\n"),
        code,
        timedOut,
      });
    };

    const killTree = () => {
      if (!child.pid) return;
      if (process.platform === "win32") {
        spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
      } else {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = capText(stdout + chunk.toString("utf8"), MAX_CHECK_OUTPUT);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = capText(stderr + chunk.toString("utf8"), MAX_CHECK_OUTPUT);
    });
    child.on("error", (err) => finish(null, err));
    child.on("close", (code) => finish(code));
    timer = setTimeout(() => {
      timedOut = true;
      killTree();
      // Si el proceso ignora la señal, no dejamos colgada la cola.
      setTimeout(() => finish(null), 1500);
    }, timeoutMs);
    (child as ChildProcess).unref?.();
  });
}

/**
 * Merge queue por proyecto (F2.3): token ring con lock en memoria, MRs en
 * SQLite, aprobaciones four-eyes, merge `--no-ff` aislado en un worktree
 * temporal con checks antes de confirmar, detección de conflictos con
 * resolución en el worktree de la tarea y auditoría en `audit_log`.
 */
export class MergeService {
  private readonly checksOverride: MergeCheck[] | null;
  private readonly checkTimeoutMs: number;
  private readonly processing = new Map<string, Promise<void>>();

  constructor(
    private readonly team: TeamStore,
    private readonly sessions: SessionStore,
    opts: MergeServiceOptions = {},
  ) {
    this.checksOverride = opts.checksOverride ?? null;
    this.checkTimeoutMs = opts.checkTimeoutMs ?? 120_000;
  }

  // --- Lectura -------------------------------------------------------------

  private mergeView(mr: MergeRequest): MergeView {
    const session = this.sessions.get(mr.sessionId);
    const author = this.team.getUser(mr.authorId);
    const approvals: MergeApprovalView[] = this.team
      .listMergeApprovals(mr.id)
      .map((approval) => ({
        ...approval,
        userName: this.team.getUser(approval.userId)?.name ?? null,
      }));
    const stat = parseDiffStat(mr.diffStat);
    const required = this.requirementsFor(parseProjectManifest(this.team, mr.projectId), mr, approvals);
    return {
      ...mr,
      diffStat: stat,
      conflictFiles: parseStringArray(mr.conflictFiles),
      approvals,
      requiredApprovals: required,
      title: session?.title ?? null,
      authorName: author?.name ?? null,
    };
  }

  /** Requisitos de aprobación por rutas sensibles del manifiesto. */
  private requirementsFor(
    manifest: ReturnType<typeof parseProjectManifest>,
    mr: MergeRequest,
    approvals: { userId: string; decision: MergeDecision }[],
  ): MergeRequirement[] {
    const files = parseDiffStat(mr.diffStat)?.files.map((f) => f.path) ?? [];
    if (!files.length || !manifest.sensitive.length) return [];
    const requirements = requiredCapabilitiesForPaths(manifest, files);
    return requirements.map((req) => {
      const satisfiedBy = approvals
        .filter(
          (a) =>
            a.decision === "approve" &&
            a.userId !== mr.authorId &&
            this.userHasCapability(mr.projectId, a.userId, req.capability),
        )
        .map((a) => a.userId);
      return { ...req, satisfiedBy };
    });
  }

  list(projectId: string): MergeView[] {
    return this.team.listMergeRequests(projectId).map((mr) => this.mergeView(mr));
  }

  get(projectId: string, mergeId: string): MergeView | undefined {
    const mr = this.team.getMergeRequest(mergeId);
    if (!mr || mr.projectId !== projectId) return undefined;
    return this.mergeView(mr);
  }

  diff(projectId: string, mergeId: string): MergeDiffResult {
    const project = this.requireProject(projectId);
    const mr = this.team.getMergeRequest(mergeId);
    if (!mr || mr.projectId !== projectId) {
      throw new MergeError(404, "merge request no encontrado");
    }
    try {
      const stat = diffNumStat(project.workspacePath, mr.targetBranch, mr.sourceBranch);
      const { diff, truncated } = diffText(
        project.workspacePath,
        mr.targetBranch,
        mr.sourceBranch,
      );
      return {
        merge: this.mergeView(mr),
        diff,
        truncated,
        files: stat.files,
        diffStat: stat,
      };
    } catch (err) {
      throw new MergeError(409, (err as Error).message);
    }
  }

  // --- Permisos ------------------------------------------------------------

  private requireProject(projectId: string): Project {
    const project = this.team.getProject(projectId);
    if (!project) throw new MergeError(404, "proyecto no encontrado");
    return project;
  }

  private requireMembership(projectId: string, actor: TeamUser): void {
    if (!this.team.getMembership(projectId, actor.id)) {
      throw new MergeError(403, "sin acceso al proyecto");
    }
  }

  private canAdmin(projectId: string, actor: TeamUser): boolean {
    const membership = this.team.getMembership(projectId, actor.id);
    return (
      actor.serverRole === "owner" ||
      actor.serverRole === "admin" ||
      membership?.role === "owner" ||
      membership?.role === "admin"
    );
  }

  /** ¿El miembro tiene la capacidad, o es owner/admin del servidor/proyecto? */
  private userHasCapability(projectId: string, userId: string, capability: string): boolean {
    const user = this.team.getUser(userId);
    if (!user) return false;
    if (user.serverRole === "owner" || user.serverRole === "admin") return true;
    const membership = this.team.getMembership(projectId, userId);
    if (!membership) return false;
    return (
      membership.role === "owner" ||
      membership.role === "admin" ||
      membership.capabilities.includes(capability)
    );
  }

  // --- Abrir revisión ------------------------------------------------------

  open(projectId: string, sessionId: string, actor: TeamUser): MergeView {
    const project = this.requireProject(projectId);
    this.requireMembership(projectId, actor);
    const session = this.sessions.get(sessionId);
    if (!session || session.projectId !== projectId) {
      throw new MergeError(404, "tarea no encontrada en el proyecto");
    }
    if (session.ownerId !== actor.id && !this.canAdmin(projectId, actor)) {
      throw new MergeError(403, "solo el autor de la tarea o un admin puede abrir la revisión");
    }
    const existing = this.team
      .listMergeRequestsForSession(sessionId)
      .find((mr) => mr.status !== "merged");
    if (existing) {
      throw new MergeError(
        409,
        `esta tarea ya tiene un merge request (${existing.id}, ${existing.status}); reutilízalo o cancélalo`,
      );
    }
    if (!session.branch || !session.worktreePath || !existsSync(session.worktreePath)) {
      throw new MergeError(400, "la tarea no tiene worktree/rama de proyecto");
    }

    // Snapshot de cambios sin commitear en la rama de la tarea.
    try {
      const snap = commitAllInWorktree({
        worktreePath: session.worktreePath,
        message: `chore(task): snapshot de ${session.title} (${session.id})`,
      });
      if (snap.unmerged.length) {
        throw new MergeError(
          409,
          `la tarea tiene conflictos sin resolver: ${snap.unmerged.join(", ")}`,
        );
      }
    } catch (err) {
      if (err instanceof MergeError) throw err;
      throw new MergeError(409, `no se pudo preparar la rama de la tarea: ${(err as Error).message}`);
    }

    const targetBranch = session.baseBranch || project.defaultBranch || "main";
    if (!branchExists(project.workspacePath, targetBranch)) {
      throw new MergeError(409, `la rama base «${targetBranch}» no existe en el repo del proyecto`);
    }
    if (!branchExists(project.workspacePath, session.branch)) {
      throw new MergeError(409, `la rama de la tarea «${session.branch}» no existe`);
    }

    let stat: MergeDiffStat;
    try {
      stat = diffNumStat(project.workspacePath, targetBranch, session.branch);
    } catch (err) {
      throw new MergeError(409, `no se pudo calcular el diff: ${(err as Error).message}`);
    }
    if (stat.fileCount === 0) {
      throw new MergeError(400, `la tarea no tiene cambios respecto a «${targetBranch}»`);
    }

    const mr = this.team.createMergeRequest({
      projectId,
      sessionId,
      authorId: session.ownerId ?? actor.id,
      sourceBranch: session.branch,
      targetBranch,
      diffStat: JSON.stringify(stat),
    });
    this.sessions.update(sessionId, { status: "review" });
    this.team.audit({
      projectId,
      userId: actor.id,
      sessionId,
      action: "merge.open",
      detail: {
        mergeId: mr.id,
        sourceBranch: mr.sourceBranch,
        targetBranch: mr.targetBranch,
        fileCount: stat.fileCount,
        additions: stat.additions,
        deletions: stat.deletions,
      },
    });
    return this.mergeView(mr);
  }

  // --- Aprobaciones (four eyes) -------------------------------------------

  decide(projectId: string, mergeId: string, actor: TeamUser, approve: boolean): MergeView {
    this.requireProject(projectId);
    this.requireMembership(projectId, actor);
    const mr = this.team.getMergeRequest(mergeId);
    if (!mr || mr.projectId !== projectId) {
      throw new MergeError(404, "merge request no encontrado");
    }
    if (mr.status === "merged") throw new MergeError(409, "el merge ya fue integrado");
    if (mr.status === "checking") {
      throw new MergeError(409, "el merge se está procesando; espera a que termine");
    }
    if (mr.authorId === actor.id) {
      throw new MergeError(403, "four eyes: el autor no puede aprobar ni rechazar su propio merge");
    }

    const decision: MergeDecision = approve ? "approve" : "reject";
    this.team.setMergeApproval(mr.id, actor.id, decision);
    const approvals = this.team.listMergeApprovals(mr.id);
    const rejects = approvals.filter((a) => a.decision === "reject");

    const patch: MergeRequestPatch = {};
    if (!approve) {
      patch.status = "rejected";
      patch.queuedAt = null;
      patch.lastError = `rechazado por ${actor.name}`;
    } else if (mr.status === "rejected" && rejects.length === 0) {
      patch.status = "open";
      patch.lastError = null;
      patch.queuedAt = null;
    }
    if (Object.keys(patch).length) this.team.updateMergeRequest(mr.id, patch);
    this.team.audit({
      projectId,
      userId: actor.id,
      sessionId: mr.sessionId,
      action: approve ? "merge.approve" : "merge.reject",
      detail: {
        mergeId: mr.id,
        decision,
        sourceBranch: mr.sourceBranch,
        targetBranch: mr.targetBranch,
      },
    });
    return this.get(projectId, mr.id)!;
  }

  cancel(projectId: string, mergeId: string, actor: TeamUser): MergeView {
    this.requireProject(projectId);
    this.requireMembership(projectId, actor);
    const mr = this.team.getMergeRequest(mergeId);
    if (!mr || mr.projectId !== projectId) {
      throw new MergeError(404, "merge request no encontrado");
    }
    if (mr.status === "merged") throw new MergeError(409, "el merge ya fue integrado");
    if (mr.status === "checking") {
      throw new MergeError(409, "el merge se está procesando; espera a que termine");
    }
    if (mr.authorId !== actor.id && !this.canAdmin(projectId, actor)) {
      throw new MergeError(403, "solo el autor o un admin pueden cancelar el merge");
    }
    this.team.updateMergeRequest(mr.id, {
      status: "rejected",
      queuedAt: null,
      lastError: `cancelado por ${actor.name}`,
    });
    const session = this.sessions.get(mr.sessionId);
    if (session?.status === "review") {
      this.sessions.update(session.id, { status: "open" });
    }
    this.team.audit({
      projectId,
      userId: actor.id,
      sessionId: mr.sessionId,
      action: "merge.cancel",
      detail: { mergeId: mr.id, sourceBranch: mr.sourceBranch, targetBranch: mr.targetBranch },
    });
    return this.get(projectId, mr.id)!;
  }

  // --- Cola ----------------------------------------------------------------

  enqueue(projectId: string, mergeId: string, actor: TeamUser): MergeView {
    const project = this.requireProject(projectId);
    this.requireMembership(projectId, actor);
    if (!this.userHasCapability(projectId, actor.id, "approve:merge")) {
      throw new MergeError(
        403,
        "solo un owner/admin del proyecto o alguien con la capacidad approve:merge puede encolar un merge",
      );
    }
    const mr = this.team.getMergeRequest(mergeId);
    if (!mr || mr.projectId !== projectId) {
      throw new MergeError(404, "merge request no encontrado");
    }
    if (mr.status === "merged") throw new MergeError(409, "el merge ya fue integrado");
    if (mr.status === "checking") throw new MergeError(409, "el merge ya se está procesando");
    if (mr.status === "queued") throw new MergeError(409, "el merge ya está en cola");

    const approvals = this.team.listMergeApprovals(mr.id);
    const rejects = approvals.filter((a) => a.decision === "reject");
    if (rejects.length) {
      const names = rejects.map(
        (a) => this.team.getUser(a.userId)?.name ?? a.userId,
      );
      throw new MergeError(
        409,
        `hay un rechazo activo (${names.join(", ")}); pide al revisor que lo retire`,
      );
    }
    const approvalsFromOthers = approvals.filter(
      (a) => a.decision === "approve" && a.userId !== mr.authorId,
    );
    if (!approvalsFromOthers.length) {
      throw new MergeError(
        400,
        "el merge necesita al menos una aprobación de otro miembro (four eyes)",
      );
    }
    const manifest = readProjectManifest(project.workspacePath).manifest;
    const required = this.requirementsFor(manifest, mr, approvals);
    const missing = required.filter((req) => req.satisfiedBy.length === 0);
    if (missing.length) {
      const parts = missing.map(
        (req) => `${req.capability} (${req.files.slice(0, 4).join(", ")})`,
      );
      throw new MergeError(
        400,
        `faltan aprobaciones de rutas sensibles: ${parts.join("; ")}`,
      );
    }
    const session = this.sessions.get(mr.sessionId);
    if (!session?.worktreePath || !existsSync(session.worktreePath)) {
      throw new MergeError(409, "el worktree de la tarea no existe");
    }
    const unresolved = unresolvedConflictFiles(session.worktreePath);
    if (unresolved.length) {
      throw new MergeError(
        409,
        `quedan conflictos sin resolver en el worktree: ${unresolved.join(", ")}`,
      );
    }

    const now = new Date().toISOString();
    const patch: MergeRequestPatch = {
      status: "queued",
      queuedAt: now,
      lastError: null,
      conflictFiles: null,
      checkOutput: null,
    };
    try {
      patch.diffStat = JSON.stringify(
        diffNumStat(project.workspacePath, mr.targetBranch, mr.sourceBranch),
      );
    } catch {
      // se conserva el diff stat anterior si git no puede calcularlo ahora
    }
    this.team.updateMergeRequest(mr.id, patch);
    this.team.audit({
      projectId,
      userId: actor.id,
      sessionId: mr.sessionId,
      action: "merge.queued",
      detail: {
        mergeId: mr.id,
        sourceBranch: mr.sourceBranch,
        targetBranch: mr.targetBranch,
        approvals: approvalsFromOthers.map((a) => a.userId),
      },
    });
    const view = this.get(projectId, mr.id)!;
    this.kick(projectId);
    return view;
  }

  /** Arranca (si no está ya) el drenaje secuencial de la cola del proyecto. */
  kick(projectId: string): void {
    if (this.processing.has(projectId)) return;
    let failed = false;
    const task = this.drain(projectId)
      .catch((err) => {
        failed = true;
        console.error(`[merge] cola de ${projectId}:`, err);
      })
      .finally(() => {
        this.processing.delete(projectId);
        if (!failed && this.team.nextQueuedMerge(projectId)) this.kick(projectId);
      });
    this.processing.set(projectId, task);
  }

  private async drain(projectId: string): Promise<void> {
    while (true) {
      const next = this.team.nextQueuedMerge(projectId);
      if (!next) return;
      await this.process(projectId, next);
    }
  }

  // --- Checks --------------------------------------------------------------

  private resolveChecks(dir: string): MergeCheck[] {
    if (this.checksOverride !== null) return this.checksOverride;

    const manifestPath = path.join(dir, "fragua.project.json");
    if (existsSync(manifestPath)) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
      } catch (err) {
        throw new Error(`fragua.project.json inválido: ${(err as Error).message}`);
      }
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        Object.prototype.hasOwnProperty.call(parsed, "checks")
      ) {
        const raw = (parsed as Record<string, unknown>).checks;
        if (!Array.isArray(raw)) {
          throw new Error("fragua.project.json: `checks` debe ser una lista");
        }
        return raw.map((item, index) => parseManifestCheck(item, index));
      }
    }

    const pkgPath = path.join(dir, "package.json");
    if (existsSync(pkgPath)) {
      let pkg: { scripts?: Record<string, unknown> };
      try {
        pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
          scripts?: Record<string, unknown>;
        };
      } catch (err) {
        throw new Error(`package.json inválido: ${(err as Error).message}`);
      }
      const scripts = pkg.scripts ?? {};
      const out: MergeCheck[] = [];
      if (typeof scripts.typecheck === "string") {
        out.push({ name: "typecheck", cmd: "npm run typecheck" });
      }
      if (typeof scripts.smoke === "string") {
        out.push({ name: "smoke", cmd: "npm run smoke" });
      }
      if (typeof scripts.test === "string") {
        out.push({ name: "test", cmd: "npm test" });
      }
      return out;
    }
    return [];
  }

  // --- Procesamiento (un merge a la vez por proyecto) ----------------------

  private async process(projectId: string, queued: MergeRequest): Promise<void> {
    const project = this.team.getProject(projectId);
    if (!project) return;
    const initial = this.team.getMergeRequest(queued.id);
    if (!initial || initial.status !== "queued") return;

    const current = this.team.updateMergeRequest(initial.id, {
      status: "checking",
      lastError: null,
      conflictFiles: null,
      checkOutput: null,
    });
    const session = this.sessions.get(current.sessionId);
    const audit = (action: string, detail: Record<string, unknown>) =>
      this.team.audit({
        projectId,
        userId: current.authorId,
        sessionId: current.sessionId,
        action,
        detail,
      });

    audit("merge.checking", {
      mergeId: current.id,
      sourceBranch: current.sourceBranch,
      targetBranch: current.targetBranch,
    });

    const reject = (message: string, extra?: { checkOutput?: string | null }) => {
      this.team.updateMergeRequest(current.id, {
        status: "rejected",
        lastError: message,
        conflictFiles: null,
        ...(extra && "checkOutput" in extra ? { checkOutput: extra.checkOutput ?? null } : {}),
      });
      audit("merge.failed", { mergeId: current.id, reason: message });
    };

    try {
      if (!session?.worktreePath || !existsSync(session.worktreePath)) {
        reject("la tarea ya no existe o su worktree fue eliminado");
        return;
      }

      // 1. Snapshot de cambios del autor / conclusión de conflictos resueltos.
      let snap;
      try {
        snap = commitAllInWorktree({
          worktreePath: session.worktreePath,
          message: `chore(task): cambios antes del merge ${current.id} (${session.id})`,
        });
      } catch (err) {
        reject(`no se pudo preparar la rama de la tarea: ${(err as Error).message}`);
        return;
      }
      if (snap.unmerged.length) {
        this.team.updateMergeRequest(current.id, {
          status: "conflict",
          conflictFiles: JSON.stringify(snap.unmerged),
          lastError: `quedan conflictos sin resolver: ${snap.unmerged.join(", ")}`,
        });
        audit("merge.conflict", {
          mergeId: current.id,
          files: snap.unmerged,
          reason: "unresolved",
        });
        return;
      }

      // 2. Estado fresco del diff y del repo principal.
      let stat: MergeDiffStat;
      try {
        stat = diffNumStat(project.workspacePath, current.targetBranch, current.sourceBranch);
      } catch (err) {
        reject(`no se pudo calcular el diff: ${(err as Error).message}`);
        return;
      }
      this.team.updateMergeRequest(current.id, { diffStat: JSON.stringify(stat) });
      if (stat.fileCount === 0) {
        reject(`«${current.sourceBranch}» no tiene cambios respecto a «${current.targetBranch}»`);
        return;
      }

      ensureFraguaExcluded(project.workspacePath);
      const activeBranch = currentBranchAt(project.workspacePath);
      if (activeBranch !== current.targetBranch) {
        this.team.updateMergeRequest(current.id, {
          status: "conflict",
          lastError: `la rama de integración «${current.targetBranch}» no está activa en el repo del proyecto (rama actual: ${activeBranch || "detached"})`,
        });
        audit("merge.conflict", {
          mergeId: current.id,
          reason: "wrong_target_branch",
          activeBranch,
          targetBranch: current.targetBranch,
        });
        return;
      }
      const dirty = dirtyFiles(project.workspacePath);
      if (dirty.length) {
        this.team.updateMergeRequest(current.id, {
          status: "conflict",
          lastError: `el repo del proyecto tiene cambios sin commitear: ${dirty.slice(0, 10).join(", ")}`,
        });
        audit("merge.conflict", {
          mergeId: current.id,
          reason: "dirty_workspace",
          files: dirty.slice(0, 50),
        });
        return;
      }
      if (!branchExists(project.workspacePath, current.sourceBranch)) {
        reject(`la rama origen «${current.sourceBranch}» no existe`);
        return;
      }
      if (!branchExists(project.workspacePath, current.targetBranch)) {
        this.team.updateMergeRequest(current.id, {
          status: "conflict",
          lastError: `la rama base «${current.targetBranch}» no existe en el repo del proyecto`,
        });
        audit("merge.conflict", {
          mergeId: current.id,
          reason: "missing_target_branch",
          targetBranch: current.targetBranch,
        });
        return;
      }

      // 3. Merge aislado en un worktree temporal (detached en el target).
      const mergeDir = path.join(
        project.workspacePath,
        ".fragua",
        "merges",
        project.id,
        current.id,
      );
      try {
        removeWorktree(project.workspacePath, mergeDir);
        rmSync(mergeDir, { recursive: true, force: true });
        createDetachedWorktree(project.workspacePath, mergeDir, current.targetBranch);
      } catch (err) {
        reject(`no se pudo preparar el merge: ${(err as Error).message}`);
        return;
      }

      let tmpAlive = true;
      const cleanupTmp = () => {
        if (!tmpAlive) return;
        removeWorktree(project.workspacePath, mergeDir);
        rmSync(mergeDir, { recursive: true, force: true });
        tmpAlive = false;
      };

      try {
        const title = (session.title || current.id).replace(/[\r\n]+/g, " ").slice(0, 120);
        const mergeMsg = `merge: ${current.id} - ${title} (${current.sourceBranch} -> ${current.targetBranch})`;
        const mergeRes = mergeBranchInto({
          repo: mergeDir,
          branch: current.sourceBranch,
          message: mergeMsg,
          noCommit: true,
        });
        if (!mergeRes.ok) {
          const files = unmergedFiles(mergeDir);
          // `merge --abort` en el temporal: el repo y la rama base no se tocan.
          if (mergeInProgress(mergeDir)) abortMerge(mergeDir);
          cleanupTmp();
          if (!files.length) {
            reject(
              `git merge falló: ${(mergeRes.stderr || mergeRes.stdout || "error").trim().slice(0, 500)}`,
            );
            return;
          }
          // Dejar el conflicto en el worktree de la tarea para que el autor lo resuelva.
          let conflictFiles = files;
          try {
            const prep = mergeBranchInto({
              repo: session.worktreePath,
              branch: current.targetBranch,
              message: `merge: ${current.targetBranch} en ${session.id} (conflicto de ${current.id})`,
            });
            if (!prep.ok) {
              const prepFiles = unmergedFiles(session.worktreePath);
              if (prepFiles.length) conflictFiles = prepFiles;
            }
          } catch {
            // el worktree de la tarea se queda como estaba; se reintentará
          }
          this.team.updateMergeRequest(current.id, {
            status: "conflict",
            conflictFiles: JSON.stringify(conflictFiles),
            lastError: `conflicto al integrar en «${current.targetBranch}» (${conflictFiles.join(", ")}). Resuélvelo en el worktree de la tarea y vuelve a encolar.`,
            checkOutput: null,
          });
          audit("merge.conflict", {
            mergeId: current.id,
            files: conflictFiles,
            sourceBranch: current.sourceBranch,
            targetBranch: current.targetBranch,
          });
          return;
        }
        if (!mergeInProgress(mergeDir)) {
          cleanupTmp();
          reject(
            `«${current.sourceBranch}» no tiene cambios nuevos respecto a «${current.targetBranch}»`,
          );
          return;
        }

        // 4. Checks del proyecto antes de confirmar el merge.
        let checks: MergeCheck[];
        try {
          checks = this.resolveChecks(mergeDir);
        } catch (err) {
          cleanupTmp();
          const message = `checks inválidos: ${(err as Error).message}`;
          this.team.updateMergeRequest(current.id, {
            status: "rejected",
            lastError: message,
            checkOutput: null,
            conflictFiles: null,
          });
          audit("merge.checks_failed", { mergeId: current.id, error: message });
          return;
        }

        let checkOutput = "";
        let failedCheck: { name: string; code: number | null; timedOut: boolean } | null = null;
        for (const check of checks) {
          const result = await runCheckCommand(check, mergeDir, this.checkTimeoutMs);
          checkOutput = capText(
            `${checkOutput}${checkOutput ? "\n\n" : ""}${result.output}`,
            MAX_STORED_CHECK_OUTPUT,
          );
          if (!result.ok) {
            failedCheck = {
              name: check.name,
              code: result.code,
              timedOut: result.timedOut,
            };
            break;
          }
        }
        if (failedCheck) {
          cleanupTmp();
          this.team.updateMergeRequest(current.id, {
            status: "rejected",
            lastError: `checks fallidos: ${failedCheck.name}${failedCheck.timedOut ? " (timeout)" : ""}`,
            checkOutput,
            conflictFiles: null,
          });
          audit("merge.checks_failed", {
            mergeId: current.id,
            check: failedCheck.name,
            code: failedCheck.code,
            timedOut: failedCheck.timedOut,
            output: checkOutput.slice(-2000),
          });
          return;
        }

        // 5. Confirmar merge en el temporal y avanzar la rama de integración.
        if (!this.sessions.get(session.id)) {
          cleanupTmp();
          reject("la tarea fue eliminada durante el merge");
          return;
        }
        const commitRes = commitMergeInWorktree(mergeDir, mergeMsg);
        if (!commitRes.ok) {
          cleanupTmp();
          reject(
            `no se pudo crear el commit de merge: ${(commitRes.stderr || commitRes.stdout || "error").trim().slice(0, 500)}`,
          );
          return;
        }
        const headRes = gitExec(mergeDir, ["rev-parse", "HEAD"]);
        const commitHash = headRes.ok ? headRes.stdout.trim() : "";
        const reset = resetHard(project.workspacePath, commitHash || "HEAD");
        if (!reset.ok) {
          cleanupTmp();
          reject(
            `no se pudo actualizar «${current.targetBranch}»: ${(reset.stderr || reset.stdout || "error").trim().slice(0, 500)}`,
          );
          return;
        }
        cleanupTmp();

        const mergedAt = new Date().toISOString();
        this.team.updateMergeRequest(current.id, {
          status: "merged",
          mergedAt,
          checkOutput: checkOutput || null,
          lastError: null,
          conflictFiles: null,
        });
        this.sessions.update(session.id, { status: "merged" });
        const released = this.team.releaseClaimsForSession(session.id);
        if (released > 0) {
          audit("claim.release", { reason: "merged", count: released });
        }
        try {
          removeTaskWorktree({
            projectWorkspace: project.workspacePath,
            worktreePath: session.worktreePath,
            branch: session.branch,
          });
        } catch {
          // el merge ya está confirmado; la limpieza es best-effort
        }
        audit("merge.merged", {
          mergeId: current.id,
          sourceBranch: current.sourceBranch,
          targetBranch: current.targetBranch,
          commit: commitHash,
          sessionId: session.id,
          title,
          checks: checks.map((c) => c.name),
        });
      } finally {
        cleanupTmp();
      }
    } catch (err) {
      const message = (err as Error).message || "error desconocido";
      try {
        this.team.updateMergeRequest(current.id, {
          status: "rejected",
          lastError: `error interno: ${message}`,
          conflictFiles: null,
        });
      } catch {
        // ignore
      }
      audit("merge.error", { mergeId: current.id, error: message });
    }
  }
}
