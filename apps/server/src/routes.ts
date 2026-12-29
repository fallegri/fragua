import { Hono } from "hono";
import { cors } from "hono/cors";
import type { ToolCall } from "@fragua/core";
import { registerAuthRoutes } from "./route-modules/auth.js";
import { registerClaimRoutes } from "./route-modules/claims.js";
import { createRouteContext, type Env } from "./route-modules/context.js";
import { registerMergeRoutes } from "./route-modules/merges.js";
import { registerModelRoutes } from "./route-modules/models.js";
import { registerProjectRoutes } from "./route-modules/projects.js";
import { registerProviderRoutes } from "./route-modules/providers.js";
import { registerRunRoutes } from "./route-modules/runs.js";
import { registerSessionRoutes } from "./route-modules/sessions.js";
import { registerSprintRoutes } from "./route-modules/sprints.js";
import { registerTaskRoutes } from "./route-modules/tasks.js";
import { registerWorkspaceRoutes } from "./route-modules/workspace.js";
import type { AppState } from "./state.js";

export function createApp(state: AppState) {
  const app = new Hono<Env>();
  const ctx = createRouteContext(state);

  // CORS: el mismo origen no necesita cabecera; para orígenes cruzados solo
  // permitimos localhost y rangos privados de LAN, más los de FRAGUA_CORS_ORIGINS.
  const extraOrigins = (
    process.env.FRAGUA_CORS_ORIGINS ??
    process.env.CODEAI_CORS_ORIGINS ??
    ""
  )
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  const lanOrigin =
    /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(?::\d+)?$/i;
  const originAllowed = (origin: string | undefined): origin is string =>
    Boolean(origin) && (lanOrigin.test(origin!) || extraOrigins.includes(origin!));
  app.use(
    "/api/*",
    cors({
      origin: (origin) => (originAllowed(origin) ? origin : null),
      credentials: true,
      allowMethods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
      allowHeaders: ["Content-Type"],
    }),
  );
  app.onError((err, c) => {
    console.error("[api]", err);
    return c.json({ error: err.message }, 500);
  });

  // Con al menos un usuario registrado, la API exige sesión. Sin usuarios se
  // mantiene el modo local actual (bootstrap).
  app.use("/api/*", async (c, next) => {
    if (c.req.path.startsWith("/api/auth/")) return next();
    if (!state.team.hasUsers()) return next();
    const user = ctx.currentUser(c);
    if (!user) return c.json({ error: "no autenticado" }, 401);
    c.set("user", user);
    await next();
  });

  registerAuthRoutes(app, ctx);
  registerProviderRoutes(app, ctx);
  registerProjectRoutes(app, ctx);
  registerTaskRoutes(app, ctx);
  registerClaimRoutes(app, ctx);
  registerMergeRoutes(app, ctx);
  registerSprintRoutes(app, ctx);
  registerModelRoutes(app, ctx);
  registerSessionRoutes(app, ctx);
  registerRunRoutes(app, ctx);
  registerWorkspaceRoutes(app, ctx);

  return app;
}

export type { ToolCall };
