import path from "node:path";
import type { App, RouteContext } from "./context.js";
import { tree } from "./utils.js";

export function registerWorkspaceRoutes(app: App, ctx: RouteContext): void {
  const { state, requireServer, accessibleSession, sessionWorkspace, publicConfig } = ctx;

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
}

