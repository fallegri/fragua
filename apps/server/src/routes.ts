import { promises as fsp } from "node:fs";
import type { Dirent } from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import {
  buildSystemPrompt,
  createTaskWorktree,
  homeDir,
  newSessionId,
  removeTaskWorktree,
  runAgent,
  hashPassword,
  verifyPassword,
  signToken,
  verifyToken,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  imageMime,
  MergeError,
  ScopeError,
  SprintError,
  buildTaskScope,
  checkWrite,
  commitAllInWorktree,
  currentBranchAt,
  dirtyFiles,
  isFullWriteScope,
  listAgentProfiles,
  manifestHasDomains,
  normalizeCapabilities,
  normalizeClaimKey,
  normalizeSpecialties,
  parseManifest,
  parseScopeJson,
  patternCoveredBy,
  planOrchestration,
  readProjectManifest,
  writeForSpecialties,
  writesOverlap,
  type Mode,
  type Project,
  type ProjectManifest,
  type ProjectMembership,
  type ProjectRole,
  type Scope,
  type ServerRole,
  type Session,
  type Invite,
  type TeamUser,
  type ToolCall,
  type ChatAttachment,
  type HelperConfig,
  type ModelInfo,
  type UserProviderModel,
} from "@fragua/core";
import { buildReport, detectHardware, readGpuUsage } from "@fragua/runtime";
import { Run } from "./runs.js";
import { extractPdfText, renderPdfPages } from "./pdf.js";
import { FailureLimiter } from "./rate-limit.js";
import { browseModels } from "./model-browser.js";
import type { AppState } from "./state.js";

type Env = { Variables: { user?: TeamUser } };

export function createApp(state: AppState) {
  const app = new Hono<Env>();
  let gpuCache: { at: number; usage: Awaited<ReturnType<typeof readGpuUsage>> } | null = null;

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

  // CORS: el mismo origen no necesita cabecera; para orígenes cruzados solo
  // permitimos localhost y rangos privados de LAN, más los de FRAGUA_CORS_ORIGINS.
  const extraOrigins = (
    process.env.FRAGUA_CORS_ORIGINS ??
    process.env.CODEAI_CORS_ORIGINS ??
    ""
  )
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  const lanOrigin =
    /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(?::\d+)?$/i;
  const originAllowed = (origin: string | undefined): origin is string =>
    Boolean(origin) && (lanOrigin.test(origin!) || extraOrigins.includes(origin!));
  app.use(
    "/api/*",
    cors({
      origin: (origin) => (originAllowed(origin) ? origin : null),
      credentials: true,
      allowMethods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
      allowHeaders: ["Content-Type"],
    }),
  );
  app.onError((err, c) => {
    console.error("[api]", err);
    return c.json({ error: err.message }, 500);
  });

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

  // Con al menos un usuario registrado, la API exige sesión. Sin usuarios se
  // mantiene el modo local actual (bootstrap).
  app.use("/api/*", async (c, next) => {
    if (c.req.path.startsWith("/api/auth/")) return next();
    if (!state.team.hasUsers()) return next();
    const user = currentUser(c);
    if (!user) return c.json({ error: "no autenticado" }, 401);
    c.set("user", user);
    await next();
  });

  // --- Auth ----------------------------------------------------------------

  app.post("/api/auth/register", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      email?: string;
      name?: string;
      password?: string;
      invite?: string;
    };
    const email = (body.email ?? "").trim().toLowerCase();
    const password = body.password ?? "";
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      return c.json({ error: "email inválido" }, 400);
    }
    if (password.length < 8) {
      return c.json({ error: "la contraseña debe tener al menos 8 caracteres" }, 400);
    }
    if (state.team.getUserByEmail(email)) {
      return c.json({ error: "email ya registrado" }, 409);
    }

    const firstUser = !state.team.hasUsers();
    const limiterKey = `register:${clientIp(c)}`;
    const retryAfter = registerLimiter.retryAfter(limiterKey);
    if (retryAfter > 0) {
      c.header("Retry-After", String(retryAfter));
      return c.json({ error: `demasiados intentos; espera ${retryAfter}s` }, 429);
    }

    let serverRole: ServerRole = "owner";
    let invite: Invite | undefined;
    if (!firstUser) {
      const token = typeof body.invite === "string" ? body.invite.trim() : "";
      if (!token) {
        registerLimiter.fail(limiterKey);
        return c.json(
          { error: "el registro está cerrado: necesitas una invitación" },
          403,
        );
      }
      invite = state.team.getInvite(token);
      if (!invite || invite.usedBy || new Date(invite.expires).getTime() <= Date.now()) {
        registerLimiter.fail(limiterKey);
        return c.json({ error: "invitación inválida, usada o caducada" }, 403);
      }
      if (invite.email && invite.email !== email) {
        registerLimiter.fail(limiterKey);
        return c.json({ error: "la invitación es para otro email" }, 403);
      }
      serverRole = invite.role === "admin" ? "admin" : "member";
    }

    const user = state.team.createUser({
      email,
      name: body.name ?? "",
      passwordHash: hashPassword(password),
      serverRole,
    });
    if (invite && !state.team.consumeInvite(invite.token, user.id)) {
      state.team.deleteUser(user.id);
      return c.json({ error: "la invitación ya fue usada" }, 409);
    }
    // Las conversaciones que ya existían sin cuentas pasan a ser del owner.
    if (firstUser) state.sessions.adoptOrphans(user.id);
    registerLimiter.clear(limiterKey);
    issueSession(c, user.id);
    return c.json({ user }, 201);
  });

  app.post("/api/auth/login", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      email?: string;
      password?: string;
    };
    const email = (body.email ?? "").trim().toLowerCase();
    const limiterKey = `login:${email || "vacio"}`;
    const retryAfter = loginLimiter.retryAfter(limiterKey);
    if (retryAfter > 0) {
      c.header("Retry-After", String(retryAfter));
      return c.json({ error: `demasiados intentos fallidos; espera ${retryAfter}s` }, 429);
    }
    const record = state.team.getUserByEmail(email);
    if (!record || !verifyPassword(body.password ?? "", record.passwordHash)) {
      const blocked = loginLimiter.fail(limiterKey);
      if (blocked > 0) {
        c.header("Retry-After", String(blocked));
        return c.json({ error: `demasiados intentos fallidos; espera ${blocked}s` }, 429);
      }
      return c.json({ error: "credenciales inválidas" }, 401);
    }
    loginLimiter.clear(limiterKey);
    issueSession(c, record.id);
    const user: TeamUser = {
      id: record.id,
      email: record.email,
      name: record.name,
      serverRole: record.serverRole,
      created: record.created,
    };
    return c.json({ user });
  });

  app.post("/api/auth/logout", (c) => {
    const user = currentUser(c);
    if (user) state.team.bumpTokenVersion(user.id);
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.json({ ok: true });
  });

  app.get("/api/auth/me", (c) => {
    const user = currentUser(c);
    return c.json({ user: user ?? null, bootstrap: !state.team.hasUsers() });
  });

  // --- Invitaciones al servidor (solo owner/admin) --------------------------

  app.get("/api/users/invites", (c) => {
    if (!state.team.hasUsers()) {
      return c.json({ error: "aún no hay cuentas: registra primero el owner" }, 401);
    }
    const denied = requireServer(c, "owner", "admin");
    if (denied) return denied;
    return c.json({ invites: state.team.listInvites() });
  });

  app.post("/api/users/invites", async (c) => {
    if (!state.team.hasUsers()) {
      return c.json({ error: "aún no hay cuentas: registra primero el owner" }, 401);
    }
    const denied = requireServer(c, "owner", "admin");
    if (denied) return denied;
    const user = c.get("user");
    if (!user) return c.json({ error: "no autenticado" }, 401);
    const body = (await c.req.json().catch(() => ({}))) as {
      email?: string;
      role?: string;
    };
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      return c.json({ error: "email inválido" }, 400);
    }
    if (body.role !== undefined && body.role !== "admin" && body.role !== "member") {
      return c.json({ error: "rol inválido (admin o member)" }, 400);
    }
    const invite = state.team.createInvite({
      createdBy: user.id,
      email: email || null,
      role: body.role === "admin" ? "admin" : "member",
    });
    return c.json({ invite }, 201);
  });

  app.delete("/api/users/invites/:token", (c) => {
    if (!state.team.hasUsers()) {
      return c.json({ error: "aún no hay cuentas: registra primero el owner" }, 401);
    }
    const denied = requireServer(c, "owner", "admin");
    if (denied) return denied;
    const ok = state.team.revokeInvite(c.req.param("token"));
    if (!ok) return c.json({ error: "invitación no encontrada" }, 404);
    return c.json({ ok: true });
  });

  // --- Mi IA: endpoints de inferencia por usuario --------------------------

  app.get("/api/me/providers", (c) => {
    const user = c.get("user");
    if (!user) return c.json({ providers: [] });
    return c.json({ providers: state.userProviders.list(user.id) });
  });

  app.post("/api/me/providers", async (c) => {
    const user = c.get("user");
    if (!user) return c.json({ error: "necesitas una cuenta" }, 401);
    const body = (await c.req.json().catch(() => ({}))) as {
      label?: string;
      kind?: "openai" | "anthropic";
      baseUrl?: string;
      apiKey?: string;
      models?: unknown;
    };
    const baseUrl = (body.baseUrl ?? "").trim();
    if (!isHttpUrl(baseUrl)) {
      return c.json({ error: "baseUrl debe ser una URL http(s) válida" }, 400);
    }
    const models = normalizeProviderModels(body.models);
    if (!models.length) {
      return c.json({ error: "indica al menos un modelo" }, 400);
    }
    const provider = state.userProviders.create(user.id, {
      label: body.label ?? "Mi IA",
      kind: body.kind === "anthropic" ? "anthropic" : "openai",
      baseUrl,
      apiKey: body.apiKey?.trim() || undefined,
      models,
    });
    return c.json({ provider }, 201);
  });

  app.patch("/api/me/providers/:id", async (c) => {
    const user = c.get("user");
    if (!user) return c.json({ error: "necesitas una cuenta" }, 401);
    const body = (await c.req.json().catch(() => ({}))) as {
      label?: string;
      kind?: "openai" | "anthropic";
      baseUrl?: string;
      apiKey?: string;
      models?: unknown;
    };
    if (body.baseUrl !== undefined && !isHttpUrl(body.baseUrl)) {
      return c.json({ error: "baseUrl debe ser una URL http(s) válida" }, 400);
    }
    const provider = state.userProviders.update(c.req.param("id"), user.id, {
      ...(body.label !== undefined ? { label: body.label } : {}),
      ...(body.kind ? { kind: body.kind } : {}),
      ...(body.baseUrl !== undefined ? { baseUrl: body.baseUrl } : {}),
      ...(body.apiKey !== undefined ? { apiKey: body.apiKey.trim() } : {}),
      ...(body.models !== undefined
        ? { models: normalizeProviderModels(body.models) }
        : {}),
    });
    if (!provider) return c.json({ error: "proveedor no encontrado" }, 404);
    return c.json({ provider });
  });

  app.delete("/api/me/providers/:id", (c) => {
    const user = c.get("user");
    if (!user) return c.json({ error: "necesitas una cuenta" }, 401);
    const ok = state.userProviders.remove(c.req.param("id"), user.id);
    if (!ok) return c.json({ error: "proveedor no encontrado" }, 404);
    return c.json({ ok: true });
  });

  /** Comprueba que el endpoint responde y lista sus modelos. */
  app.post("/api/me/providers/:id/test", async (c) => {
    const user = c.get("user");
    if (!user) return c.json({ error: "necesitas una cuenta" }, 401);
    const record = state.userProviders.get(c.req.param("id"), user.id);
    if (!record) return c.json({ error: "proveedor no encontrado" }, 404);
    if (record.kind === "anthropic") {
      return c.json({ ok: true, note: "Anthropic no expone /models: prueba enviando un mensaje." });
    }
    const apiKey = state.userProviders.apiKey(record.id, user.id);
    const started = Date.now();
    try {
      const res = await fetch(`${record.baseUrl.replace(/\/+$/, "")}/models`, {
        headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
        signal: AbortSignal.timeout(8000),
      });
      const text = await res.text();
      if (!res.ok) {
        return c.json({
          ok: false,
          error: `HTTP ${res.status} ${res.statusText}: ${text.slice(0, 300)}`,
        });
      }
      let models: string[] = [];
      try {
        const data = JSON.parse(text) as { data?: { id?: string }[]; models?: { name?: string }[] };
        models = (data.data ?? []).map((m) => m.id).filter((id): id is string => Boolean(id));
        if (!models.length) {
          models = (data.models ?? [])
            .map((m) => m.name)
            .filter((id): id is string => Boolean(id));
        }
      } catch {
        // respuesta no JSON: el endpoint responde, que ya es información
      }
      return c.json({ ok: true, ms: Date.now() - started, models });
    } catch (err) {
      return c.json({
        ok: false,
        error: `No se pudo conectar: ${(err as Error).message}`,
      });
    }
  });

  // --- Proyectos -----------------------------------------------------------

  app.get("/api/projects", (c) => {    const user = c.get("user");
    if (!user) return c.json({ projects: [] });
    return c.json({ projects: state.team.listProjectsForUser(user.id) });
  });

  app.post("/api/projects", async (c) => {
    const user = c.get("user");
    if (!user) return c.json({ error: "necesitas una cuenta para crear proyectos" }, 401);
    const body = (await c.req.json().catch(() => ({}))) as {
      name?: string;
      workspace?: string;
    };
    const name = (body.name ?? "").trim();
    if (!name) return c.json({ error: "falta el nombre del proyecto" }, 400);
    let workspacePath: string | undefined;
    if (body.workspace !== undefined) {
      if (typeof body.workspace !== "string" || !body.workspace.trim()) {
        return c.json({ error: "workspace debe ser una ruta no vacía" }, 400);
      }
      if (user.serverRole !== "owner") {
        return c.json({ error: "solo el owner puede elegir la ruta del proyecto" }, 403);
      }
      workspacePath = body.workspace.trim();
    }
    try {
      const project = state.team.createProject(name, user.id, workspacePath);
      return c.json({ project }, 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.get("/api/projects/:id", (c) => {
    const user = c.get("user");
    const project = state.team.getProject(c.req.param("id"));
    if (!project) return c.json({ error: "proyecto no encontrado" }, 404);
    const membership = user
      ? state.team.getMembership(project.id, user.id)
      : undefined;
    if (user && !membership) return c.json({ error: "sin acceso" }, 403);
    return c.json({
      project,
      role: membership?.role ?? null,
      members: state.team.listMembers(project.id),
    });
  });

  app.post("/api/projects/:id/members", async (c) => {
    const user = c.get("user");
    const projectId = c.req.param("id");
    const project = state.team.getProject(projectId);
    if (!project) return c.json({ error: "proyecto no encontrado" }, 404);
    const membership = user
      ? state.team.getMembership(projectId, user.id)
      : undefined;
    if (!membership || (membership.role !== "owner" && membership.role !== "admin")) {
      return c.json({ error: "sin permiso" }, 403);
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      email?: string;
      role?: ProjectRole;
      specialties?: unknown;
      capabilities?: unknown;
    };
    const target = state.team.getUserByEmail((body.email ?? "").trim());
    if (!target) return c.json({ error: "usuario no encontrado" }, 404);
    try {
      const role: ProjectRole = body.role === "admin" ? "admin" : "member";
      const specialties =
        body.specialties !== undefined ? normalizeSpecialties(body.specialties) : undefined;
      const capabilities =
        body.capabilities !== undefined ? normalizeCapabilities(body.capabilities) : undefined;
      state.team.addMember(projectId, target.id, role, { specialties, capabilities });
      state.team.audit({
        projectId,
        userId: user!.id,
        sessionId: null,
        action: "member.add",
        detail: { targetUserId: target.id, role, specialties, capabilities },
      });
      return c.json({ members: state.team.listMembers(projectId) });
    } catch (err) {
      if (err instanceof ScopeError) return c.json({ error: err.message }, err.status);
      throw err;
    }
  });

  app.patch("/api/projects/:id/members/:userId", async (c) => {
    const access = projectAccess(c, c.req.param("id"));
    if ("status" in access) return c.json({ error: access.error }, access.status);
    if (!isProjectAdmin(access)) {
      return c.json({ error: "solo owner/admin del proyecto pueden editar perfiles" }, 403);
    }
    const projectId = access.project.id;
    const targetId = c.req.param("userId");
    const current = state.team.getMembership(projectId, targetId);
    if (!current) return c.json({ error: "miembro no encontrado" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as {
      role?: unknown;
      specialties?: unknown;
      capabilities?: unknown;
    };
    try {
      let role: ProjectRole | undefined;
      if (body.role !== undefined) {
        if (body.role !== "admin" && body.role !== "member") {
          return c.json({ error: "rol de proyecto inválido (admin|member)" }, 400);
        }
        if (access.project.ownerId === targetId || current.role === "owner") {
          return c.json({ error: "no se puede cambiar el rol del owner del proyecto" }, 400);
        }
        role = body.role;
      }
      const specialties =
        body.specialties !== undefined ? normalizeSpecialties(body.specialties) : undefined;
      const capabilities =
        body.capabilities !== undefined ? normalizeCapabilities(body.capabilities) : undefined;
      const updated = state.team.updateMemberProfile(projectId, targetId, {
        ...(role ? { role } : {}),
        ...(specialties !== undefined ? { specialties } : {}),
        ...(capabilities !== undefined ? { capabilities } : {}),
      });
      state.team.audit({
        projectId,
        userId: access.user.id,
        sessionId: null,
        action: "member.update",
        detail: {
          targetUserId: targetId,
          ...(role ? { role } : {}),
          ...(specialties !== undefined ? { specialties } : {}),
          ...(capabilities !== undefined ? { capabilities } : {}),
        },
      });
      return c.json({ member: updated ?? null, members: state.team.listMembers(projectId) });
    } catch (err) {
      if (err instanceof ScopeError) return c.json({ error: err.message }, err.status);
      throw err;
    }
  });

  // --- Manifiesto del proyecto (F2.4) --------------------------------------

  app.get("/api/projects/:id/manifest", (c) => {
    const access = projectAccess(c, c.req.param("id"));
    if ("status" in access) return c.json({ error: access.error }, access.status);
    const loaded = readProjectManifest(access.project.workspacePath);
    return c.json({
      manifest: loaded.manifest,
      exists: loaded.exists,
      error: loaded.error,
    });
  });

  app.put("/api/projects/:id/manifest", async (c) => {
    const access = projectAccess(c, c.req.param("id"));
    if ("status" in access) return c.json({ error: access.error }, access.status);
    if (!isProjectAdmin(access)) {
      return c.json({ error: "solo owner/admin del proyecto pueden editar el manifiesto" }, 403);
    }
    const body = (await c.req.json().catch(() => null)) as unknown;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "manifiesto inválido: se esperaba un objeto JSON" }, 400);
    }
    const raw =
      "manifest" in (body as Record<string, unknown>) &&
      (body as Record<string, unknown>).manifest &&
      typeof (body as Record<string, unknown>).manifest === "object"
        ? (body as Record<string, unknown>).manifest
        : body;
    let manifest: ProjectManifest;
    try {
      manifest = parseManifest(raw);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
    const repo = access.project.workspacePath;
    const branch = currentBranchAt(repo);
    if (branch !== (access.project.defaultBranch || "main")) {
      return c.json(
        { error: `el repo principal debe estar en «${access.project.defaultBranch || "main"}» (está en «${branch || "?"}»)` },
        409,
      );
    }
    if (dirtyFiles(repo).length) {
      return c.json({ error: "el repo principal tiene cambios sin commitear; límpialo antes" }, 409);
    }
    const file = path.join(repo, "fragua.project.json");
    await fsp.writeFile(file, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    try {
      commitAllInWorktree({
        worktreePath: repo,
        message: "chore(manifest): actualizar fragua.project.json",
        authorName: access.user.name,
        authorEmail: access.user.email,
      });
    } catch (err) {
      const restore = await fsp.readFile(file, "utf8").catch(() => "");
      void restore;
      return c.json({ error: `no se pudo commitear el manifiesto: ${(err as Error).message}` }, 500);
    }
    state.team.audit({
      projectId: access.project.id,
      userId: access.user.id,
      sessionId: null,
      action: "manifest.update",
      detail: {
        domains: Object.keys(manifest.domains),
        hotspots: manifest.hotspots.length,
        sensitive: manifest.sensitive.length,
        deny: manifest.deny.length,
      },
    });
    return c.json({ manifest, manifestCommit: true });
  });

  app.delete("/api/projects/:id/members/:userId", (c) => {
    const user = c.get("user");
    const projectId = c.req.param("id");
    const targetId = c.req.param("userId");
    const membership = user
      ? state.team.getMembership(projectId, user.id)
      : undefined;
    if (!membership || (membership.role !== "owner" && membership.role !== "admin")) {
      return c.json({ error: "sin permiso" }, 403);
    }
    const project = state.team.getProject(projectId);
    if (project?.ownerId === targetId) {
      return c.json({ error: "no se puede quitar al owner" }, 400);
    }
    state.team.removeMember(projectId, targetId);
    return c.json({ members: state.team.listMembers(projectId) });
  });

  // --- Tareas del proyecto (sesiones con worktree propio) ------------------

  app.get("/api/projects/:id/tasks", (c) => {
    const project = state.team.getProject(c.req.param("id"));
    if (!project) return c.json({ error: "proyecto no encontrado" }, 404);
    const user = c.get("user");
    if (!user) return c.json({ error: "no autenticado" }, 401);
    if (!state.team.getMembership(project.id, user.id)) {
      return c.json({ error: "sin acceso al proyecto" }, 403);
    }
    return c.json({ tasks: state.sessions.listByProject(project.id) });
  });

  app.post("/api/projects/:id/tasks", async (c) => {
    const user = c.get("user");
    if (!user) return c.json({ error: "no autenticado" }, 401);
    const project = state.team.getProject(c.req.param("id"));
    if (!project) return c.json({ error: "proyecto no encontrado" }, 404);
    if (!state.team.getMembership(project.id, user.id)) {
      return c.json({ error: "sin acceso al proyecto" }, 403);
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      title?: string;
      model?: string;
      mode?: Mode;
      scope?: unknown;
      specialties?: unknown;
      paths?: unknown;
    };
    let paths: string[] | undefined;
    if (body.paths !== undefined) {
      if (!Array.isArray(body.paths) || body.paths.some((p) => typeof p !== "string")) {
        return c.json({ error: "«paths» debe ser una lista de strings" }, 400);
      }
      paths = body.paths as string[];
    }
    try {
      const task = createTaskSession({
        user,
        project,
        title: typeof body.title === "string" ? body.title : undefined,
        model: typeof body.model === "string" ? body.model : undefined,
        mode: body.mode,
        scope: body.scope,
        specialties:
          body.specialties !== undefined
            ? normalizeSpecialties(body.specialties)
            : undefined,
        paths,
      });
      return c.json({ task, session: task }, 201);
    } catch (err) {
      if (err instanceof ScopeError) return c.json({ error: err.message }, err.status);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  // --- Alcance, ampliaciones y orquestador (F2.4) --------------------------

  app.get("/api/tasks/:id/scope", (c) => {
    const access = taskAccess(c, c.req.param("id"));
    if ("status" in access) return c.json({ error: access.error }, access.status);
    const { session, project } = access;
    const manifest = readProjectManifest(project.workspacePath).manifest;
    const base = parseScopeJson(session.scopeJson) ?? defaultTaskScope();
    return c.json({
      taskId: session.id,
      projectId: project.id,
      baseScope: base,
      scope: scopeForSession(session) ?? base,
      expansions: state.team.listScopeExpansions(session.id),
      manifest,
      actorKind: session.actorKind ?? "human",
      actorId: session.actorId ?? session.ownerId,
    });
  });

  app.post("/api/tasks/:id/scope/expand", async (c) => {
    const access = taskAccess(c, c.req.param("id"));
    if ("status" in access) return c.json({ error: access.error }, access.status);
    const { session, project, user } = access;
    if (session.ownerId !== user.id) {
      return c.json({ error: "solo el autor de la tarea puede pedir una ampliación" }, 403);
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      paths?: unknown;
      reason?: unknown;
    };
    if (
      !Array.isArray(body.paths) ||
      body.paths.length === 0 ||
      body.paths.some((p) => typeof p !== "string")
    ) {
      return c.json({ error: "«paths» debe ser una lista no vacía de strings" }, 400);
    }
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (!reason) return c.json({ error: "el motivo de la ampliación es obligatorio" }, 400);
    const paths: string[] = [];
    for (const raw of body.paths as string[]) {
      const p = normalizeClaimKey(raw);
      if (!p) continue;
      if (p === ".." || p.startsWith("../") || p.includes("/../") || p.includes("..\\")) {
        return c.json({ error: `ruta con traversal: ${raw}` }, 400);
      }
      if (!paths.includes(p)) paths.push(p);
    }
    if (!paths.length) return c.json({ error: "«paths» no contiene rutas válidas" }, 400);
    const current = scopeForSession(session) ?? defaultTaskScope();
    const probe: Scope = { ...current, write: ["**"] };
    const denied = paths.filter((p) => checkWrite(probe, p) === "deny");
    if (denied.length) {
      return c.json(
        { error: `ruta(s) prohibidas por el denySet del proyecto: ${denied.join(", ")}` },
        400,
      );
    }
    const fresh = paths.filter((p) => !patternCoveredBy(current.write, p));
    if (!fresh.length) {
      return c.json({ error: "esas rutas ya están dentro del alcance de la tarea" }, 400);
    }
    const manifest = readProjectManifest(project.workspacePath).manifest;
    const requiredDomains: string[] = [];
    for (const p of fresh) {
      for (const [domain, def] of Object.entries(manifest.domains)) {
        if (patternCoveredBy(def.write, p) && !requiredDomains.includes(domain)) {
          requiredDomains.push(domain);
        }
      }
    }
    const expansion = state.team.createScopeExpansion({
      projectId: project.id,
      sessionId: session.id,
      requestedBy: user.id,
      paths: fresh,
      reason,
      requiredDomains,
    });
    state.team.audit({
      projectId: project.id,
      userId: user.id,
      sessionId: session.id,
      action: "scope.expand.request",
      detail: {
        expansionId: expansion.id,
        paths: fresh,
        reason,
        requiredDomains,
      },
    });
    return c.json({ expansion }, 201);
  });

  app.post("/api/tasks/:id/scope/approve", async (c) => {
    const access = taskAccess(c, c.req.param("id"));
    if ("status" in access) return c.json({ error: access.error }, access.status);
    const { session, project, user, membership } = access;
    const body = (await c.req.json().catch(() => ({}))) as {
      expansionId?: unknown;
      ttlMs?: unknown;
    };
    const list = state.team.listScopeExpansions(session.id);
    const expansion =
      typeof body.expansionId === "string" && body.expansionId
        ? list.find((e) => e.id === body.expansionId)
        : list.find((e) => e.status === "pending");
    if (!expansion) return c.json({ error: "ampliación no encontrada" }, 404);
    if (expansion.status !== "pending") {
      return c.json({ error: `la ampliación ya fue ${expansion.status}` }, 409);
    }
    if (expansion.requestedBy === user.id) {
      return c.json({ error: "quien pide la ampliación no puede aprobarla" }, 403);
    }
    const manifest = readProjectManifest(project.workspacePath).manifest;
    const admin = isProjectAdmin(access);
    const coveredBySpecialty =
      membership.specialties.length > 0 &&
      expansion.paths.every((p) =>
        patternCoveredBy(writeForSpecialties(manifest, membership.specialties).write, p),
      );
    if (!admin && !coveredBySpecialty) {
      return c.json(
        {
          error:
            "solo un owner/admin o un miembro cuya especialidad cubra las rutas puede aprobar la ampliación",
        },
        403,
      );
    }
    const requestedTtl = Number(body.ttlMs);
    const ttlMs =
      Number.isFinite(requestedTtl) && requestedTtl > 0
        ? Math.min(Math.max(Math.floor(requestedTtl), 100), 7 * 24 * 60 * 60_000)
        : expansionDefaultTtlMs;
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();
    const decided = state.team.decideScopeExpansion(expansion.id, "approved", user.id, expiresAt);
    state.team.audit({
      projectId: project.id,
      userId: user.id,
      sessionId: session.id,
      action: "scope.expand.approve",
      detail: {
        expansionId: expansion.id,
        paths: expansion.paths,
        ttlMs,
        expiresAt,
        requiredDomains: expansion.requiredDomains,
      },
    });
    return c.json({
      expansion: decided,
      scope: scopeForSession(session) ?? defaultTaskScope(),
      expiresAt,
    });
  });

  app.post("/api/tasks/:id/scope/reject", async (c) => {
    const access = taskAccess(c, c.req.param("id"));
    if ("status" in access) return c.json({ error: access.error }, access.status);
    const { session, project, user, membership } = access;
    const body = (await c.req.json().catch(() => ({}))) as {
      expansionId?: unknown;
      reason?: unknown;
    };
    const list = state.team.listScopeExpansions(session.id);
    const expansion =
      typeof body.expansionId === "string" && body.expansionId
        ? list.find((e) => e.id === body.expansionId)
        : list.find((e) => e.status === "pending");
    if (!expansion) return c.json({ error: "ampliación no encontrada" }, 404);
    if (expansion.status !== "pending") {
      return c.json({ error: `la ampliación ya fue ${expansion.status}` }, 409);
    }
    if (expansion.requestedBy === user.id) {
      return c.json({ error: "quien pide la ampliación no puede decidir sobre ella" }, 403);
    }
    const manifest = readProjectManifest(project.workspacePath).manifest;
    const admin = isProjectAdmin(access);
    const coveredBySpecialty =
      membership.specialties.length > 0 &&
      expansion.paths.every((p) =>
        patternCoveredBy(writeForSpecialties(manifest, membership.specialties).write, p),
      );
    if (!admin && !coveredBySpecialty) {
      return c.json(
        {
          error:
            "solo un owner/admin o un miembro cuya especialidad cubra las rutas puede rechazar la ampliación",
        },
        403,
      );
    }
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    const decided = state.team.decideScopeExpansion(expansion.id, "rejected", user.id, null);
    state.team.audit({
      projectId: project.id,
      userId: user.id,
      sessionId: session.id,
      action: "scope.expand.reject",
      detail: {
        expansionId: expansion.id,
        paths: expansion.paths,
        ...(reason ? { reason } : {}),
      },
    });
    return c.json({ expansion: decided });
  });

  app.get("/api/projects/:id/profiles", (c) => {
    const access = projectAccess(c, c.req.param("id"));
    if ("status" in access) return c.json({ error: access.error }, access.status);
    const manifest = readProjectManifest(access.project.workspacePath).manifest;
    const availableTools = state.tools.map((t) => t.name);
    return c.json({
      profiles: listAgentProfiles(manifest, availableTools),
      domains: manifest.domains,
      specialties: access.membership.specialties,
    });
  });

  app.post("/api/projects/:id/orchestrate", async (c) => {
    const access = projectAccess(c, c.req.param("id"));
    if ("status" in access) return c.json({ error: access.error }, access.status);
    const { project, user } = access;
    const body = (await c.req.json().catch(() => ({}))) as {
      title?: unknown;
      tasks?: unknown;
    };
    if (!Array.isArray(body.tasks)) {
      return c.json({ error: "«tasks» debe ser una lista de tareas a repartir" }, 400);
    }
    const manifest = readProjectManifest(project.workspacePath).manifest;
    const availableTools = state.tools.map((t) => t.name);
    let plan;
    try {
      plan = planOrchestration(
        manifest,
        body.tasks as {
          title?: string;
          specialty?: string;
          paths?: string[];
          model?: string;
          mode?: "plan" | "build";
        }[],
        { availableTools },
      );
    } catch (err) {
      if (err instanceof ScopeError) return c.json({ error: err.message }, err.status);
      throw err;
    }
    if (!isProjectAdmin(access)) {
      const allowed = new Set(access.membership.specialties);
      const forbidden = plan.filter((item) => !allowed.has(item.specialty));
      if (forbidden.length) {
        return c.json(
          {
            error:
              "un miembro solo puede orquestar tareas de sus especialidades: " +
              forbidden.map((f) => `${f.title} (${f.specialty})`).join(", "),
          },
          403,
        );
      }
    }
    const active = state.sessions
      .listByProject(project.id)
      .filter((s) => ["open", "running", "review"].includes(s.status ?? "open"));
    if (maxActiveTasks > 0 && active.length + plan.length > maxActiveTasks) {
      return c.json(
        {
          error:
            `el plan necesita ${plan.length} tareas y el límite de activas es ${maxActiveTasks} ` +
            `(activas ahora: ${active.length})`,
        },
        409,
      );
    }
    for (const item of plan) {
      const conflicts = activeTaskConflicts(project.id, item.write);
      if (conflicts.length) {
        return c.json(
          {
            error:
              `el plan (${item.title}) se solapa con tareas activas: ` +
              conflicts.map((s) => `«${s.title}» (${s.id})`).join(", "),
          },
          409,
        );
      }
    }
    const created: Session[] = [];
    try {
      const requests = body.tasks as {
        title?: string;
        specialty?: string;
        paths?: string[];
        model?: string;
        mode?: "plan" | "build";
      }[];
      for (let i = 0; i < plan.length; i++) {
        const item = plan[i]!;
        const req = requests[i]!;
        const task = createTaskSession({
          user,
          project,
          title: item.title,
          model: typeof req.model === "string" ? req.model : undefined,
          mode: req.mode === "plan" ? "plan" : "build",
          specialties: [item.specialty],
          paths: Array.isArray(req.paths) ? req.paths : undefined,
          actorKind: "agent",
        });
        created.push(task);
      }
    } catch (err) {
      for (const task of created) {
        try {
          state.sessions.delete(task.id);
          cleanupSessionArtifacts(task);
        } catch {
          // rollback best effort
        }
      }
      if (err instanceof ScopeError) return c.json({ error: err.message }, err.status);
      throw err;
    }
    state.team.audit({
      projectId: project.id,
      userId: user.id,
      sessionId: null,
      action: "orchestrator.plan",
      detail: {
        ...(typeof body.title === "string" && body.title.trim() ? { title: body.title.trim() } : {}),
        tasks: plan.map((item, i) => ({
          sessionId: created[i]?.id ?? null,
          title: item.title,
          specialty: item.specialty,
          domains: item.domains,
          write: item.write,
          actorKind: "agent",
          actorId: user.id,
        })),
      },
    });
    return c.json({ plan, tasks: created, sessions: created }, 201);
  });

  // --- Claims de archivo y auditoría del proyecto (F2.2) -------------------

  app.get("/api/projects/:id/claims", (c) => {
    const access = projectAccess(c, c.req.param("id"));
    if ("status" in access) return c.json({ error: access.error }, access.status);
    return c.json({ claims: state.team.listClaims(access.project.id) });
  });

  app.post("/api/projects/:id/claims/:key/release", async (c) => {
    const access = projectAccess(c, c.req.param("id"));
    if ("status" in access) return c.json({ error: access.error }, access.status);
    const projectId = access.project.id;
    const key = claimKeyParam(c);
    const claim = state.team.getClaim(projectId, key);
    if (!claim) return c.json({ error: "claim no encontrado o caducado" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { reason?: string };
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    const holder = state.sessions.get(claim.sessionId);
    const isHolder = holder?.ownerId === access.user.id;
    if (!isHolder && !isProjectAdmin(access)) {
      return c.json({ error: "solo el titular o un admin pueden liberar el claim" }, 403);
    }
    if (!isHolder) {
      if (!reason) {
        return c.json({ error: "motivo obligatorio para romper un claim (break-glass)" }, 400);
      }
      state.team.breakClaim(projectId, key);
      state.team.audit({
        projectId,
        userId: access.user.id,
        sessionId: claim.sessionId,
        action: "claim.break",
        detail: {
          pathKey: claim.pathKey,
          holderUserId: claim.userId,
          holderSessionId: claim.sessionId,
          reason,
        },
      });
      return c.json({ ok: true, broken: true, claim });
    }
    state.team.releaseClaim(projectId, key, claim.sessionId);
    state.team.audit({
      projectId,
      userId: access.user.id,
      sessionId: claim.sessionId,
      action: "claim.release",
      detail: { pathKey: claim.pathKey, reason: reason || "titular" },
    });
    return c.json({ ok: true, broken: false, claim });
  });

  app.post("/api/projects/:id/claims/:key/request", (c) => {
    const access = projectAccess(c, c.req.param("id"));
    if ("status" in access) return c.json({ error: access.error }, access.status);
    const projectId = access.project.id;
    const key = claimKeyParam(c);
    const claim = state.team.getClaim(projectId, key);
    if (!claim) return c.json({ error: "claim no encontrado o caducado" }, 404);
    state.team.audit({
      projectId,
      userId: access.user.id,
      sessionId: claim.sessionId,
      action: "claim.request",
      detail: {
        pathKey: claim.pathKey,
        holderUserId: claim.userId,
        holderSessionId: claim.sessionId,
      },
    });
    return c.json({ ok: true, holder: claim });
  });

  app.get("/api/projects/:id/audit", (c) => {
    const access = projectAccess(c, c.req.param("id"));
    if ("status" in access) return c.json({ error: access.error }, access.status);
    if (!isProjectAdmin(access)) {
      return c.json({ error: "solo un admin puede ver la auditoría" }, 403);
    }
    const limitRaw = Number(c.req.query("limit") ?? 200);
    const limit = Number.isFinite(limitRaw) ? limitRaw : 200;
    return c.json({ entries: state.team.listAudit(access.project.id, limit) });
  });

  // --- Merge queue del proyecto (F2.3) -------------------------------------

  function mergeHttpError(c: Context<Env>, err: unknown) {
    if (err instanceof MergeError) return c.json({ error: err.message }, err.status);
    return c.json({ error: (err as Error).message || "error interno" }, 500);
  }

  app.get("/api/projects/:id/merges", (c) => {
    const access = projectAccess(c, c.req.param("id"));
    if ("status" in access) return c.json({ error: access.error }, access.status);
    return c.json({ merges: state.merges.list(access.project.id) });
  });

  app.post("/api/projects/:id/merges", async (c) => {
    const access = projectAccess(c, c.req.param("id"));
    if ("status" in access) return c.json({ error: access.error }, access.status);
    const body = (await c.req.json().catch(() => ({}))) as { sessionId?: string };
    const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
    if (!sessionId) return c.json({ error: "falta sessionId" }, 400);
    try {
      const merge = state.merges.open(access.project.id, sessionId, access.user);
      return c.json({ merge }, 201);
    } catch (err) {
      return mergeHttpError(c, err);
    }
  });

  app.get("/api/projects/:id/merges/:mergeId", (c) => {
    const access = projectAccess(c, c.req.param("id"));
    if ("status" in access) return c.json({ error: access.error }, access.status);
    const merge = state.merges.get(access.project.id, c.req.param("mergeId"));
    if (!merge) return c.json({ error: "merge request no encontrado" }, 404);
    return c.json({ merge });
  });

  app.get("/api/projects/:id/merges/:mergeId/diff", (c) => {
    const access = projectAccess(c, c.req.param("id"));
    if ("status" in access) return c.json({ error: access.error }, access.status);
    try {
      return c.json(state.merges.diff(access.project.id, c.req.param("mergeId")));
    } catch (err) {
      return mergeHttpError(c, err);
    }
  });

  app.post("/api/projects/:id/merges/:mergeId/approve", (c) => {
    const access = projectAccess(c, c.req.param("id"));
    if ("status" in access) return c.json({ error: access.error }, access.status);
    try {
      return c.json({
        merge: state.merges.decide(access.project.id, c.req.param("mergeId"), access.user, true),
      });
    } catch (err) {
      return mergeHttpError(c, err);
    }
  });

  app.post("/api/projects/:id/merges/:mergeId/reject", (c) => {
    const access = projectAccess(c, c.req.param("id"));
    if ("status" in access) return c.json({ error: access.error }, access.status);
    try {
      return c.json({
        merge: state.merges.decide(access.project.id, c.req.param("mergeId"), access.user, false),
      });
    } catch (err) {
      return mergeHttpError(c, err);
    }
  });

  app.post("/api/projects/:id/merges/:mergeId/queue", (c) => {
    const access = projectAccess(c, c.req.param("id"));
    if ("status" in access) return c.json({ error: access.error }, access.status);
    try {
      return c.json({
        merge: state.merges.enqueue(access.project.id, c.req.param("mergeId"), access.user),
      });
    } catch (err) {
      return mergeHttpError(c, err);
    }
  });

  app.post("/api/projects/:id/merges/:mergeId/cancel", (c) => {
    const access = projectAccess(c, c.req.param("id"));
    if ("status" in access) return c.json({ error: access.error }, access.status);
    try {
      return c.json({
        merge: state.merges.cancel(access.project.id, c.req.param("mergeId"), access.user),
      });
    } catch (err) {
      return mergeHttpError(c, err);
    }
  });

  // --- Sprints y publicación en GitHub/mirror (F2.5) -----------------------

  function sprintHttpError(c: Context<Env>, err: unknown) {
    if (err instanceof SprintError) return c.json({ error: err.message }, err.status);
    return c.json({ error: (err as Error).message || "error interno" }, 500);
  }

  app.get("/api/projects/:id/sprints", (c) => {
    const access = projectAccess(c, c.req.param("id"));
    if ("status" in access) return c.json({ error: access.error }, access.status);
    try {
      return c.json(state.sprints.status(access.project.id, access.user));
    } catch (err) {
      return sprintHttpError(c, err);
    }
  });

  app.post("/api/projects/:id/sprints", async (c) => {
    const access = projectAccess(c, c.req.param("id"));
    if ("status" in access) return c.json({ error: access.error }, access.status);
    if (!isProjectAdmin(access)) {
      return c.json({ error: "solo owner/admin del servidor o del proyecto pueden abrir un sprint" }, 403);
    }
    const body = (await c.req.json().catch(() => ({}))) as { name?: unknown };
    try {
      const sprint = state.sprints.start(access.project.id, access.user, { name: body.name });
      return c.json({ sprint }, 201);
    } catch (err) {
      return sprintHttpError(c, err);
    }
  });

  app.post("/api/projects/:id/sprints/close", async (c) => {
    const access = projectAccess(c, c.req.param("id"));
    if ("status" in access) return c.json({ error: access.error }, access.status);
    if (!isProjectAdmin(access)) {
      return c.json({ error: "solo owner/admin del servidor o del proyecto pueden cerrar un sprint" }, 403);
    }
    const body = (await c.req.json().catch(() => ({}))) as { sprintId?: unknown };
    try {
      const result = state.sprints.close(access.project.id, access.user, {
        ...(typeof body.sprintId === "string" && body.sprintId ? { sprintId: body.sprintId } : {}),
      });
      return c.json(result);
    } catch (err) {
      return sprintHttpError(c, err);
    }
  });

  app.put("/api/projects/:id/remote", async (c) => {
    const access = projectAccess(c, c.req.param("id"));
    if ("status" in access) return c.json({ error: access.error }, access.status);
    if (!isProjectAdmin(access)) {
      return c.json({ error: "solo owner/admin del servidor o del proyecto pueden configurar el remoto" }, 403);
    }
    const body = (await c.req.json().catch(() => ({}))) as { url?: unknown };
    try {
      const remoteUrl = state.sprints.setRemote(access.project.id, access.user, body.url ?? null);
      return c.json({ remoteUrl });
    } catch (err) {
      return sprintHttpError(c, err);
    }
  });

  app.post("/api/projects/:id/sprints/push", async (c) => {
    const access = projectAccess(c, c.req.param("id"));
    if ("status" in access) return c.json({ error: access.error }, access.status);
    if (!isProjectAdmin(access)) {
      return c.json({ error: "solo owner/admin del servidor o del proyecto pueden publicar un sprint" }, 403);
    }
    const body = (await c.req.json().catch(() => ({}))) as { sprintId?: unknown };
    try {
      const result = state.sprints.push(access.project.id, access.user, {
        ...(typeof body.sprintId === "string" && body.sprintId ? { sprintId: body.sprintId } : {}),
      });
      return c.json(result);
    } catch (err) {
      return sprintHttpError(c, err);
    }
  });

  app.get("/api/info", (c) =>
    c.json({
      name: "Fragua",
      version: "0.1.0",
      workspace: state.config.workspace,
      defaultModel: state.config.defaultModel,
      autoApprove: state.config.autoApprove,
      runtime: state.runtime.status(),
      helper: state.runtime.helperStatus(),
      helperConfig: state.helperConfig(),
      llamaUpdate: state.llamaUpdate,
      llamaInstall: state.llamaInstall,
      binary: state.runtime.supervisor.resolveBinary() ?? null,
    }),
  );

  app.get("/api/models", (c) => {
    const user = c.get("user");
    const global: ModelInfo[] = state.registry
      .list()
      .map((m) => ({ ...m, scope: "global" as const }));
    const mine: ModelInfo[] = user
      ? state.userProviders.list(user.id).flatMap((p) =>
          p.models.map((m) => ({
            ref: `mine/${p.id}/${m.id}`,
            provider: "mine",
            model: m.id,
            label: `${p.label} · ${m.label ?? m.id}`,
            scope: "mine" as const,
            vision: m.vision === true,
          })),
        )
      : [];
    return c.json({
      models: [...global, ...mine],
      local: state.runtime.list(),
      runtime: state.runtime.status(),
      helper: state.runtime.helperStatus(),
      helperConfig: state.helperConfig(),
      llamaUpdate: state.llamaUpdate,
      llamaInstall: state.llamaInstall,
    });
  });

  // Navegador de GGUF en el equipo servidor para «Usar un modelo ya descargado».
  app.get("/api/models/browse", async (c) => {
    const denied = requireServer(c, "owner", "admin");
    if (denied) return denied;
    try {
      const result = await browseModels(c.req.query("path"), state.config.workspace);
      return c.json(result);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  app.get("/api/hardware", async (c) => {
    const profile = await detectHardware({
      binaryPath: state.runtime.supervisor.resolveBinary(),
      home: homeDir(),
    });
    return c.json(buildReport(profile, state.runtime.list()));
  });

  // Uso en vivo de la GPU para el dashboard (solo lectura, cacheado unos segundos).
  app.get("/api/gpu", async (c) => {
    const now = Date.now();
    if (!gpuCache || now - gpuCache.at > 4000) {
      gpuCache = { at: now, usage: await readGpuUsage() };
    }
    return c.json({ usage: gpuCache.usage, detectedAt: gpuCache.at });
  });

  app.get("/api/models/events", (c) =>
    streamSSE(c, async (stream) => {
      let closed = false;
      const unsubscribe = state.onModels((event) => {
        void stream.writeSSE({ data: JSON.stringify(event) }).catch(() => {
          closed = true;
        });
      });
      stream.onAbort(() => {
        closed = true;
        unsubscribe();
      });
      while (!closed) {
        await stream.sleep(15000);
        if (closed) break;
        try {
          await stream.writeSSE({ event: "ping", data: "{}" });
        } catch {
          break;
        }
      }
    }),
  );

  // --- Ayudante en RAM (F3.6): config y ciclo de vida (owner/admin) ---------

  app.put("/api/models/helper/config", async (c) => {
    const denied = requireServer(c, "owner", "admin");
    if (denied) return denied;
    const body = (await c.req.json().catch(() => null)) as unknown;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "cuerpo inválido" }, 400);
    }
    const raw = body as Record<string, unknown>;
    const allowed = new Set(["modelId", "context", "threads", "port", "autostart"]);
    for (const key of Object.keys(raw)) {
      if (!allowed.has(key)) {
        return c.json({ error: `campo no permitido en helper: ${key}` }, 400);
      }
    }
    const next: HelperConfig = { ...state.helperConfig() };
    if ("modelId" in raw) {
      if (raw.modelId === null || raw.modelId === "") {
        delete next.modelId;
      } else if (typeof raw.modelId === "string") {
        const id = raw.modelId.trim();
        if (!id) {
          delete next.modelId;
        } else {
          const model = state.runtime.get(id);
          if (!model) return c.json({ error: `Modelo desconocido: ${id}` }, 404);
          if (!model.downloaded) {
            return c.json({ error: `El modelo ${id} no está descargado` }, 400);
          }
          next.modelId = id;
        }
      } else {
        return c.json({ error: "modelId debe ser texto o null" }, 400);
      }
    }
    if ("context" in raw) {
      const n = raw.context;
      if (typeof n !== "number" || !Number.isInteger(n) || n < 512 || n > 131_072) {
        return c.json({ error: "context debe ser un entero entre 512 y 131072" }, 400);
      }
      next.context = n;
    }
    if ("threads" in raw) {
      const n = raw.threads;
      const maxThreads = Math.max(1, availableParallelism());
      if (
        typeof n !== "number" ||
        !Number.isInteger(n) ||
        n < 1 ||
        n > maxThreads
      ) {
        return c.json(
          { error: `threads debe ser un entero entre 1 y ${maxThreads}` },
          400,
        );
      }
      next.threads = n;
    }
    if ("port" in raw) {
      const n = raw.port;
      if (typeof n !== "number" || !Number.isInteger(n) || n < 1024 || n > 65_535) {
        return c.json({ error: "port debe ser un entero entre 1024 y 65535" }, 400);
      }
      next.port = n;
    }
    if ("autostart" in raw) {
      if (typeof raw.autostart !== "boolean") {
        return c.json({ error: "autostart debe ser booleano" }, 400);
      }
      next.autostart = raw.autostart;
    }
    state.updateConfig({ local: { helper: next } });
    return c.json({ helperConfig: state.helperConfig() });
  });

  app.post("/api/models/helper/load", (c) => {
    const denied = requireServer(c, "owner", "admin");
    if (denied) return denied;
    const cfg = state.helperConfig();
    if (!cfg.modelId) {
      return c.json({ error: "Elige un modelo para el ayudante en RAM" }, 400);
    }
    const model = state.runtime.get(cfg.modelId);
    if (!model) return c.json({ error: `Modelo desconocido: ${cfg.modelId}` }, 404);
    if (!model.downloaded) {
      return c.json({ error: `El modelo ${cfg.modelId} no está descargado` }, 400);
    }
    void state.runtime
      .loadHelper(cfg.modelId, {
        context: cfg.context,
        threads: cfg.threads,
        port: cfg.port,
      })
      .catch((err) => state.logHelper(`ayudante: ${(err as Error).message}`));
    return c.json({ started: true }, 202);
  });

  app.post("/api/models/helper/unload", (c) => {
    const denied = requireServer(c, "owner", "admin");
    if (denied) return denied;
    void state.runtime
      .unloadHelper()
      .catch((err) => state.logHelper(`ayudante: ${(err as Error).message}`));
    return c.json({ ok: true });
  });

  app.post("/api/models/:id/download", (c) => {
    const denied = requireServer(c, "owner", "admin");
    if (denied) return denied;
    const id = c.req.param("id");
    if (!state.runtime.get(id)) return c.json({ error: `Modelo desconocido: ${id}` }, 404);
    if (state.runtime.isDownloading(id)) {
      return c.json({ error: "ya hay una descarga en curso" }, 409);
    }
    void state.runtime.download(id).catch((err) => state.log(`descarga: ${err.message}`));
    return c.json({ started: true }, 202);
  });

  app.post("/api/models/:id/cancel", (c) => {
    const denied = requireServer(c, "owner", "admin");
    if (denied) return denied;
    state.runtime.cancelDownload(c.req.param("id"));
    return c.json({ ok: true });
  });

  app.post("/api/models/:id/load", (c) => {
    const denied = requireServer(c, "owner", "admin");
    if (denied) return denied;
    if (state.installing) {
      return c.json({ error: "hay una instalación/actualización de llama.cpp en curso" }, 409);
    }
    if (state.runtime.status().state === "loading") {
      return c.json({ error: "ya hay una carga de modelo en curso" }, 409);
    }
    const id = c.req.param("id");
    void state.runtime.load(id).catch((err) => state.log(`carga: ${err.message}`));
    return c.json({ started: true }, 202);
  });

  app.post("/api/models/unload", (c) => {
    const denied = requireServer(c, "owner", "admin");
    if (denied) return denied;
    void state.runtime.unload();
    return c.json({ ok: true });
  });

  app.post("/api/models/stop", (c) => {
    const denied = requireServer(c, "owner", "admin");
    if (denied) return denied;
    void state.runtime
      .unloadAll()
      .catch((err) => state.log(`parar servicio: ${(err as Error).message}`));
    return c.json({ ok: true });
  });

  app.post("/api/models/custom", async (c) => {
    const denied = requireServer(c, "owner", "admin");
    if (denied) return denied;
    const body = (await c.req.json().catch(() => ({}))) as {
      repo?: string;
      file?: string;
      mmproj?: string;
      label?: string;
      context?: number;
      vision?: boolean;
    };
    if (!body.repo) return c.json({ error: "falta repo" }, 400);
    const model = await state.runtime.addCustom({
      repo: body.repo,
      file: body.file,
      mmproj: body.mmproj,
      label: body.label,
      context: body.context,
      vision: body.vision,
    });
    return c.json({ model });
  });

  app.delete("/api/models/:id", (c) => {
    const denied = requireServer(c, "owner", "admin");
    if (denied) return denied;
    const id = c.req.param("id");
    const helper = state.helperConfig();
    if (helper.modelId === id) {
      delete helper.modelId;
      state.updateConfig({ local: { helper } });
    }
    state.runtime.remove(id);
    return c.json({ ok: true });
  });

  app.post("/api/models/import", async (c) => {
    const denied = requireServer(c, "owner", "admin");
    if (denied) return denied;
    const body = (await c.req.json().catch(() => ({}))) as {
      path?: string;
      mmprojPath?: string;
      label?: string;
      context?: number;
    };
    if (!body.path) return c.json({ error: "falta la ruta del archivo" }, 400);
    try {
      const model = await state.runtime.importModel({
        path: body.path,
        mmprojPath: body.mmprojPath,
        label: body.label,
        context: body.context,
      });
      return c.json({ model });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  app.post("/api/models/binary/check-update", async (c) => {
    const denied = requireServer(c, "owner", "admin");
    if (denied) return denied;
    const llamaUpdate = await state.checkLlamaUpdate();
    return c.json({ llamaUpdate });
  });

  app.post("/api/models/binary/install", async (c) => {
    const denied = requireServer(c, "owner", "admin");
    if (denied) return denied;
    const body = (await c.req.json().catch(() => ({}))) as {
      backend?: "auto" | "cuda" | "vulkan" | "cpu";
    };
    if (!state.startInstall(body.backend ?? "auto")) {
      return c.json({ error: "ya hay una instalación/actualización de llama.cpp en curso" }, 409);
    }
    return c.json({ started: true }, 202);
  });

  // --- Sesiones (propias + chats compartidos de proyectos) -----------------

  app.get("/api/sessions", (c) => {
    const user = c.get("user");
    const projectIds = user
      ? state.team.listProjectsForUser(user.id).map((p) => p.id)
      : [];
    return c.json({ sessions: state.sessions.list(user?.id ?? null, projectIds) });
  });

  app.post("/api/sessions", async (c) => {
    const user = c.get("user");
    const body = (await c.req.json().catch(() => ({}))) as {
      model?: string;
      mode?: Mode;
      title?: string;
      projectId?: string | null;
      scope?: unknown;
      specialties?: unknown;
      paths?: unknown;
    };
    let project: Project | null = null;
    if (body.projectId) {
      if (!user) {
        return c.json({ error: "necesitas una cuenta para tareas de proyecto" }, 401);
      }
      project = state.team.getProject(body.projectId) ?? null;
      if (!project) return c.json({ error: "proyecto no encontrado" }, 404);
      if (!state.team.getMembership(project.id, user.id)) {
        return c.json({ error: "sin acceso al proyecto" }, 403);
      }
    }
    if (project && user) {
      let paths: string[] | undefined;
      if (body.paths !== undefined) {
        if (!Array.isArray(body.paths) || body.paths.some((p) => typeof p !== "string")) {
          return c.json({ error: "«paths» debe ser una lista de strings" }, 400);
        }
        paths = body.paths as string[];
      }
      try {
        const session = createTaskSession({
          user,
          project,
          title: body.title,
          model: body.model,
          mode: body.mode,
          scope: body.scope,
          specialties:
            body.specialties !== undefined
              ? normalizeSpecialties(body.specialties)
              : undefined,
          paths,
        });
        return c.json({ session }, 201);
      } catch (err) {
        if (err instanceof ScopeError) return c.json({ error: err.message }, err.status);
        return c.json({ error: (err as Error).message }, 500);
      }
    }
    const session = state.sessions.create({
      model: body.model || state.config.defaultModel,
      mode: body.mode === "plan" ? "plan" : "build",
      title: body.title,
      ownerId: user?.id ?? null,
      actorId: user?.id ?? null,
      actorKind: "human",
    });
    return c.json({ session }, 201);
  });

  app.get("/api/sessions/:id", (c) => {
    const session = accessibleSession(c, c.req.param("id"));
    if (!session) return c.json({ error: "no encontrada" }, 404);
    const running = [...state.runs.values()].some((run) => run.sessionId === session.id);
    return c.json({ session, messages: state.sessions.messages(session.id), running });
  });

  app.patch("/api/sessions/:id", async (c) => {
    const id = c.req.param("id");
    const session = accessibleSession(c, id);
    if (!session) return c.json({ error: "no encontrada" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as Partial<{
      title: string;
      model: string;
      mode: Mode;
    }>;
    const patch: Partial<Pick<Session, "title" | "model" | "mode">> = {};
    if (typeof body.title === "string") patch.title = body.title;
    if (typeof body.model === "string" && body.model.trim()) patch.model = body.model;
    if (body.mode === "plan" || body.mode === "build") patch.mode = body.mode;
    state.sessions.update(id, patch);
    return c.json({ session: state.sessions.get(id) });
  });

  app.delete("/api/sessions/:id", (c) => {
    const id = c.req.param("id");
    const session = ownedSession(c, id);
    if (!session) return c.json({ error: "no encontrada" }, 404);
    state.sessions.delete(id);
    cleanupSessionArtifacts(session);
    return c.json({ ok: true });
  });

  const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
  const MAX_ATTACHMENTS = 5;

  /**
   * Sube archivos a `<workspace>/.fragua/uploads/<sesión>/`. Se guardan en el
   * workspace a propósito: así el agente puede leerlos con read_file/bash.
   */
  app.post("/api/sessions/:id/attachments", async (c) => {
    const session = accessibleSession(c, c.req.param("id"));
    if (!session) return c.json({ error: "no encontrada" }, 404);
    const workspace = sessionWorkspace(session);

    let form: FormData;
    try {
      form = await c.req.formData();
    } catch {
      return c.json({ error: "se esperaba multipart/form-data" }, 400);
    }
    const files = form
      .getAll("files")
      .filter((value): value is File => typeof value !== "string");
    if (!files.length) return c.json({ error: "no se recibió ningún archivo" }, 400);
    if (files.length > MAX_ATTACHMENTS) {
      return c.json({ error: `máximo ${MAX_ATTACHMENTS} archivos por mensaje` }, 400);
    }

    const dir = path.join(workspace, ".fragua", "uploads", session.id);
    await fsp.mkdir(dir, { recursive: true });

    const saved: ChatAttachment[] = [];
    for (const file of files) {
      if (file.size > MAX_UPLOAD_BYTES) {
        return c.json({ error: `"${file.name}" supera el límite de 20 MB` }, 400);
      }
      const filename = await uniqueFileName(dir, safeFileName(file.name));
      const data = Buffer.from(await file.arrayBuffer());
      await fsp.writeFile(path.join(dir, filename), data);
      saved.push(
        await describeAttachment({
          dir,
          filename,
          displayName: file.name || filename,
          data,
          workspace,
          sessionId: session.id,
        }),
      );
    }
    return c.json({ attachments: saved });
  });

  /**
   * Inspecciona el archivo recién subido: detecta imágenes, extrae texto de
   * PDFs y, si es un escaneo, renderiza sus primeras páginas para visión.
   */
  async function describeAttachment(opts: {
    dir: string;
    filename: string;
    displayName: string;
    data: Buffer;
    workspace: string;
    sessionId: string;
  }): Promise<ChatAttachment> {
    const { dir, filename, displayName, data, workspace, sessionId } = opts;
    const rel = (name: string) =>
      path.posix.join(".fragua", "uploads", sessionId, name);
    const ext = path.extname(filename).toLowerCase();
    const base: ChatAttachment = {
      name: displayName,
      path: rel(filename),
      size: data.length,
    };

    if (IMAGE_EXTENSIONS.has(ext)) {
      return { ...base, kind: "image", mime: imageMime(filename) };
    }

    if (ext === ".pdf") {
      const text = await extractPdfText(data);
      const preview = previewFromText(text.text);
      if (preview) {
        await fsp.writeFile(path.join(dir, `${filename}.txt`), text.text, "utf8");
      }
      const rendered = await renderPdfPages(data, filename, dir, workspace);
      const attachment: ChatAttachment = {
        ...base,
        kind: "pdf",
        mime: "application/pdf",
        ...(preview ? { preview } : {}),
        ...(text.pages || rendered.pages
          ? { pages: text.pages || rendered.pages }
          : {}),
        ...(rendered.images.length ? { images: rendered.images } : {}),
      };
      // El PDF es caro de analizar: guardamos el resultado para los mensajes
      // siguientes sin repetir la extracción.
      await fsp
        .writeFile(
          path.join(dir, `${filename}.meta.json`),
          JSON.stringify({
            kind: attachment.kind,
            mime: attachment.mime,
            preview: attachment.preview,
            pages: attachment.pages,
            images: attachment.images,
            extracted: Boolean(preview),
          }),
          "utf8",
        )
        .catch(() => undefined);
      return attachment;
    }

    const preview = await readTextPreview(path.join(dir, filename), data.length);
    return { ...base, kind: "text", ...(preview ? { preview } : {}) };
  }

  /** Valida los adjuntos enviados en el chat y recupera su metadatos. */
  async function collectAttachments(
    sessionId: string,
    requested: { name?: string; path?: string }[] | undefined,
    workspace: string,
  ): Promise<ChatAttachment[]> {
    if (!requested?.length) return [];
    const uploadDir = path.join(workspace, ".fragua", "uploads", sessionId);
    const out: ChatAttachment[] = [];

    for (const item of requested.slice(0, MAX_ATTACHMENTS)) {
      if (typeof item?.path !== "string") continue;
      const full = path.resolve(workspace, item.path);
      // Solo archivos subidos para ESTA sesión: evita leer rutas arbitrarias.
      const relToUploads = path.relative(uploadDir, full);
      if (!relToUploads || relToUploads.startsWith("..") || path.isAbsolute(relToUploads)) {
        continue;
      }
      let info;
      try {
        info = await fsp.stat(full);
      } catch {
        continue;
      }
      if (!info.isFile()) continue;

      const base: ChatAttachment = {
        name: typeof item.name === "string" && item.name ? item.name : path.basename(full),
        path: path.relative(workspace, full).split(path.sep).join("/"),
        size: info.size,
      };
      const meta = await readAttachmentMeta(uploadDir, path.basename(full));
      if (meta) {
        const images = safeUploadPaths(meta.images, uploadDir, workspace);
        out.push({
          ...base,
          kind: meta.kind === "pdf" ? "pdf" : meta.kind === "image" ? "image" : "text",
          ...(meta.mime ? { mime: meta.mime } : {}),
          ...(meta.preview?.trim() ? { preview: meta.preview } : {}),
          ...(typeof meta.pages === "number" ? { pages: meta.pages } : {}),
          ...(images.length ? { images } : {}),
        });
        continue;
      }

      const ext = path.extname(full).toLowerCase();
      if (IMAGE_EXTENSIONS.has(ext)) {
        out.push({ ...base, kind: "image", mime: imageMime(full) });
        continue;
      }
      if (ext === ".pdf") {
        // PDF subido antes de este cambio: se extrae ahora (una sola vez).
        const data = await fsp.readFile(full);
        const text = await extractPdfText(data);
        out.push({
          ...base,
          kind: "pdf",
          mime: "application/pdf",
          ...(previewFromText(text.text) ? { preview: previewFromText(text.text) } : {}),
          ...(text.pages ? { pages: text.pages } : {}),
        });
        continue;
      }
      const preview = await readTextPreview(full, info.size);
      out.push({
        ...base,
        kind: "text",
        ...(preview ? { preview } : {}),
      });
    }
    return out;
  }

  app.post("/api/sessions/:id/chat", async (c) => {
    const session = accessibleSession(c, c.req.param("id"));
    if (!session) return c.json({ error: "no encontrada" }, 404);
    if ([...state.runs.values()].some((r) => r.sessionId === session.id)) {
      return c.json({ error: "ya hay una ejecución en curso" }, 409);
    }
    const workspace = sessionWorkspace(session);

    const body = (await c.req.json().catch(() => ({}))) as {
      text?: string;
      model?: string;
      mode?: Mode;
      attachments?: { name?: string; path?: string }[];
    };
    const text = (body.text ?? "").trim();
    const attachments = await collectAttachments(session.id, body.attachments, workspace);
    if (!text && !attachments.length) return c.json({ error: "mensaje vacío" }, 400);

    const model = body.model || session.model;
    const mode: Mode = body.mode === "plan" ? "plan" : body.mode === "build" ? "build" : session.mode;

    let resolved: ReturnType<typeof resolveModel>;
    try {
      resolved = resolveModel(model, c.get("user")?.id);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }

    const vision = resolved.info.vision === true;
    for (const attachment of attachments) {
      if (attachment.kind === "image" && !vision) {
        return c.json(
          {
            error:
              `El modelo "${resolved.info.label}" no tiene visión: no puede leer imágenes. ` +
              `Elige un modelo marcado como visión en «Mi IA» o quita la imagen.`,
          },
          400,
        );
      }
      if (attachment.kind === "pdf" && !attachment.preview?.trim()) {
        if (!vision) {
          return c.json(
            {
              error:
                `"${attachment.name}" es un PDF escaneado (sin capa de texto). ` +
                `Necesita un modelo con visión para leerlo como imágenes.`,
            },
            400,
          );
        }
        if (!attachment.images?.length) {
          return c.json(
            { error: `No se pudieron renderizar las páginas de "${attachment.name}".` },
            400,
          );
        }
      }
    }

    state.sessions.append(session.id, {
      role: "user",
      text,
      ...(attachments.length ? { attachments } : {}),
    });
    if (session.title === "Nueva sesión") {
      const title = text.slice(0, 60) || attachments.map((a) => a.name).join(", ").slice(0, 60);
      state.sessions.update(session.id, { title, model, mode });
    } else if (model !== session.model || mode !== session.mode) {
      state.sessions.update(session.id, { model, mode });
    }

    const messages = state.sessions.messages(session.id);
    const run = new Run(session.id, messages);
    state.runs.set(run.id, run);
    const base = messages.length;

    const user = c.get("user");
    const privileged = isOwnerOrAdminFor(session, user);
    const scope = scopeForSession(session);
    const actorId = session.actorId ?? session.ownerId ?? user?.id ?? null;
    // En tareas de proyecto, un member no hereda el autoApprove global.
    const autoApprove =
      state.config.autoApprove && (!session.projectId || privileged);
    const claimsGate =
      session.projectId && actorId
        ? {
            acquire: (input: {
              projectId: string;
              sessionId: string;
              actorId: string;
              pathKey: string;
              reason?: string | null;
            }) =>
              state.claims.acquire({
                projectId: input.projectId,
                sessionId: input.sessionId,
                userId: input.actorId,
                ownerKind: session.actorKind ?? "human",
                pathKey: input.pathKey,
                reason: input.reason ?? null,
              }),
          }
        : undefined;

    const helperAvailable =
      state.runtime.helperStatus().state === "ready" &&
      resolved.info.provider !== "helper";
    const tools = helperAvailable
      ? state.tools
      : state.tools.filter((t) => t.name !== "ask_helper");
    const helperNote = helperAvailable
      ? "Hay un ayudante cargado en RAM/CPU. Puedes consultarlo con ask_helper cuando lo consideres útil; " +
        "es solo texto, sin archivos, herramientas ni visión, y la decisión de llamarlo es tuya."
      : undefined;

    void (async () => {
      const heartbeat = session.projectId
        ? setInterval(() => {
            state.team.renewClaimsForSession(session.id, state.claims.ttlMs);
          }, claimHeartbeatMs)
        : undefined;
      try {
        await runAgent({
          provider: resolved.provider,
          model: resolved.model,
          system: buildSystemPrompt({
            workspace,
            mode,
            extra: [state.config.systemExtra, helperNote].filter(Boolean).join("\n\n") || undefined,
          }),
          messages,
          tools,
          vision,
          ctx: {
            workspace,
            mode,
            autoApprove,
            signal: run.ac.signal,
            onEvent: (event) => run.emit(event),
            approve: (req) => run.waitApproval(req.approvalId),
            isOwnerOrAdmin: privileged,
            audit: (action, detail) =>
              state.team.audit({
                projectId: session.projectId ?? null,
                userId: user?.id ?? session.ownerId,
                sessionId: session.id,
                action,
                detail,
              }),
            ...(scope ? { scope } : {}),
            ...(session.projectId ? { projectId: session.projectId } : {}),
            sessionId: session.id,
            ...(actorId ? { actorId } : {}),
            ...(claimsGate ? { claims: claimsGate } : {}),
          },
        });
      } catch (err) {
        run.emit({ type: "error", message: (err as Error).message });
      } finally {
        if (heartbeat) clearInterval(heartbeat);
        if (run.ac.signal.aborted) releaseSessionClaims(session, "run_cancel");
        for (const message of run.messages.slice(base)) {
          state.sessions.append(session.id, message);
        }
        run.close();
        state.runs.delete(run.id);
      }
    })();

    return streamSSE(c, async (stream) => {
      stream.onAbort(() => run.cancel());
      await stream.writeSSE({
        data: JSON.stringify({ type: "run_start", runId: run.id }),
      });
      while (true) {
        const event = await run.next();
        if (!event) break;
        await stream.writeSSE({ data: JSON.stringify(event) });
      }
      await stream.writeSSE({ event: "end", data: "{}" });
    });
  });

  app.post("/api/runs/:runId/approve", async (c) => {
    const run = state.runs.get(c.req.param("runId"));
    if (!run || !accessibleSession(c, run.sessionId)) {
      return c.json({ error: "run no encontrado" }, 404);
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      approvalId?: string;
      approved?: boolean;
    };
    if (!body.approvalId) return c.json({ error: "falta approvalId" }, 400);
    const ok = run.resolveApproval(body.approvalId, Boolean(body.approved));
    return c.json({ ok });
  });

  app.post("/api/runs/:runId/cancel", (c) => {
    const run = state.runs.get(c.req.param("runId"));
    if (!run || !accessibleSession(c, run.sessionId)) {
      return c.json({ error: "run no encontrado" }, 404);
    }
    run.cancel();
    const session = state.sessions.get(run.sessionId);
    if (session) releaseSessionClaims(session, "run_cancel");
    return c.json({ ok: true });
  });

  app.get("/api/workspace", async (c) => {
    const user = c.get("user");
    const sessionId = c.req.query("sessionId");
    const projectId = c.req.query("projectId");
    let root = state.config.workspace;
    if (sessionId) {
      const session = accessibleSession(c, sessionId);
      if (!session) return c.json({ error: "sesión no encontrada" }, 404);
      root = sessionWorkspace(session);
    } else if (projectId) {
      const project = state.team.getProject(projectId);
      if (!project) return c.json({ error: "proyecto no encontrado" }, 404);
      if (user) {
        if (!state.team.getMembership(projectId, user.id)) {
          return c.json({ error: "sin acceso al proyecto" }, 404);
        }
      } else if (state.team.hasUsers()) {
        return c.json({ error: "no autenticado" }, 401);
      }
      root = project.workspacePath;
    } else if (state.team.hasUsers() && (!user || user.serverRole === "member")) {
      // Un miembro no puede espiar el workspace global: debe indicar proyecto o tarea.
      return c.json({ error: "indica projectId o sessionId" }, 403);
    }
    const entries = await tree(root, root, 0);
    return c.json({ root, entries });
  });

  app.get("/api/config", (c) =>
    c.json({
      config: publicConfig(),
      providers: state.config.providers.map((p) => ({
        id: p.id,
        kind: p.kind,
        baseURL: p.baseURL,
        models: p.models,
        hasKey: Boolean(p.apiKey || (p.apiKeyEnv && process.env[p.apiKeyEnv])),
      })),
    }),
  );

  app.patch("/api/config", async (c) => {
    const denied = requireServer(c, "owner");
    if (denied) return denied;
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const allowed = new Set([
      "workspace",
      "autoApprove",
      "defaultModel",
      "systemExtra",
    ]);
    for (const key of Object.keys(body)) {
      if (!allowed.has(key)) {
        return c.json({ error: `campo no permitido en config: ${key}` }, 400);
      }
    }
    const patch: Partial<{
      workspace: string;
      autoApprove: boolean;
      defaultModel: string;
      systemExtra: string;
    }> = {};
    if (body.workspace !== undefined) {
      if (typeof body.workspace !== "string" || !body.workspace.trim()) {
        return c.json({ error: "workspace debe ser una ruta no vacía" }, 400);
      }
      patch.workspace = path.resolve(body.workspace.trim());
    }
    if (body.autoApprove !== undefined) {
      if (typeof body.autoApprove !== "boolean") {
        return c.json({ error: "autoApprove debe ser booleano" }, 400);
      }
      patch.autoApprove = body.autoApprove;
    }
    if (body.defaultModel !== undefined) {
      if (typeof body.defaultModel !== "string" || !body.defaultModel.trim()) {
        return c.json({ error: "defaultModel debe ser un texto no vacío" }, 400);
      }
      patch.defaultModel = body.defaultModel.trim();
    }
    if (body.systemExtra !== undefined) {
      if (typeof body.systemExtra !== "string") {
        return c.json({ error: "systemExtra debe ser texto" }, 400);
      }
      patch.systemExtra = body.systemExtra;
    }
    if (!Object.keys(patch).length) {
      return c.json({ error: "sin cambios válidos" }, 400);
    }
    const next = state.updateConfig(patch);
    return c.json({ config: { ...next, providers: next.providers.map(({ apiKey: _apiKey, ...p }) => p) } });
  });

  return app;
}

interface TreeEntry {
  name: string;
  path: string;
  type: "dir" | "file";
  children?: TreeEntry[];
}

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"]);

/** Extracto legible de un texto (máx. 60 líneas / 6000 caracteres). */
function previewFromText(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  return trimmed.split(/\r?\n/).slice(0, 60).join("\n").slice(0, 6000);
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function normalizeProviderModels(input: unknown): UserProviderModel[] {
  if (!Array.isArray(input)) return [];
  const out: UserProviderModel[] = [];
  for (const raw of input) {
    if (typeof raw === "string") {
      const id = raw.trim();
      if (id) out.push({ id });
      continue;
    }
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id) continue;
    out.push({
      id,
      ...(typeof item.label === "string" && item.label ? { label: item.label } : {}),
      ...(item.vision === true ? { vision: true } : {}),
      ...(typeof item.context === "number" ? { context: item.context } : {}),
    });
  }
  return out;
}

interface AttachmentMeta {
  kind?: string;
  mime?: string;
  preview?: string;
  pages?: number;
  images?: string[];
  extracted?: boolean;
}

async function readAttachmentMeta(
  dir: string,
  filename: string,
): Promise<AttachmentMeta | undefined> {
  try {
    const raw = await fsp.readFile(path.join(dir, `${filename}.meta.json`), "utf8");
    const data = JSON.parse(raw) as AttachmentMeta;
    return data && typeof data === "object" ? data : undefined;
  } catch {
    return undefined;
  }
}

/** Deja solo las rutas de imagen que están dentro de los uploads de la sesión. */
function safeUploadPaths(
  images: string[] | undefined,
  uploadDir: string,
  workspace: string,
): string[] {
  if (!Array.isArray(images)) return [];
  return images.filter((image) => {
    if (typeof image !== "string") return false;
    const full = path.resolve(workspace, image);
    const rel = path.relative(uploadDir, full);
    return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
  });
}

/** Nombre de archivo inocuo: sin rutas ni caracteres reservados de Windows. */
function safeFileName(input: string): string {
  const base = path.basename(input.replace(/\\/g, "/"));
  const cleaned = base
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/^\.+/, "")
    .trim();
  return (cleaned || "archivo").slice(0, 120);
}

/** Añade " (2)", " (3)"… si ya existe un archivo con ese nombre. */
async function uniqueFileName(dir: string, name: string): Promise<string> {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length) || "archivo";
  let candidate = name;
  for (let i = 2; i < 1000; i++) {
    try {
      await fsp.access(path.join(dir, candidate));
      candidate = `${stem} (${i})${ext}`;
    } catch {
      return candidate;
    }
  }
  return `${stem} (${Date.now()})${ext}`;
}

/** Primeras líneas de un archivo de texto; `undefined` si es binario. */
async function readTextPreview(
  file: string,
  size: number,
): Promise<string | undefined> {
  const length = Math.min(size, 8192);
  if (!length) return undefined;
  const handle = await fsp.open(file, "r");
  try {
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, 0);
    if (buffer.includes(0)) return undefined;
    const text = buffer
      .toString("utf8")
      // Cortar en mitad de un carácter multibyte deja U+FFFD al final.
      .replace(/\uFFFD/g, "")
      .split(/\r?\n/)
      .slice(0, 60)
      .join("\n");
    return text.slice(0, 6000);
  } finally {
    await handle.close();
  }
}

async function tree(root: string, dir: string, depth: number): Promise<TreeEntry[]> {
  if (depth > 2) return [];
  const skip = new Set(["node_modules", ".git", "dist", ".next", "target", ".venv"]);
  let entries: Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: TreeEntry[] = [];
  for (const entry of entries.slice(0, 200)) {
    if (skip.has(entry.name) || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(root, full).replace(/\\/g, "/");
    if (entry.isDirectory()) {
      out.push({ name: entry.name, path: rel, type: "dir", children: await tree(root, full, depth + 1) });
    } else {
      out.push({ name: entry.name, path: rel, type: "file" });
    }
  }
  return out.sort((a, b) =>
    a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1,
  );
}

export type { ToolCall };
