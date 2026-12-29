import type { Context } from "hono";
import { MergeError } from "@fragua/core";
import type { App, Env, RouteContext } from "./context.js";

export function registerMergeRoutes(app: App, ctx: RouteContext): void {
  const { state, projectAccess } = ctx;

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
}

