import { promises as fsp } from "node:fs";
import type { Dirent } from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import { buildSystemPrompt, homeDir, runAgent, type Mode, type ToolCall } from "@codeai/core";
import { installLlamaServer } from "@codeai/runtime";
import { Run } from "./runs.js";
import type { AppState } from "./state.js";

export function createApp(state: AppState) {
  const app = new Hono();

  app.use("/api/*", cors());
  app.onError((err, c) => {
    console.error("[api]", err);
    return c.json({ error: err.message }, 500);
  });

  app.get("/api/info", (c) =>
    c.json({
      name: "codeAI",
      version: "0.1.0",
      workspace: state.config.workspace,
      defaultModel: state.config.defaultModel,
      autoApprove: state.config.autoApprove,
      runtime: state.runtime.status(),
      binary: state.runtime.supervisor.resolveBinary() ?? null,
    }),
  );

  app.get("/api/models", (c) =>
    c.json({
      models: state.registry.list(),
      local: state.runtime.list(),
      runtime: state.runtime.status(),
    }),
  );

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

  app.post("/api/models/:id/download", (c) => {
    const id = c.req.param("id");
    void state.runtime.download(id).catch((err) => state.log(`descarga: ${err.message}`));
    return c.json({ started: true }, 202);
  });

  app.post("/api/models/:id/cancel", (c) => {
    state.runtime.cancelDownload(c.req.param("id"));
    return c.json({ ok: true });
  });

  app.post("/api/models/:id/load", (c) => {
    const id = c.req.param("id");
    void state.runtime.load(id).catch((err) => state.log(`carga: ${err.message}`));
    return c.json({ started: true }, 202);
  });

  app.post("/api/models/unload", (c) => {
    void state.runtime.unload();
    return c.json({ ok: true });
  });

  app.post("/api/models/custom", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      repo?: string;
      file?: string;
      label?: string;
      context?: number;
    };
    if (!body.repo) return c.json({ error: "falta repo" }, 400);
    const model = await state.runtime.addCustom({
      repo: body.repo,
      file: body.file,
      label: body.label,
      context: body.context,
    });
    return c.json({ model });
  });

  app.delete("/api/models/:id", (c) => {
    state.runtime.remove(c.req.param("id"));
    return c.json({ ok: true });
  });

  app.post("/api/models/import", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      path?: string;
      label?: string;
      context?: number;
    };
    if (!body.path) return c.json({ error: "falta la ruta del archivo" }, 400);
    try {
      const model = await state.runtime.importModel({
        path: body.path,
        label: body.label,
        context: body.context,
      });
      return c.json({ model });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  app.post("/api/models/binary/install", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      backend?: "auto" | "cuda" | "vulkan" | "cpu";
    };
    void installLlamaServer(homeDir(), body.backend ?? "auto", (line) =>
      state.log(line),
    )
      .then((binary) => {
        state.runtime.setBinaryPath(binary);
        state.updateConfig({ local: { ...state.config.local, llamaServerPath: binary } });
        state.log(`llama-server instalado en ${binary}`);
      })
      .catch((err) => state.log(`instalación fallida: ${err.message}`));
    return c.json({ started: true }, 202);
  });

  app.get("/api/sessions", (c) => c.json({ sessions: state.sessions.list() }));

  app.post("/api/sessions", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      model?: string;
      mode?: Mode;
      title?: string;
    };
    const session = state.sessions.create({
      model: body.model || state.config.defaultModel,
      mode: body.mode === "plan" ? "plan" : "build",
      title: body.title,
    });
    return c.json({ session }, 201);
  });

  app.get("/api/sessions/:id", (c) => {
    const session = state.sessions.get(c.req.param("id"));
    if (!session) return c.json({ error: "no encontrada" }, 404);
    return c.json({ session, messages: state.sessions.messages(session.id) });
  });

  app.patch("/api/sessions/:id", async (c) => {
    const id = c.req.param("id");
    const session = state.sessions.get(id);
    if (!session) return c.json({ error: "no encontrada" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as Partial<{
      title: string;
      model: string;
      mode: Mode;
    }>;
    state.sessions.update(id, body);
    return c.json({ session: state.sessions.get(id) });
  });

  app.delete("/api/sessions/:id", (c) => {
    state.sessions.delete(c.req.param("id"));
    return c.json({ ok: true });
  });

  app.post("/api/sessions/:id/chat", async (c) => {
    const session = state.sessions.get(c.req.param("id"));
    if (!session) return c.json({ error: "no encontrada" }, 404);
    if ([...state.runs.values()].some((r) => r.sessionId === session.id)) {
      return c.json({ error: "ya hay una ejecución en curso" }, 409);
    }

    const body = (await c.req.json().catch(() => ({}))) as {
      text?: string;
      model?: string;
      mode?: Mode;
    };
    const text = (body.text ?? "").trim();
    if (!text) return c.json({ error: "mensaje vacío" }, 400);

    const model = body.model || session.model;
    const mode: Mode = body.mode === "plan" ? "plan" : body.mode === "build" ? "build" : session.mode;

    let resolved: ReturnType<AppState["registry"]["resolve"]>;
    try {
      resolved = state.registry.resolve(model);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }

    state.sessions.append(session.id, { role: "user", text });
    if (session.title === "Nueva sesión") {
      state.sessions.update(session.id, { title: text.slice(0, 60), model, mode });
    } else if (model !== session.model || mode !== session.mode) {
      state.sessions.update(session.id, { model, mode });
    }

    const messages = state.sessions.messages(session.id);
    const run = new Run(session.id, messages);
    state.runs.set(run.id, run);
    const base = messages.length;

    void (async () => {
      try {
        await runAgent({
          provider: resolved.provider,
          model: resolved.model,
          system: buildSystemPrompt({
            workspace: state.config.workspace,
            mode,
            extra: state.config.systemExtra,
          }),
          messages,
          tools: state.tools,
          ctx: {
            workspace: state.config.workspace,
            mode,
            autoApprove: state.config.autoApprove,
            signal: run.ac.signal,
            onEvent: (event) => run.emit(event),
            approve: (req) => run.waitApproval(req.approvalId),
          },
        });
      } catch (err) {
        run.emit({ type: "error", message: (err as Error).message });
      } finally {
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
    if (!run) return c.json({ error: "run no encontrado" }, 404);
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
    if (!run) return c.json({ error: "run no encontrado" }, 404);
    run.cancel();
    return c.json({ ok: true });
  });

  app.get("/api/workspace", async (c) => {
    const root = state.config.workspace;
    const entries = await tree(root, root, 0);
    return c.json({ root, entries });
  });

  app.get("/api/config", (c) =>
    c.json({
      config: state.config,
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
    const body = (await c.req.json().catch(() => ({}))) as Partial<{
      workspace: string;
      autoApprove: boolean;
      defaultModel: string;
      systemExtra: string;
    }>;
    const next = state.updateConfig(body);
    return c.json({ config: next });
  });

  return app;
}

interface TreeEntry {
  name: string;
  path: string;
  type: "dir" | "file";
  children?: TreeEntry[];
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
