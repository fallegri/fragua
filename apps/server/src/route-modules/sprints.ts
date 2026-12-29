import type { Context } from "hono";
import { SprintError } from "@fragua/core";
import type { App, Env, RouteContext } from "./context.js";

export function registerSprintRoutes(app: App, ctx: RouteContext): void {
  const { state, projectAccess, isProjectAdmin } = ctx;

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
}

