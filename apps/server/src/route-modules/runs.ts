import type { App, RouteContext } from "./context.js";

export function registerRunRoutes(app: App, ctx: RouteContext): void {
  const { state, accessibleSession, releaseSessionClaims } = ctx;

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
}

