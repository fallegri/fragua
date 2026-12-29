import type { Context, Hono } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import {
  buildTaskScope,
  isFullWriteScope,
  manifestHasDomains,
  newSessionId,
  normalizeClaimKey,
  normalizeSpecialties,
  parseScopeJson,
  readProjectManifest,
  removeTaskWorktree,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  signToken,
  verifyToken,
  writesOverlap,
  createTaskWorktree,
  ScopeError,
  type Mode,
  type ModelInfo,
  type Project,
  type ProjectMembership,
  type ProjectRole,
  type Scope,
  type ServerRole,
  type Session,
  type TeamUser,
} from "@fragua/core";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { FailureLimiter } from "../rate-limit.js";
import type { AppState } from "../state.js";

export type Env = { Variables: { user?: TeamUser } };
export type App = Hono<Env>;

export function createRouteContext(state: AppState) {
  // Freno a fuerza bruta en login y a intentos de invitación en registro.
  const loginLimiter = new FailureLimiter({
    windowMs: 10 * 60_000,
    max: 5,
    blockMs: 15 * 60_000,
  });
  const registerLimiter = new FailureLimiter({
    windowMs: 10 * 60_000,
    max: 10,
    blockMs: 15 * 60_000,
  });
  const claimHeartbeatMs = (() => {
    const raw =
      process.env.FRAGUA_CLAIM_HEARTBEAT_MS ?? process.env.CODEAI_CLAIM_HEARTBEAT_MS;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.max(100, n) : 60_000;
  })();
  const maxActiveTasks = (() => {
    const raw =
      process.env.FRAGUA_MAX_ACTIVE_TASKS ?? process.env.CODEAI_MAX_ACTIVE_TASKS;
    if (raw === undefined || raw === "") return 20;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 20;
  })();
  const expansionDefaultTtlMs = (() => {
    const raw =
      process.env.FRAGUA_SCOPE_EXPANSION_TTL_MS ??
      process.env.CODEAI_SCOPE_EXPANSION_TTL_MS;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.max(100, n) : 8 * 60 * 60_000;
  })();

  // --- Sesión --------------------------------------------------------------

  const sessionCookie = {
    httpOnly: true,
    sameSite: "Lax" as const,
    path: "/",
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  };

  function issueSession(c: Context<Env>, userId: string): void {
    const token = signToken(
      {
        sub: userId,
        exp: Date.now() + SESSION_TTL_MS,
        ver: state.team.tokenVersion(userId),
      },
      state.authSecret,
    );
    setCookie(c, SESSION_COOKIE, token, sessionCookie);
  }

  function currentUser(c: Context<Env>): TeamUser | undefined {
    const token = getCookie(c, SESSION_COOKIE);
    if (!token) return undefined;
    const payload = verifyToken(token, state.authSecret);
    if (!payload) return undefined;
    const user = state.team.getUser(payload.sub);
    if (!user) return undefined;
    if ((payload.ver ?? 0) !== state.team.tokenVersion(user.id)) return undefined;
    return user;
  }

  /**
   * Exige una cuenta con uno de los roles globales indicados. En modo local
   * (sin usuarios) deja pasar: la máquina aún no tiene owner y se está configurando.
   */
  function requireServer(c: Context<Env>, ...roles: ServerRole[]) {
    if (!state.team.hasUsers()) return undefined;
    const user = c.get("user");
    if (!user) return c.json({ error: "no autenticado" }, 401);
    if (!roles.includes(user.serverRole)) return c.json({ error: "sin permiso" }, 403);
    return undefined;
  }

  /** Config pública: nunca incluye `apiKey`; el cliente solo ve `hasKey`. */
  function publicConfig() {
    return {
      ...state.config,
      providers: state.config.providers.map(({ apiKey: _apiKey, ...provider }) => provider),
    };
  }

  /** Datos de la petición para limitar intentos por IP (si el adaptador la expone). */
  function clientIp(c: Context<Env>): string {
    const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
    return env?.incoming?.socket?.remoteAddress ?? "local";
  }

  /**
   * Sesión propia del usuario para operar (chat, adjuntos, borrar, runs).
   * Devuelve `undefined` también cuando existe pero es de otro usuario: no
   * revelamos que existe. En modo local (sin cuentas) solo las sesiones sin dueño.
   */
  function ownedSession(c: Context<Env>, id: string) {
    const session = state.sessions.get(id);
    if (!session) return undefined;
    const user = c.get("user");
    if (user) return session.ownerId === user.id ? session : undefined;
    return session.ownerId === null ? session : undefined;
  }

  /**
   * Sesión visible y participable: propia, o chat de un proyecto del que el
   * usuario es miembro (los chats con `projectId` son compartidos por el
   * equipo: leer, escribir, adjuntar y aprobar/cancelar runs).
   */
  function accessibleSession(c: Context<Env>, id: string) {
    const session = state.sessions.get(id);
    if (!session) return undefined;
    const user = c.get("user");
    if (!user) return session.ownerId === null ? session : undefined;
    if (session.ownerId === user.id) return session;
    if (session.projectId && state.team.getMembership(session.projectId, user.id)) {
      return session;
    }
    return undefined;
  }

  /** Acceso a un proyecto: miembro obligatorio (no miembro = 403). */
  function projectAccess(
    c: Context<Env>,
    projectId: string,
  ):
    | { project: Project; user: TeamUser; membership: ProjectMembership }
    | { status: 401 | 403 | 404; error: string } {
    const project = state.team.getProject(projectId);
    if (!project) return { status: 404, error: "proyecto no encontrado" };
    const user = c.get("user");
    if (!user) return { status: 401, error: "no autenticado" };
    const membership = state.team.getMembership(project.id, user.id);
    if (!membership) return { status: 403, error: "sin acceso al proyecto" };
    return { project, user, membership };
  }

  /** Acceso a una tarea de proyecto: sesión existente + membresía del proyecto. */
  function taskAccess(c: Context<Env>, taskId: string) {
    const session = state.sessions.get(taskId);
    if (!session || !session.projectId) return { status: 404 as const, error: "tarea no encontrada" };
    const access = projectAccess(c, session.projectId);
    if ("status" in access) return access;
    return { session, ...access };
  }

  /**
   * Tareas activas cuyos writeSet (domain-scoped) se solapa con `write`.
   * Los writeSets `**` heredados no se consideran conflicto entre sí (F2.4).
   */
  function activeTaskConflicts(
    projectId: string,
    write: string[],
    ignoreIds: string[] = [],
  ): { id: string; title: string }[] {
    return state.sessions
      .listByProject(projectId)
      .filter((s) => {
        if (ignoreIds.includes(s.id)) return false;
        if (!["open", "running", "review"].includes(s.status ?? "open")) return false;
        const otherWrite = (parseScopeJson(s.scopeJson) ?? defaultTaskScope()).write;
        if (isFullWriteScope(otherWrite)) return false;
        return writesOverlap(write, otherWrite);
      })
      .map((s) => ({ id: s.id, title: s.title }));
  }

  function isProjectAdmin(access: {
    user: TeamUser;
    membership: { role: ProjectRole };
  }): boolean {
    return (
      access.membership.role === "owner" ||
      access.membership.role === "admin" ||
      access.user.serverRole === "owner" ||
      access.user.serverRole === "admin"
    );
  }

  /** `:key` puede venir codificada (`src%2Fauth.ts`) o ya decodificada. */
  function claimKeyParam(c: Context<Env>): string {
    const raw = c.req.param("key") ?? "";
    let decoded = raw;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      // se usa tal cual
    }
    return normalizeClaimKey(decoded);
  }

  /** Directorio real donde trabaja una sesión: su worktree, su proyecto o el global. */
  function sessionWorkspace(session: Session): string {
    if (session.worktreePath) return session.worktreePath;
    if (session.projectId) {
      const project = state.team.getProject(session.projectId);
      if (project) return project.workspacePath;
    }
    return state.config.workspace;
  }

  /** Normaliza el alcance de una tarea a las claves conocidas de `Scope`. */
  function scopeFromUnknown(scope: unknown): Scope | null {
    if (!scope || typeof scope !== "object" || Array.isArray(scope)) return null;
    const raw = scope as Record<string, unknown>;
    const list = (value: unknown) =>
      Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
    return {
      write: list(raw.write),
      read: list(raw.read),
      deny: list(raw.deny),
      tools: list(raw.tools),
      hotspots: list(raw.hotspots),
    };
  }

  /**
   * Alcance por defecto de una tarea de proyecto: todo salvo secretos y
   * metadatos de Fragua; `run_bash` no viene habilitado (F2.2).
   */
  function defaultTaskScope(): Scope {
    return {
      write: ["**"],
      read: [],
      deny: [".env", ".env.*", ".git/**", ".fragua/**"],
      tools: state.tools.map((t) => t.name).filter((name) => name !== "run_bash"),
      hotspots: [],
    };
  }

  /** Alcance efectivo de una sesión; las sesiones sueltas legadas no tienen. */
  function scopeForSession(session: Session): Scope | undefined {
    const parsed = parseScopeJson(session.scopeJson);
    const base = parsed ?? (session.projectId ? defaultTaskScope() : undefined);
    if (!base) return undefined;
    if (!session.projectId) return base;
    // Ampliaciones aprobadas y aún vigentes (F2.4).
    const extra = state.team.activeScopeExpansionPaths(session.id);
    return extra.length ? { ...base, write: [...base.write, ...extra] } : base;
  }

  /**
   * Owner/admin del servidor o del proyecto (bootstrap local sin cuentas =
   * dueño de la máquina). Gobierna `run_bash` y el auto-approve de miembros.
   */
  function isOwnerOrAdminFor(session: Session, user: TeamUser | undefined): boolean {
    if (!user) return true;
    if (user.serverRole === "owner" || user.serverRole === "admin") return true;
    if (!session.projectId) return false;
    const membership = state.team.getMembership(session.projectId, user.id);
    return membership?.role === "owner" || membership?.role === "admin";
  }

  /** Libera los claims vivos de una sesión y lo audita si había alguno. */
  function releaseSessionClaims(session: Session, reason: string): number {
    const count = state.team.releaseClaimsForSession(session.id);
    if (count > 0) {
      state.team.audit({
        projectId: session.projectId ?? null,
        userId: session.ownerId,
        sessionId: session.id,
        action: "claim.release",
        detail: { reason, count },
      });
    }
    return count;
  }

  /**
   * Crea una sesión/tarea. Si pertenece a un proyecto, abre su propio worktree
   * y rama `fragua/<usuario>/<tarea>`; si el worktree falla no deja la sesión.
   */
  function createTaskSession(input: {
    user: TeamUser;
    project: Project | null;
    title?: string;
    model?: string;
    mode?: Mode;
    scope?: unknown;
    specialties?: string[];
    paths?: string[];
    actorKind?: "human" | "agent";
  }): Session {
    const { user, project } = input;
    const sessionId = newSessionId();
    let worktreePath: string | null = null;
    let branch: string | null = null;
    let baseBranch: string | null = null;
    let scopeJson: string | null = null;
    let assigned: {
      domains: string[];
      specialties: string[];
      restricted: boolean;
      warnings: string[];
      write: string[];
    } | null = null;

    if (project) {
      const manifest = readProjectManifest(project.workspacePath).manifest;
      const membership = state.team.getMembership(project.id, user.id);
      const privileged =
        user.serverRole === "owner" ||
        user.serverRole === "admin" ||
        membership?.role === "owner" ||
        membership?.role === "admin";
      const hasExplicit = input.scope !== undefined && input.scope !== null;
      const explicit = hasExplicit ? scopeFromUnknown(input.scope) : null;
      if (hasExplicit && !explicit) throw new ScopeError(400, "scope inválido");
      if (hasExplicit && manifestHasDomains(manifest) && !privileged) {
        throw new ScopeError(
          403,
          "el manifiesto del proyecto define dominios: el alcance lo fija tu especialidad (no se admite scope explícito)",
        );
      }
      const ownSpecialties = membership?.specialties ?? [];
      let specialties: string[];
      if (input.specialties !== undefined) {
        const requested = normalizeSpecialties(input.specialties);
        if (!privileged) {
          const outside = requested.filter((s) => !ownSpecialties.includes(s));
          if (outside.length) {
            throw new ScopeError(
              403,
              `no puedes abrir tareas con especialidades que no tienes: ${outside.join(", ")}`,
            );
          }
        }
        specialties = requested.length ? requested : ownSpecialties;
      } else {
        specialties = ownSpecialties;
      }
      let paths: string[] | undefined;
      if (input.paths !== undefined) {
        if (!Array.isArray(input.paths) || input.paths.some((p) => typeof p !== "string")) {
          throw new ScopeError(400, "«paths» debe ser una lista de strings");
        }
        paths = input.paths;
      }
      const derived = buildTaskScope({
        manifest,
        specialties,
        paths,
        availableTools: state.tools.map((t) => t.name),
        explicitScope: explicit,
      });
      const active = state.sessions
        .listByProject(project.id)
        .filter((s) => ["open", "running", "review"].includes(s.status ?? "open"));
      if (derived.restricted) {
        const conflicts = activeTaskConflicts(project.id, derived.scope.write);
        if (conflicts.length) {
          const names = conflicts.map((s) => `«${s.title}» (${s.id})`).join(", ");
          throw new ScopeError(
            409,
            `el writeSet de ${derived.domains.join(", ")} se solapa con tareas activas: ${names}; ` +
              `espera a que terminen o reparte por dominio`,
          );
        }
      }
      if (maxActiveTasks > 0 && active.length >= maxActiveTasks) {
        throw new ScopeError(
          409,
          `límite de ${maxActiveTasks} tareas activas en el proyecto; termina o descarta alguna`,
        );
      }
      scopeJson = JSON.stringify(derived.scope);
      assigned = {
        domains: derived.domains,
        specialties: derived.specialties,
        restricted: derived.restricted,
        warnings: derived.warnings,
        write: derived.scope.write,
      };
    }

    if (project) {
      const slug =
        user.email
          .split("@")[0]
          .toLowerCase()
          .replace(/[^a-z0-9._-]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, 24) || "user";
      branch = `fragua/${slug}/${sessionId}`;
      // F2.5: las tareas del sprint nacen de la rama del sprint activo (no de main).
      baseBranch = state.team.getActiveSprint(project.id)?.branch ?? (project.defaultBranch || "main");
      worktreePath = path.join(
        project.workspacePath,
        ".fragua",
        "worktrees",
        project.id,
        sessionId,
      );
      createTaskWorktree({
        projectWorkspace: project.workspacePath,
        worktreePath,
        branch,
        baseBranch,
      });
    }
    try {
      const created = state.sessions.create({
        id: sessionId,
        title: input.title,
        model: input.model || state.config.defaultModel,
        mode: input.mode === "plan" ? "plan" : "build",
        ownerId: user.id,
        projectId: project?.id ?? null,
        worktreePath,
        branch,
        baseBranch,
        actorId: user.id,
        actorKind: input.actorKind === "agent" ? "agent" : "human",
        scopeJson,
        status: "open",
      });
      if (project && assigned) {
        state.team.audit({
          projectId: project.id,
          userId: user.id,
          sessionId: created.id,
          action: "task.create",
          detail: {
            title: created.title,
            actorKind: created.actorKind,
            domains: assigned.domains,
            specialties: assigned.specialties,
            restricted: assigned.restricted,
            write: assigned.write,
            ...(assigned.warnings.length ? { warnings: assigned.warnings } : {}),
          },
        });
      }
      return created;
    } catch (err) {
      if (project && worktreePath) {
        removeTaskWorktree({
          projectWorkspace: project.workspacePath,
          worktreePath,
          branch,
        });
      }
      throw err;
    }
  }

  /** Limpia worktree/rama, claims y adjuntos de una sesión. */
  function cleanupSessionArtifacts(session: Session): void {
    releaseSessionClaims(session, "session_delete");
    const rejected = state.team.rejectPendingMergesForSession(session.id, "tarea eliminada");
    if (rejected > 0) {
      state.team.audit({
        projectId: session.projectId ?? null,
        userId: session.ownerId,
        sessionId: session.id,
        action: "merge.cancel",
        detail: { reason: "session_delete", count: rejected },
      });
    }
    const workspace = sessionWorkspace(session);
    void fsp
      .rm(path.join(workspace, ".fragua", "uploads", session.id), {
        recursive: true,
        force: true,
      })
      .catch(() => undefined);
    if (session.worktreePath && session.projectId) {
      const project = state.team.getProject(session.projectId);
      if (project) {
        removeTaskWorktree({
          projectWorkspace: project.workspacePath,
          worktreePath: session.worktreePath,
          branch: session.branch,
        });
      }
    }
  }

  /**
   * Resuelve una ref de modelo. `mine/...` solo puede resolverlo su dueño;
   * nunca cae a un proveedor global con el mismo nombre.
   */
  function resolveModel(ref: string, userId: string | undefined) {
    if (ref.startsWith("mine/")) {
      if (!userId) throw new Error("Necesitas una cuenta para usar «Mi IA».");
      const found = state.userProviders.resolve(ref, userId);
      if (!found) {
        throw new Error(
          `El modelo "${ref}" no está en tu «Mi IA» (¿borraste el proveedor?). Elige otro modelo.`,
        );
      }
      return {
        provider: state.userProviders.provider(found.record),
        model: found.model.id,
        info: {
          ref,
          provider: "mine",
          model: found.model.id,
          label: `${found.record.label} · ${found.model.label ?? found.model.id}`,
          scope: "mine",
          vision: found.model.vision === true,
        } satisfies ModelInfo,
      };
    }
    return state.registry.resolve(ref);
  }

  return {
    state,
    loginLimiter,
    registerLimiter,
    claimHeartbeatMs,
    maxActiveTasks,
    expansionDefaultTtlMs,
    sessionCookie,
    issueSession,
    currentUser,
    requireServer,
    publicConfig,
    clientIp,
    ownedSession,
    accessibleSession,
    projectAccess,
    taskAccess,
    activeTaskConflicts,
    isProjectAdmin,
    claimKeyParam,
    sessionWorkspace,
    scopeFromUnknown,
    defaultTaskScope,
    scopeForSession,
    isOwnerOrAdminFor,
    releaseSessionClaims,
    createTaskSession,
    cleanupSessionArtifacts,
    resolveModel,
  };
}

export type RouteContext = ReturnType<typeof createRouteContext>;

