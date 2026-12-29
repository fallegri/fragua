import { deleteCookie } from "hono/cookie";
import {
  SESSION_COOKIE,
  hashPassword,
  verifyPassword,
  type Invite,
  type ServerRole,
  type TeamUser,
} from "@fragua/core";
import type { App, RouteContext } from "./context.js";

export function registerAuthRoutes(app: App, ctx: RouteContext): void {
  const { state, requireServer, currentUser, issueSession, clientIp, loginLimiter, registerLimiter } =
    ctx;

  // --- Auth ----------------------------------------------------------------

  app.post("/api/auth/register", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      email?: string;
      name?: string;
      password?: string;
      invite?: string;
    };
    const email = (body.email ?? "").trim().toLowerCase();
    const password = body.password ?? "";
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      return c.json({ error: "email inválido" }, 400);
    }
    if (password.length < 8) {
      return c.json({ error: "la contraseña debe tener al menos 8 caracteres" }, 400);
    }
    if (state.team.getUserByEmail(email)) {
      return c.json({ error: "email ya registrado" }, 409);
    }

    const firstUser = !state.team.hasUsers();
    const limiterKey = `register:${clientIp(c)}`;
    const retryAfter = registerLimiter.retryAfter(limiterKey);
    if (retryAfter > 0) {
      c.header("Retry-After", String(retryAfter));
      return c.json({ error: `demasiados intentos; espera ${retryAfter}s` }, 429);
    }

    let serverRole: ServerRole = "owner";
    let invite: Invite | undefined;
    if (!firstUser) {
      const token = typeof body.invite === "string" ? body.invite.trim() : "";
      if (!token) {
        registerLimiter.fail(limiterKey);
        return c.json(
          { error: "el registro está cerrado: necesitas una invitación" },
          403,
        );
      }
      invite = state.team.getInvite(token);
      if (!invite || invite.usedBy || new Date(invite.expires).getTime() <= Date.now()) {
        registerLimiter.fail(limiterKey);
        return c.json({ error: "invitación inválida, usada o caducada" }, 403);
      }
      if (invite.email && invite.email !== email) {
        registerLimiter.fail(limiterKey);
        return c.json({ error: "la invitación es para otro email" }, 403);
      }
      serverRole = invite.role === "admin" ? "admin" : "member";
    }

    const user = state.team.createUser({
      email,
      name: body.name ?? "",
      passwordHash: hashPassword(password),
      serverRole,
    });
    if (invite && !state.team.consumeInvite(invite.token, user.id)) {
      state.team.deleteUser(user.id);
      return c.json({ error: "la invitación ya fue usada" }, 409);
    }
    // Las conversaciones que ya existían sin cuentas pasan a ser del owner.
    if (firstUser) state.sessions.adoptOrphans(user.id);
    registerLimiter.clear(limiterKey);
    issueSession(c, user.id);
    return c.json({ user }, 201);
  });

  app.post("/api/auth/login", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      email?: string;
      password?: string;
    };
    const email = (body.email ?? "").trim().toLowerCase();
    const limiterKey = `login:${email || "vacio"}`;
    const retryAfter = loginLimiter.retryAfter(limiterKey);
    if (retryAfter > 0) {
      c.header("Retry-After", String(retryAfter));
      return c.json({ error: `demasiados intentos fallidos; espera ${retryAfter}s` }, 429);
    }
    const record = state.team.getUserByEmail(email);
    if (!record || !verifyPassword(body.password ?? "", record.passwordHash)) {
      const blocked = loginLimiter.fail(limiterKey);
      if (blocked > 0) {
        c.header("Retry-After", String(blocked));
        return c.json({ error: `demasiados intentos fallidos; espera ${blocked}s` }, 429);
      }
      return c.json({ error: "credenciales inválidas" }, 401);
    }
    loginLimiter.clear(limiterKey);
    issueSession(c, record.id);
    const user: TeamUser = {
      id: record.id,
      email: record.email,
      name: record.name,
      serverRole: record.serverRole,
      created: record.created,
    };
    return c.json({ user });
  });

  app.post("/api/auth/logout", (c) => {
    const user = currentUser(c);
    if (user) state.team.bumpTokenVersion(user.id);
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.json({ ok: true });
  });

  app.get("/api/auth/me", (c) => {
    const user = currentUser(c);
    return c.json({ user: user ?? null, bootstrap: !state.team.hasUsers() });
  });

  // --- Invitaciones al servidor (solo owner/admin) --------------------------

  app.get("/api/users/invites", (c) => {
    if (!state.team.hasUsers()) {
      return c.json({ error: "aún no hay cuentas: registra primero el owner" }, 401);
    }
    const denied = requireServer(c, "owner", "admin");
    if (denied) return denied;
    return c.json({ invites: state.team.listInvites() });
  });

  app.post("/api/users/invites", async (c) => {
    if (!state.team.hasUsers()) {
      return c.json({ error: "aún no hay cuentas: registra primero el owner" }, 401);
    }
    const denied = requireServer(c, "owner", "admin");
    if (denied) return denied;
    const user = c.get("user");
    if (!user) return c.json({ error: "no autenticado" }, 401);
    const body = (await c.req.json().catch(() => ({}))) as {
      email?: string;
      role?: string;
    };
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      return c.json({ error: "email inválido" }, 400);
    }
    if (body.role !== undefined && body.role !== "admin" && body.role !== "member") {
      return c.json({ error: "rol inválido (admin o member)" }, 400);
    }
    const invite = state.team.createInvite({
      createdBy: user.id,
      email: email || null,
      role: body.role === "admin" ? "admin" : "member",
    });
    return c.json({ invite }, 201);
  });

  app.delete("/api/users/invites/:token", (c) => {
    if (!state.team.hasUsers()) {
      return c.json({ error: "aún no hay cuentas: registra primero el owner" }, 401);
    }
    const denied = requireServer(c, "owner", "admin");
    if (denied) return denied;
    const ok = state.team.revokeInvite(c.req.param("token"));
    if (!ok) return c.json({ error: "invitación no encontrada" }, 404);
    return c.json({ ok: true });
  });
}

