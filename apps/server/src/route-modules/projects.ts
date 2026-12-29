import { promises as fsp } from "node:fs";
import path from "node:path";
import {
  ScopeError,
  commitAllInWorktree,
  currentBranchAt,
  dirtyFiles,
  normalizeCapabilities,
  normalizeSpecialties,
  parseManifest,
  readProjectManifest,
  type ProjectManifest,
  type ProjectRole,
} from "@fragua/core";
import type { App, RouteContext } from "./context.js";

export function registerProjectRoutes(app: App, ctx: RouteContext): void {
  const { state, projectAccess, isProjectAdmin } = ctx;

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
}

