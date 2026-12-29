# Control de cambios — F4: fundaciones y seguridad

Registro de la fase **F4** («Fundaciones y seguridad»): limpieza de credenciales
en el entorno de procesos hijos, SQLite en modo WAL, descubrimiento e
inyección de `AGENTS.md` en el prompt del sistema, modularización de las rutas
del servidor por dominio y diagnóstico explícito de errores en la UI.

## 1. Punto de rollback

| Campo | Valor |
|---|---|
| Fecha | 2026-12-28 |
| Fase | F4 — fundaciones y seguridad |
| Tag | `rollback-f4-fundaciones` |
| Commit base | `ef81c65` (`feat(lan): publica modelos locales con la IP de LAN detectada (F3.10)`) |
| Rama | `main` |

El tag es anotado y apunta al cierre estable de F3.10. Los archivos sin
seguimiento del baseline (`CONTEXTO_ACTUAL_FRAGUA.md`, `REPLICACION.md`,
`iniciar-fragua.bat`, `dashboard.PNG`) no forman parte del tag y no se
modifican en esta fase.

### Volver al punto de rollback

```powershell
# 1. Detener Fragua (Ctrl+C o cerrar la ventana de iniciar-fragua.bat)
# 2. Restaurar el código al baseline
git checkout rollback-f4-fundaciones

# 3. Opcional: volver a main cuando se quiera continuar
# git checkout main

# 4. Reinstalar/verificar y arrancar
npm.cmd install
npm.cmd run build:web
npm.cmd run dev:server
```

Si se quiere revertir solo el commit de la fase conservando el historial:

```powershell
git revert <commit-de-cierre-F4>
```

No hay migración de esquema. Los archivos SQLite existentes siguen siendo
compatibles: si se vuelve al código anterior, SQLite abre igualmente las bases
en WAL (y las consolida al cerrar). `AGENTS.md` es opcional: si no existe, el
prompt queda como antes.

## 2. Alcance del cambio

### 2.1 Scrub de credenciales (`packages/core/src/env.ts`)

- `withoutCredentials` ya no se limita a tokens de GitHub/NPM. La nueva
  expresión por segmentos (`isCredentialEnvKey`) elimina:
  - claves de proveedores de IA: `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`,
    `OPENROUTER_API_KEY`, `GEMINI_API_KEY`, `MISTRAL_API_KEY`,
    `AZURE_OPENAI_API_KEY`, `FRAGUA_API_KEY`, `apiKey`, …
  - credenciales de nube: `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`,
    `AWS_SESSION_TOKEN`, `GOOGLE_APPLICATION_CREDENTIALS`, …
  - secretos de sesión/firma: `JWT_SECRET`, `SESSION_SECRET`, `*_PASSWORD`,
    `*_TOKEN`, `*_AUTH`, `*_PAT`, `*_PRIVATE_KEY`, `*_CREDENTIALS`, …
  - URLs con usuario/contraseña: `DATABASE_URL`, `REDIS_URL`, `MONGO_URI`,
    `MONGODB_URI`, `*_URL` de bases de datos, `SENTRY_DSN`, `DOCKER_AUTH_CONFIG`.
  - tokens de npm (`*_authToken`) y tokens de GitHub/NPM ya cubiertos.
- La comparación es por nombre (nunca por valor) y conserva variables
  operativas (`PATH`, `HOME`, `USERPROFILE`, `TEMP`, `FRAGUA_HOME`,
  `FRAGUA_CONFIG`, …). `run_bash`, los checks de merge y el push de sprints
  siguen usando `withoutCredentials`, ahora con cobertura ampliada.

### 2.2 SQLite en WAL (`packages/core/src/sqlite.ts`)

- Nuevo helper `configureSqlite(db, { foreignKeys? })` que aplica:
  `PRAGMA busy_timeout = 5000`, `PRAGMA journal_mode = WAL`,
  `PRAGMA synchronous = NORMAL` y `PRAGMA foreign_keys = ON` (desactivable
  para `SessionStore`, que no tiene claves foráneas).
- Se usa al abrir `SessionStore` (`sessions.db`), `TeamStore` y
  `UserProviderStore` (ambos comparten `team.db`). Con dos conexiones sobre
  `team.db`, WAL y `busy_timeout` reducen bloqueos y fallos
  `SQLITE_BUSY` en lecturas concurrentes con escrituras.

### 2.3 Instrucciones `AGENTS.md` (`packages/core/src/instructions.ts`)

- `discoverAgentsInstructions(workspace, opts)` descubre instrucciones en
  orden:
  1. **Global**: `<home>/AGENTS.md` (`homeDir()`, respeta `FRAGUA_HOME`).
  2. **Proyecto**: desde la raíz git (o el propio workspace si no es repo)
     hasta el workspace, de forma que se incluyen instrucciones de la raíz y
     de los subdirectorios intermedios.
  3. **Subdirectorios** del workspace hasta profundidad 2 (orden alfabético).
- Excluye directorios ocultos, `node_modules`, `dist`, `build`, `coverage`,
  `target`, `vendor`, `.venv`, `venv`, `__pycache__` y enlaces simbólicos.
- Límites: 16 KiB por archivo (lectura acotada, sin cargar archivos enormes),
  24 000 caracteres totales y 24 archivos como máximo; los recortes se marcan
  con `[... instrucciones truncadas por límite de tamaño ...]`. Un archivo
  ilegible o un workspace inexistente no lanzan: devuelve lista vacía.
- `renderAgentsInstructions` y `loadAgentsPrompt` generan el bloque con título
  por ámbito y ruta absoluta. Se exportan desde `@fragua/core`
  (`packages/core/src/index.ts`).
- `buildSystemPrompt` (`packages/core/src/prompt.ts`) inyecta las instrucciones
  antes de las `extra` (p. ej. nota de `ask_helper`) y aclara que complementan
  las reglas y **no pueden desactivar** el modo activo, los permisos ni las
  restricciones de seguridad. Admite `agents` ya cargado para pruebas.

### 2.4 Modularización de rutas (`apps/server/src/routes.ts` → `route-modules/`)

- `apps/server/src/routes.ts` conserva la firma `createApp(state)` y
  `export type { ToolCall }`, y registra CORS, `onError`, el middleware de
  sesión y los módulos de dominio. Pasa de ~2 887 a ~100 líneas.
- Nuevo directorio `apps/server/src/route-modules/`:
  - `context.ts`: `Env`, `App`, `createRouteContext(state)` con limitadores
    (`loginLimiter`, `registerLimiter`), constantes de entorno
    (`claimHeartbeatMs`, `maxActiveTasks`, `expansionDefaultTtlMs`) y helpers
    compartidos (sesión/cookies, permisos de proyecto/tarea, scope, claims,
    adjuntos, resolución de modelos, `resolveModel`, etc.).
  - `auth.ts`, `providers.ts`, `projects.ts`, `tasks.ts`, `claims.ts`,
    `merges.ts`, `sprints.ts`, `models.ts`, `sessions.ts`, `runs.ts`,
    `workspace.ts`: mismas rutas y contratos que antes, extraídas por rango
    preservando texto UTF-8 y comportamiento. `gpuCache` vive en `models.ts`.
  - `utils.ts`: helpers de árbol/adjuntos/URLs (`tree`, `safeUploadPaths`,
    `safeFileName`, `uniqueFileName`, `readAttachmentMeta`,
    `readTextPreview`, `previewFromText`, `isHttpUrl`, `IMAGE_EXTENSIONS`,
    `normalizeProviderModels`).
- Se verificó la paridad de las 76 definiciones de ruta (`GET/POST/PUT/PATCH/DELETE`)
  antes y después de la extracción.

### 2.5 Diagnóstico de errores en la UI (`apps/web/src/errors.ts`)

- Clasificador puro (sin React) de errores HTTP/red:
  - `classifyHttpError`: 401 (sesión caducada vs. credenciales inválidas en
    `/api/auth/*` conservando el mensaje de la API), 403, 404, 409, 429, 5xx
    y resto de HTTP con códigos y mensajes en español.
  - `classifyNetworkError`: `Failed to fetch` → servidor apagado/fuera de LAN;
    sin red (`navigator.onLine === false`) → aviso de conexión; corte durante
    streaming → «se perdió la conexión»; abort/timeout → tiempo agotado.
  - `classifyAgentError`: traduce errores SSE de red a «el modelo no responde:
    revisa Modelos locales o Mi IA», errores de API key a revisar «Mi IA» y
    conserva el resto (y las cancelaciones).
  - `ApiError` con `kind` y `status`.
- `api.ts`: `json()` y `streamChat()` capturan fallos de `fetch` y de lectura
  del stream y lanzan `ApiError` (nunca el `Failed to fetch` genérico). Un 401
  de sesión ausente/caducada emite `fragua:unauthorized` para volver al acceso.
- `App.tsx`: estado `connectionLost` con `EventSource.onerror/onopen` y aviso
  con botón **Recargar**; el evento SSE `error` usa `classifyAgentError`; el
  `AuthScreen` recibe `sessionNotice` y muestra el aviso de sesión caducada o
  servidor caído al arrancar.

### 2.6 Pruebas y documentación

- `scripts/smoke-security.ts`: scrub de credenciales (proveedores, nube,
  secretos, URLs, npm) y conservación de variables normales; `PRAGMA
  journal_mode` = `wal` en `team.db`/`sessions.db` y `configureSqlite`
  (`busy_timeout`, `foreign_keys`); clasificador de errores UI (401/403/404/
  409/429/500/HTTP genérico, red, timeout, streaming, SSE, `ApiError`).
- `scripts/smoke-agent.ts`: orden global → proyecto → subdirectorio,
  exclusión de `node_modules`, inyección en `buildSystemPrompt`, no anulación
  del modo plan, límites por archivo y total, workspace inexistente.
- `scripts/mock-llm.ts`: callback opcional `onRequest` para inspeccionar el
  prompt enviado.
- `scripts/smoke-api.ts`: comprueba de punta a punta que `AGENTS.md` global y
  del proyecto llegan al `system` del LLM en orden y que `node_modules` no.
- `README.md`: estado de F4 y notas de `AGENTS.md`/WAL/errores.

## 3. Riesgos y mitigaciones

| Riesgo | Mitigación |
|---|---|
| Scrub demasiado agresivo y romper herramientas | Se compara por segmentos con prefijos (`*_API_KEY`, `*_TOKEN`, …), no por subcadenas; se conservan `PATH`/`HOME`/`TEMP`/`FRAGUA_*` operativos y se prueban casos legítimos (`MONKEY`, `TOKENIZERS_PARALLELISM`). |
| WAL deja archivos `-wal`/`-shm` o cambia el journal | SQLite consolida al cerrar; el formato sigue siendo compatible con el código anterior. `busy_timeout = 5000` evita fallos inmediatos si dos conexiones coinciden. |
| `AGENTS.md` malicioso intentando saltarse el modo plan o permisos | El prompt indica explícitamente que las instrucciones no pueden desactivar modo, permisos ni seguridad; las restricciones se aplican en código (scope, aprobaciones, `path jail`), no en el prompt. |
| Prompt inflado por instrucciones enormes o muchos subdirectorios | Lectura acotada a 16 KiB por archivo, 24 000 caracteres totales, 24 archivos y profundidad 2; se excluyen dependencias y salidas de build; truncado visible. |
| Regresión al modularizar rutas | Extracción por rangos preservando bytes/UTF-8; `createApp` y `export type { ToolCall }` intactos; paridad de 76 rutas verificada y smokes de API/proyectos/claims/merge/roles/sprint en verde. |
| Errores de red enmascarados o mensajes alarmantes | Clasificador puro con mensajes autocontenidos en español; los 401 de login conservan el texto de la API; los eventos SSE desconocidos se muestran tal cual. |
| Cambios de comportamiento no deseados en el modelo de roles | No se toca el modelo de roles ni se adelantan F5–F8 (Circuit Breaker, federación, SDD vivo, MCP/Skills). |

## 4. Registro de cambios

| Fecha | Cambio | Verificación |
|---|---|---|
| 2026-12-28 | Punto de rollback `rollback-f4-fundaciones` y creación de este documento | Tag anotado sobre `ef81c65` |
| 2026-12-28 | Scrub ampliado de credenciales en `env.ts` | `smoke:security` y `smoke:sprint` en verde |
| 2026-12-28 | WAL + `busy_timeout` en `SessionStore`, `TeamStore`, `UserProviderStore` | `PRAGMA journal_mode = wal` en `smoke:security` |
| 2026-12-28 | Descubrimiento e inyección de `AGENTS.md` en el prompt | `smoke:agent` (unitario) y `smoke:api` (e2e con captura del `system`) |
| 2026-12-28 | Rutas del servidor modularizadas por dominio | Paridad de 76 rutas + `typecheck` + smokes de API/equipo |
| 2026-12-28 | Clasificación de errores HTTP/red y estado de conexión en la UI | `smoke:security` (clasificador) + `build:web` |
| 2026-12-28 | Documentación F4 y README actualizados | `npm.cmd run check` y `npm.cmd run build:web` en verde |

### Verificación de cierre (F4)

- `npm.cmd run check` en verde (typecheck + 13 smokes, incluidos
  `smoke:agent`, `smoke:security` y `smoke:api` ampliados).
- `npm.cmd run build:web` en verde.
- Pruebas específicas: sin credenciales de proveedores/nube en
  `withoutCredentials`; `team.db` y `sessions.db` en WAL; `AGENTS.md`
  global/proyecto/subdirectorio inyectado en orden y `node_modules` excluido;
  mismo conjunto de endpoints tras extraer `route-modules/`; clasificador de
  errores de UI cubriendo 401/403/404/409/429/500, red caída, timeout,
  streaming y errores SSE.
