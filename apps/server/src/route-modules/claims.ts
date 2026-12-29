import type { App, RouteContext } from "./context.js";

export function registerClaimRoutes(app: App, ctx: RouteContext): void {
  const { state, projectAccess, isProjectAdmin, claimKeyParam } = ctx;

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
}

