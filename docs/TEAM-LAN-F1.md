# F1 — Servidor LAN + auth + proyectos/miembros

Plan de ejecución de la primera fase de [TEAM-LAN.md](./TEAM-LAN.md).

> Objetivo: que **varios usuarios** entren desde la LAN, se autentiquen y
> compartan **proyectos** con roles. El chat/sesiones existentes siguen
> funcionando. Las sesiones son **privadas por usuario** (F1b); el scoping de
> sesiones a proyecto y los worktrees por usuario llegan en F2.

## Decisiones de F1

| Tema | Decisión |
|---|---|
| BD | SQLite (`node:sqlite`) en `homeDir()/team.db` |
| Password | `scrypt` de `node:crypto` (sin dependencias nativas) |
| Sesión | Token HMAC firmado en cookie `httpOnly` (`fragua_session`) |
| Secreto | `homeDir()/auth.key` (se genera la primera vez) |
| Bootstrap | Si **no hay usuarios**, la API no exige auth (modo local actual). Al registrarse el primero, se activa auth. |
| Bind | `0.0.0.0` por defecto (`FRAGUA_HOST` / config `host`) |
| Roles | `owner` · `admin` · `member` (por proyecto) |

## Cambios por archivo

### Core

- `packages/core/src/auth.ts` (nuevo)
  - `hashPassword`, `verifyPassword` (scrypt + `timingSafeEqual`).
  - `signToken`, `verifyToken` (HMAC-SHA256, `{ sub, exp }`).
  - `SESSION_COOKIE`, `randomToken`, `loadOrCreateSecret(file)`.
- `packages/core/src/team.ts` (nuevo)
  - `TeamStore` con tablas `users`, `projects`, `members`.
  - `hasUsers`, `createUser`, `getUserByEmail`, `getUser`, `listUsers`.
  - `createProject`, `listProjectsForUser`, `getProject`, `getMembership`,
    `listMembers`, `addMember`, `removeMember`.
- `packages/core/src/config.ts`
  - `AppConfig.host?: string` (default `0.0.0.0`).
- `packages/core/src/index.ts`
  - exporta `auth.ts` y `team.ts`.

### Server

- `apps/server/src/state.ts`
  - instancia `TeamStore` y `authSecret`; método `close()`.
- `apps/server/src/routes.ts`
  - middleware `/api/*` (skip `/api/auth/*`; exige auth solo si hay usuarios).
  - `POST /api/auth/register|login|logout`, `GET /api/auth/me`.
  - `GET/POST /api/projects`, `GET /api/projects/:id`.
  - `POST/DELETE /api/projects/:id/members`.
  - `Hono<{ Variables: { user?: TeamUser } }>`.
- `apps/server/src/index.ts`
  - bind a `config.host` / `FRAGUA_HOST`; imprime IPs LAN; cierra `state`.

### Web

- `apps/web/src/types.ts`: `User`, `Project`, `ProjectRole`, `ProjectMember`,
  `AuthState`.
- `apps/web/src/api.ts`: `me`, `login`, `register`, `logout`, `projects`,
  `createProject`, `getProject`, `addMember`, `removeMember`.
- `apps/web/src/components/AuthScreen.tsx` (nuevo): login/registro + “continuar
  sin cuenta” si `bootstrap`.
- `apps/web/src/components/MembersPanel.tsx` (nuevo): listar/añadir/quitar.
- `apps/web/src/App.tsx`: gate por auth, barra de proyectos (selector + nuevo +
  miembros + salir), inicialización condicionada.

## Aceptación

- [x] `npm run typecheck` verde en los 4 paquetes.
- [x] `npm run smoke` / `smoke:api` siguen verdes (bootstrap sin usuarios).
- [x] Registro del primer usuario → login por cookie → `GET /api/auth/me`.
- [x] Crear proyecto, invitar por email, ver miembros, quitar miembro.
- [x] `POST /api/projects` sin cuenta → 401; `GET /api/projects` sin sesión
      (con usuarios) → 401.
- [x] Servidor accesible en `http://<IP-LAN>:7317`.

> Implementado. Notas: el logout **revoca** el token (versión por usuario), no
> solo borra la cookie. El token es `httpOnly`, `SameSite=Lax`, sin `Secure`
> porque el transporte es HTTP en LAN; si añades TLS local, activa `Secure`.

## Fuera de F1 (F2+)

- Sesiones scoped a proyecto, worktrees y merge requests (F2).
- Catálogo `user/*`, `server/*`, companion (F3–F5).
- Presencia por WebSocket (F6).
