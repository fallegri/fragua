import { availableParallelism } from "node:os";
import { streamSSE } from "hono/streaming";
import {
  homeDir,
  normalizeParallel,
  type HelperConfig,
  type ModelInfo,
} from "@fragua/core";
import {
  buildReport,
  detectHardware,
  estimateParallelResources,
  readGpuUsage,
  resolveLoadContext,
  validateParallelBudget,
} from "@fragua/runtime";
import { browseModels } from "../model-browser.js";
import type { App, RouteContext } from "./context.js";

export function registerModelRoutes(app: App, ctx: RouteContext): void {
  const { state, requireServer } = ctx;
  let gpuCache: { at: number; usage: Awaited<ReturnType<typeof readGpuUsage>> } | null = null;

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
      local: state.config.local,
      verify: state.config.verify,
      escalation: state.config.escalation,
      concurrency: state.config.concurrency,
      queue: state.modelQueue.status(),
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
      queue: state.modelQueue.status(),
      concurrency: state.config.concurrency,
    });
  });

  // --- F5: cola/semáforo y auditoría de enrutamiento -----------------------

  app.get("/api/queue", (c) => c.json({ queue: state.modelQueue.status() }));

  app.get("/api/routing/events", (c) => {
    const sessionId = c.req.query("sessionId") || null;
    const projectId = c.req.query("projectId") || null;
    const user = c.get("user");
    if (state.team.hasUsers()) {
      if (sessionId) {
        if (!ctx.accessibleSession(c, sessionId)) {
          return c.json({ error: "sesión no encontrada" }, 404);
        }
      } else if (projectId) {
        if (!user || !state.team.getMembership(projectId, user.id)) {
          return c.json({ error: "sin acceso al proyecto" }, 403);
        }
      } else if (!user || (user.serverRole !== "owner" && user.serverRole !== "admin")) {
        return c.json({ error: "sin permiso" }, 403);
      }
    }
    const rawLimit = Number(c.req.query("limit") ?? 200);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 200;
    const events = state.team.listRoutingEvents({ sessionId, projectId, limit });
    const stats = state.team.routingStats({ sessionId, projectId });
    return c.json({ events, stats });
  });

  app.get("/api/models/parallel-estimate", async (c) => {
    const modelId = c.req.query("modelId") || undefined;
    const model = modelId ? state.runtime.get(modelId) : undefined;
    if (modelId && !model) {
      return c.json({ error: `Modelo desconocido: ${modelId}` }, 404);
    }
    const parallelRaw = Number(c.req.query("parallel"));
    const parallel =
      Number.isFinite(parallelRaw) && parallelRaw >= 1
        ? Math.floor(parallelRaw)
        : normalizeParallel(state.config.local.parallel);
    const contextRaw = Number(c.req.query("context"));
    const context =
      Number.isFinite(contextRaw) && contextRaw >= 1
        ? Math.floor(contextRaw)
        : resolveLoadContext({
            configured: state.config.local.context,
            model: model?.context,
          });
    const sizeBytes =
      model && (model.sizeBytes || model.mmprojSizeBytes)
        ? (model.sizeBytes ?? 0) + (model.mmprojSizeBytes ?? 0)
        : undefined;
    const estimate = estimateParallelResources({
      ...(sizeBytes ? { modelSizeBytes: sizeBytes } : {}),
      context,
      parallel,
    });
    let profile;
    try {
      profile = await detectHardware({
        binaryPath: state.runtime.supervisor.resolveBinary(),
        home: homeDir(),
      });
    } catch (err) {
      return c.json({
        estimate,
        check: null,
        warning: `no se pudo detectar hardware: ${(err as Error).message}`,
      });
    }
    const check = validateParallelBudget(profile, estimate);
    return c.json({ estimate, check });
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

  app.post("/api/models/:id/load", async (c) => {
    const denied = requireServer(c, "owner", "admin");
    if (denied) return denied;
    if (state.installing) {
      return c.json({ error: "hay una instalación/actualización de llama.cpp en curso" }, 409);
    }
    if (state.runtime.status().state === "loading") {
      return c.json({ error: "ya hay una carga de modelo en curso" }, 409);
    }
    const id = c.req.param("id");
    const model = state.runtime.get(id);
    if (model) {
      // F5: comprobar presupuesto de VRAM para --parallel antes de cargar.
      // Los pesos no se duplican, pero cada ranura añade KV/buffers.
      const parallel = normalizeParallel(state.config.local.parallel);
      const context = resolveLoadContext({
        configured: state.config.local.context,
        model: model.context,
      });
      const sizeBytes =
        model.sizeBytes || model.mmprojSizeBytes
          ? (model.sizeBytes ?? 0) + (model.mmprojSizeBytes ?? 0)
          : undefined;
      try {
        const profile = await detectHardware({
          binaryPath: state.runtime.supervisor.resolveBinary(),
          home: homeDir(),
        });
        const estimate = estimateParallelResources({
          ...(sizeBytes ? { modelSizeBytes: sizeBytes } : {}),
          context,
          parallel,
        });
        const check = validateParallelBudget(profile, estimate);
        if (!check.ok) {
          return c.json(
            {
              error: check.message,
              check,
            },
            409,
          );
        }
      } catch (err) {
        state.log(`no se pudo validar VRAM para --parallel: ${(err as Error).message}`);
      }
    }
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
}

