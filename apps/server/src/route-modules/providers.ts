import type { App, RouteContext } from "./context.js";
import { isHttpUrl, normalizeProviderModels } from "./utils.js";

export function registerProviderRoutes(app: App, ctx: RouteContext): void {
  const { state } = ctx;

  // --- Mi IA: endpoints de inferencia por usuario --------------------------

  app.get("/api/me/providers", (c) => {
    const user = c.get("user");
    if (!user) return c.json({ providers: [] });
    return c.json({ providers: state.userProviders.list(user.id) });
  });

  app.post("/api/me/providers", async (c) => {
    const user = c.get("user");
    if (!user) return c.json({ error: "necesitas una cuenta" }, 401);
    const body = (await c.req.json().catch(() => ({}))) as {
      label?: string;
      kind?: "openai" | "anthropic";
      baseUrl?: string;
      apiKey?: string;
      models?: unknown;
    };
    const baseUrl = (body.baseUrl ?? "").trim();
    if (!isHttpUrl(baseUrl)) {
      return c.json({ error: "baseUrl debe ser una URL http(s) válida" }, 400);
    }
    const models = normalizeProviderModels(body.models);
    if (!models.length) {
      return c.json({ error: "indica al menos un modelo" }, 400);
    }
    const provider = state.userProviders.create(user.id, {
      label: body.label ?? "Mi IA",
      kind: body.kind === "anthropic" ? "anthropic" : "openai",
      baseUrl,
      apiKey: body.apiKey?.trim() || undefined,
      models,
    });
    return c.json({ provider }, 201);
  });

  app.patch("/api/me/providers/:id", async (c) => {
    const user = c.get("user");
    if (!user) return c.json({ error: "necesitas una cuenta" }, 401);
    const body = (await c.req.json().catch(() => ({}))) as {
      label?: string;
      kind?: "openai" | "anthropic";
      baseUrl?: string;
      apiKey?: string;
      models?: unknown;
    };
    if (body.baseUrl !== undefined && !isHttpUrl(body.baseUrl)) {
      return c.json({ error: "baseUrl debe ser una URL http(s) válida" }, 400);
    }
    const provider = state.userProviders.update(c.req.param("id"), user.id, {
      ...(body.label !== undefined ? { label: body.label } : {}),
      ...(body.kind ? { kind: body.kind } : {}),
      ...(body.baseUrl !== undefined ? { baseUrl: body.baseUrl } : {}),
      ...(body.apiKey !== undefined ? { apiKey: body.apiKey.trim() } : {}),
      ...(body.models !== undefined
        ? { models: normalizeProviderModels(body.models) }
        : {}),
    });
    if (!provider) return c.json({ error: "proveedor no encontrado" }, 404);
    return c.json({ provider });
  });

  app.delete("/api/me/providers/:id", (c) => {
    const user = c.get("user");
    if (!user) return c.json({ error: "necesitas una cuenta" }, 401);
    const ok = state.userProviders.remove(c.req.param("id"), user.id);
    if (!ok) return c.json({ error: "proveedor no encontrado" }, 404);
    return c.json({ ok: true });
  });

  /** Comprueba que el endpoint responde y lista sus modelos. */
  app.post("/api/me/providers/:id/test", async (c) => {
    const user = c.get("user");
    if (!user) return c.json({ error: "necesitas una cuenta" }, 401);
    const record = state.userProviders.get(c.req.param("id"), user.id);
    if (!record) return c.json({ error: "proveedor no encontrado" }, 404);
    if (record.kind === "anthropic") {
      return c.json({ ok: true, note: "Anthropic no expone /models: prueba enviando un mensaje." });
    }
    const apiKey = state.userProviders.apiKey(record.id, user.id);
    const started = Date.now();
    try {
      const res = await fetch(`${record.baseUrl.replace(/\/+$/, "")}/models`, {
        headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
        signal: AbortSignal.timeout(8000),
      });
      const text = await res.text();
      if (!res.ok) {
        return c.json({
          ok: false,
          error: `HTTP ${res.status} ${res.statusText}: ${text.slice(0, 300)}`,
        });
      }
      let models: string[] = [];
      try {
        const data = JSON.parse(text) as { data?: { id?: string }[]; models?: { name?: string }[] };
        models = (data.data ?? []).map((m) => m.id).filter((id): id is string => Boolean(id));
        if (!models.length) {
          models = (data.models ?? [])
            .map((m) => m.name)
            .filter((id): id is string => Boolean(id));
        }
      } catch {
        // respuesta no JSON: el endpoint responde, que ya es información
      }
      return c.json({ ok: true, ms: Date.now() - started, models });
    } catch (err) {
      return c.json({
        ok: false,
        error: `No se pudo conectar: ${(err as Error).message}`,
      });
    }
  });
}

