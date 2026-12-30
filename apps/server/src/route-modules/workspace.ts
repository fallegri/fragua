import path from "node:path";
import type {
  ConcurrencyConfig,
  EscalationConfig,
  LocalConfig,
  VerifyConfig,
  VerifyCommandConfig,
} from "@fragua/core";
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
      "local",
      "verify",
      "escalation",
      "concurrency",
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
      local: Partial<LocalConfig>;
      verify: Partial<VerifyConfig>;
      escalation: Partial<EscalationConfig>;
      concurrency: Partial<ConcurrencyConfig>;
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

    // --- F5: concurrencia (`--parallel`), verificación y escalado ----------
    if (body.local !== undefined) {
      if (!body.local || typeof body.local !== "object" || Array.isArray(body.local)) {
        return c.json({ error: "local debe ser un objeto" }, 400);
      }
      const raw = body.local as Record<string, unknown>;
      const localAllowed = new Set([
        "llamaServerPath",
        "port",
        "ngl",
        "context",
        "parallel",
      ]);
      for (const key of Object.keys(raw)) {
        if (key === "helper") {
          return c.json(
            { error: "usa PUT /api/models/helper/config para configurar el ayudante" },
            400,
          );
        }
        if (!localAllowed.has(key)) {
          return c.json({ error: `campo no permitido en local: ${key}` }, 400);
        }
      }
      const localPatch: Partial<LocalConfig> = {};
      if (raw.llamaServerPath !== undefined) {
        if (typeof raw.llamaServerPath !== "string") {
          return c.json({ error: "llamaServerPath debe ser texto" }, 400);
        }
        localPatch.llamaServerPath = raw.llamaServerPath.trim() || undefined;
      }
      if (raw.port !== undefined) {
        if (
          typeof raw.port !== "number" ||
          !Number.isInteger(raw.port) ||
          raw.port < 1024 ||
          raw.port > 65_535
        ) {
          return c.json({ error: "port debe ser un entero entre 1024 y 65535" }, 400);
        }
        localPatch.port = raw.port;
      }
      if (raw.ngl !== undefined) {
        if (
          typeof raw.ngl !== "number" ||
          !Number.isInteger(raw.ngl) ||
          raw.ngl < 0 ||
          raw.ngl > 1000
        ) {
          return c.json({ error: "ngl debe ser un entero entre 0 y 1000" }, 400);
        }
        localPatch.ngl = raw.ngl;
      }
      if (raw.context !== undefined) {
        if (
          typeof raw.context !== "number" ||
          !Number.isInteger(raw.context) ||
          raw.context < 512 ||
          raw.context > 131_072
        ) {
          return c.json({ error: "context debe ser un entero entre 512 y 131072" }, 400);
        }
        localPatch.context = raw.context;
      }
      if (raw.parallel !== undefined) {
        if (
          typeof raw.parallel !== "number" ||
          !Number.isInteger(raw.parallel) ||
          raw.parallel < 1 ||
          raw.parallel > 32
        ) {
          return c.json({ error: "parallel debe ser un entero entre 1 y 32" }, 400);
        }
        localPatch.parallel = raw.parallel;
      }
      if (!Object.keys(localPatch).length) {
        return c.json({ error: "sin cambios válidos en local" }, 400);
      }
      patch.local = localPatch;
    }

    if (body.verify !== undefined) {
      if (!body.verify || typeof body.verify !== "object" || Array.isArray(body.verify)) {
        return c.json({ error: "verify debe ser un objeto" }, 400);
      }
      const raw = body.verify as Record<string, unknown>;
      const verifyAllowed = new Set([
        "enabled",
        "commands",
        "useManifestChecks",
        "timeoutMs",
      ]);
      for (const key of Object.keys(raw)) {
        if (!verifyAllowed.has(key)) {
          return c.json({ error: `campo no permitido en verify: ${key}` }, 400);
        }
      }
      const nextVerify: Partial<VerifyConfig> = {};
      if (raw.enabled !== undefined) {
        if (typeof raw.enabled !== "boolean") {
          return c.json({ error: "verify.enabled debe ser booleano" }, 400);
        }
        nextVerify.enabled = raw.enabled;
      }
      if (raw.useManifestChecks !== undefined) {
        if (typeof raw.useManifestChecks !== "boolean") {
          return c.json({ error: "verify.useManifestChecks debe ser booleano" }, 400);
        }
        nextVerify.useManifestChecks = raw.useManifestChecks;
      }
      if (raw.timeoutMs !== undefined) {
        if (
          typeof raw.timeoutMs !== "number" ||
          !Number.isInteger(raw.timeoutMs) ||
          raw.timeoutMs < 1000 ||
          raw.timeoutMs > 3_600_000
        ) {
          return c.json(
            { error: "verify.timeoutMs debe ser un entero entre 1000 y 3600000" },
            400,
          );
        }
        nextVerify.timeoutMs = raw.timeoutMs;
      }
      if (raw.commands !== undefined) {
        if (!Array.isArray(raw.commands)) {
          return c.json({ error: "verify.commands debe ser una lista" }, 400);
        }
        const commands: VerifyCommandConfig[] = [];
        for (const [index, item] of raw.commands.entries()) {
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            return c.json({ error: `verify.commands[${index}] debe ser un objeto` }, 400);
          }
          const cmdRaw = item as Record<string, unknown>;
          const name = typeof cmdRaw.name === "string" ? cmdRaw.name.trim() : "";
          const cmd = typeof cmdRaw.cmd === "string" ? cmdRaw.cmd.trim() : "";
          if (!name || !cmd) {
            return c.json(
              { error: `verify.commands[${index}] necesita name y cmd no vacíos` },
              400,
            );
          }
          if (
            cmdRaw.kind !== undefined &&
            cmdRaw.kind !== "lint" &&
            cmdRaw.kind !== "type" &&
            cmdRaw.kind !== "test"
          ) {
            return c.json(
              { error: `verify.commands[${index}].kind debe ser lint, type o test` },
              400,
            );
          }
          commands.push({
            name,
            cmd,
            ...(cmdRaw.kind ? { kind: cmdRaw.kind as VerifyCommandConfig["kind"] } : {}),
          });
        }
        nextVerify.commands = commands;
      }
      if (!Object.keys(nextVerify).length) {
        return c.json({ error: "sin cambios válidos en verify" }, 400);
      }
      patch.verify = nextVerify;
    }

    if (body.escalation !== undefined) {
      if (
        !body.escalation ||
        typeof body.escalation !== "object" ||
        Array.isArray(body.escalation)
      ) {
        return c.json({ error: "escalation debe ser un objeto" }, 400);
      }
      const raw = body.escalation as Record<string, unknown>;
      for (const key of Object.keys(raw)) {
        if (key !== "model") {
          return c.json({ error: `campo no permitido en escalation: ${key}` }, 400);
        }
      }
      if (raw.model !== undefined && raw.model !== null && typeof raw.model !== "string") {
        return c.json({ error: "escalation.model debe ser texto o null" }, 400);
      }
      patch.escalation = {
        model:
          typeof raw.model === "string" && raw.model.trim()
            ? raw.model.trim()
            : undefined,
      };
    }

    if (body.concurrency !== undefined) {
      if (
        !body.concurrency ||
        typeof body.concurrency !== "object" ||
        Array.isArray(body.concurrency)
      ) {
        return c.json({ error: "concurrency debe ser un objeto" }, 400);
      }
      const raw = body.concurrency as Record<string, unknown>;
      for (const key of Object.keys(raw)) {
        if (key !== "external" && key !== "helper") {
          return c.json({ error: `campo no permitido en concurrency: ${key}` }, 400);
        }
      }
      const nextConcurrency: Partial<ConcurrencyConfig> = {};
      if (raw.external !== undefined) {
        if (
          typeof raw.external !== "number" ||
          !Number.isInteger(raw.external) ||
          raw.external < 1 ||
          raw.external > 64
        ) {
          return c.json({ error: "concurrency.external debe ser un entero entre 1 y 64" }, 400);
        }
        nextConcurrency.external = raw.external;
      }
      if (raw.helper !== undefined) {
        if (
          typeof raw.helper !== "number" ||
          !Number.isInteger(raw.helper) ||
          raw.helper < 1 ||
          raw.helper > 16
        ) {
          return c.json({ error: "concurrency.helper debe ser un entero entre 1 y 16" }, 400);
        }
        nextConcurrency.helper = raw.helper;
      }
      if (!Object.keys(nextConcurrency).length) {
        return c.json({ error: "sin cambios válidos en concurrency" }, 400);
      }
      patch.concurrency = nextConcurrency;
    }

    if (!Object.keys(patch).length) {
      return c.json({ error: "sin cambios válidos" }, 400);
    }
    const next = state.updateConfig(patch);
    return c.json({ config: { ...next, providers: next.providers.map(({ apiKey: _apiKey, ...p }) => p) } });
  });
}

