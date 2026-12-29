import {
  ScopeError,
  checkWrite,
  listAgentProfiles,
  normalizeClaimKey,
  normalizeSpecialties,
  parseScopeJson,
  patternCoveredBy,
  planOrchestration,
  readProjectManifest,
  writeForSpecialties,
  type Mode,
  type Scope,
  type Session,
} from "@fragua/core";
import type { App, RouteContext } from "./context.js";

export function registerTaskRoutes(app: App, ctx: RouteContext): void {
  const {
    state,
    projectAccess,
    taskAccess,
    isProjectAdmin,
    activeTaskConflicts,
    defaultTaskScope,
    scopeForSession,
    createTaskSession,
    cleanupSessionArtifacts,
    maxActiveTasks,
    expansionDefaultTtlMs,
  } = ctx;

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
}

