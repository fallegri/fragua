# F2 — Trabajo paralelo por roles (humanos y agentes)

> Objetivo: que varias personas —y los agentes de IA que cada una lanza— trabajen
> a la vez sobre el mismo proyecto **sin pisarse**, con permisos por rol y con un
> único punto de escritura: el servidor. La unidad de trabajo es la **tarea**,
> que siempre vive en su propio *worktree* y su propia rama.

## 1. Idea central: un solo tipo de agente

Fragua no distingue «persona» de «IA» a la hora de escribir. Distingue
**ejecutores**:

```
ejecutor = identidad + autoridad + especialidad + alcance + worktree + rama
```

- Una persona es un ejecutor con autoridad propia.
- Un agente de IA es un ejecutor **delegado**: hereda la autoridad de quien lo
  lanza y nunca la supera (`on_behalf_of`).
- Los dos pasan por el mismo *policy engine*, los mismos claims, el mismo
  worktree y la misma cola de merge.

La única diferencia es el canal: la persona usa botones en la UI; el agente usa
llamadas a herramientas. La plataforma garantiza el resto.

Esto es posible porque **los clientes solo usan el navegador**: nadie monta el
workspace en su PC, así que toda escritura pasa por el servidor. No hay un IDE
local escapando del control. (La excepción es `run_bash`, ver §9.)

## 2. La analogía de red

El modelo de concurrencia es exactamente el de una LAN con medio compartido:
primero se escucha, luego se transmite, y cuando hay colisión se retrocede y se
reintenta. Los claims son CSMA/CA; la cola de merge es un token ring.

| Concepto de red | En Fragua | Qué evita |
|---|---|---|
| Nodo | Ejecutor (persona o agente) | — |
| Medio compartido | Repo central, `main` y *hotspots* | — |
| Switch / puerto dedicado | Worktree por tarea | Dos escrituras sobre el mismo archivo físico |
| CSMA/CA («escuchar antes de transmitir») | Claim por archivo antes de escribir | Pisar un archivo que otro está editando |
| RTS/CTS | Reserva del `writeSet` al crear la tarea | Dos tareas paralelas con alcance solapado |
| Backoff exponencial + jitter | Reintento escalonado al encontrar un claim | Tormenta de reintentos |
| Token ring | Turno exclusivo de *hotspots* y cola de merge | Dos merges/hotspots a la vez |
| Detección de colisión + *jam* | Merge con conflicto → `abort` + aviso al autor | `main` a medio mergear |
| ACK / retransmisión | Revisión + checks obligatorios | Integrar algo roto |
| TTL / *lease* | Expiración de claims y *heartbeat* del run | Claims huérfanos de un run caído |
| VLAN / ACL | `writeSet`, `readSet`, `denySet` por rol | Escribir fuera del dominio |
| `tcpdump` / logs | Auditoría de tool calls y merges | No saber quién cambió qué |

La regla de oro, en una frase:

> **Nadie comparte directorio, nadie escribe fuera de su alcance, ningún hotspot
> tiene dos escritores y solo la cola de merge toca la rama de integración.**

## 3. Modelo de datos

Todo en `team.db` (SQLite, `node:sqlite`), con migraciones idempotentes como las
que ya existen en `TeamStore` y `SessionStore`.

### 3.1 Autoridad

```sql
-- users: rol global del servidor
ALTER TABLE users ADD COLUMN server_role TEXT NOT NULL DEFAULT 'member';
-- owner | admin | member

-- projects: workspace y rama base propios
ALTER TABLE projects ADD COLUMN workspace_path TEXT;
ALTER TABLE projects ADD COLUMN default_branch TEXT NOT NULL DEFAULT 'main';
ALTER TABLE projects ADD COLUMN sprint_branch   TEXT NOT NULL DEFAULT 'sprint';
ALTER TABLE projects ADD COLUMN remote_url      TEXT; -- GitHub o mirror (opcional, sin credenciales)

-- sprints: un sprint agrupa tareas en la rama de sprint y se consolida con tag
-- id, project_id, number, name, branch, target_branch, tag, status (active|closed),
-- started_by, started_at, closed_by, closed_at, merge_commit, backup_path,
-- codeowners_commit, push_status (JSON por etapa main|tag|sprint); UNIQUE(project_id, number)

-- members: rol de proyecto + especialidades
-- role: owner | admin | developer | reviewer
ALTER TABLE members ADD COLUMN specialties TEXT NOT NULL DEFAULT '[]'; -- JSON
ALTER TABLE members ADD COLUMN capabilities TEXT NOT NULL DEFAULT '[]'; -- JSON
```

### 3.2 Tarea (sesión con alcance)

Se reutiliza `sessions` en vez de crear otra entidad: una sesión activa **es**
una tarea. Así el chat, los adjuntos y los runs ya cuelgan de ella.

```sql
ALTER TABLE sessions ADD COLUMN project_id   TEXT REFERENCES projects(id);
ALTER TABLE sessions ADD COLUMN worktree_path TEXT;
ALTER TABLE sessions ADD COLUMN branch        TEXT;
ALTER TABLE sessions ADD COLUMN base_branch   TEXT;
ALTER TABLE sessions ADD COLUMN actor_id      TEXT;  -- quién ejecuta (humano o agente)
ALTER TABLE sessions ADD COLUMN actor_kind    TEXT;  -- human | agent
ALTER TABLE sessions ADD COLUMN scope_json    TEXT;  -- writeSet / readSet / denySet / tools / approvals
ALTER TABLE sessions ADD COLUMN status        TEXT NOT NULL DEFAULT 'open';
-- open | running | review | merged | discarded
```

### 3.3 Claims y merge

```sql
CREATE TABLE file_claims (
  project_id TEXT NOT NULL,
  path_key   TEXT NOT NULL,          -- normalizado: minúsculas, '/', sin './'
  owner_kind TEXT NOT NULL,          -- human | agent
  user_id    TEXT NOT NULL,
  session_id TEXT NOT NULL,
  mode       TEXT NOT NULL,          -- exclusive | shared
  reason     TEXT,                   -- hotspot | write | expansion
  acquired   TEXT NOT NULL,
  renewed    TEXT NOT NULL,
  expires    TEXT NOT NULL,
  PRIMARY KEY (project_id, path_key)
);
CREATE INDEX idx_claims_session ON file_claims(session_id);

CREATE TABLE merge_requests (
  id            TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL,
  session_id    TEXT NOT NULL,
  author_id     TEXT NOT NULL,
  source_branch TEXT NOT NULL,
  target_branch TEXT NOT NULL,
  status        TEXT NOT NULL,       -- open | queued | checking | merged | conflict | rejected
  diff_stat     TEXT,                -- JSON
  created       TEXT NOT NULL,
  updated       TEXT NOT NULL,
  merged_at     TEXT
);

CREATE TABLE audit_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         TEXT NOT NULL,
  user_id    TEXT,
  session_id TEXT,
  action     TEXT NOT NULL,          -- claim.acquire | claim.break | tool.run_bash | merge.merge ...
  detail     TEXT NOT NULL           -- JSON (ruta, comando, resultado)
);
```

`path_key` normalizado es obligatorio en Windows: `Src\Auth.ts` y
`src/auth.ts` son el mismo archivo. Sin esto, los claims se burlan con mayúsculas.

## 4. Autoridad, especialidad y alcance

### 4.1 Tres capas que no hay que mezclar

| Capa | Responde | Dónde vive |
|---|---|---|
| **Autoridad** | ¿puede mergear / configurar / invitar? | `users.server_role` + `members.role` |
| **Especialidad** | ¿de qué dominio es? | `members.specialties` + perfiles de agente |
| **Alcance** | ¿qué rutas toca *esta tarea*? | `sessions.scope_json` |

Los roles duros son solo cuatro (`owner`, `admin`, `developer`, `reviewer`). Las
especialidades son etiquetas (`frontend`, `middle`, `backend`, `dba`,
`procedures`, `security`, `qa`, `docs`, `devops`, `architect`) y **no otorgan
permisos por sí solas**: solo orientan el reparto y el `writeSet` inicial.

Las capacidades de aprobación van aparte: `approve:merge`, `approve:data`,
`approve:security`, `approve:schema`, `approve:infra`. Un DBA puede aprobar una
migración sin ser `admin` del proyecto; seguridad puede bloquear un merge sin
poder mergear.

### 4.2 Manifiesto del proyecto

`fragua.project.json` en la raíz del proyecto, versionado en git:

```json
{
  "hotspots": [
    "package.json",
    "package-lock.json",
    "tsconfig*.json",
    "db/migrations/**",
    "packages/contracts/**"
  ],
  "domains": {
    "frontend":  { "write": ["apps/web/**", "packages/ui/**"] },
    "middle":    { "write": ["packages/validation/**", "apps/web/src/lib/validation/**"] },
    "backend":   { "write": ["apps/server/**", "packages/core/**"] },
    "dba":       { "write": ["db/migrations/**", "db/schema/**"] },
    "qa":        { "write": ["tests/**", "e2e/**", "qa/**"] },
    "docs":      { "write": ["docs/**", "README.md"] },
    "devops":    { "write": [".github/**", "infra/**", "scripts/deploy/**"] }
  },
  "deny": [".env", ".env.*", ".git/**", ".fragua/**", "backups/**"],
  "sensitive": ["security/**", "db/migrations/**"]
}
```

- El **orquestador** lee este manifiesto para repartir tareas y calcular el
  `writeSet`.
- El **policy engine** lo lee para validar cada escritura.
- Al consolidar el sprint se **genera `.github/CODEOWNERS`** desde aquí; así no
  hay dos fuentes de verdad.
- El manifiesto solo lo edita `owner`/`admin` del proyecto (es un hotspot).

Implementado en F2.4 (`packages/core/src/manifest.ts`):

- `parseManifest`/`readProjectManifest` validan `hotspots`, `domains.<nombre>.write`
  (nombres `[a-z][a-z0-9_-]*`), `deny`, `sensitive` y `checks` (opcional, lista de
  strings u objetos `{name, cmd}`). Si el archivo falta o es inválido se usan los
  valores por defecto (`DEFAULT_MANIFEST`, deny seguro `.env*`, `.git/**`,
  `.fragua/**`, `backups/**`).
- Si `checks` está presente lo consume `MergeService`; si falta, `package.json`.
- Las especialidades con alias (`procedures`→`dba`, `front`→`frontend`,
  `api`→`backend`, `infra`→`devops`) mapean a dominios del manifiesto.
- `GET`/`PUT /api/projects/:id/manifest`: lectura para miembros; escritura solo
  owner/admin, con el repo principal limpio en `main`, validada y commiteada.
- En el agente, escribir `fragua.project.json` sin ser owner/admin se deniega y
  se audita como `policy.deny` con `reason: "manifest_admin_only"`.

### 4.3 Cálculo del alcance

Al abrir una tarea, el servidor:

1. Lee la petición y los módulos afectados (`glob`/`grep` en el worktree).
2. Mapea cada ruta a un dominio del manifiesto.
3. Construye el `writeSet`:
   - todo en un dominio → una tarea;
   - varios dominios → se parte por **frontera de contrato**;
   - si no se puede partir → *feature owner* con alcance ampliado y revisores
     obligatorios de cada dominio.
4. Detecta solapamiento con tareas activas del proyecto. Si lo hay, serializa o
   divide.
5. Reserva el `writeSet` (RTS/CTS) y crea worktree + rama.
6. Guarda el alcance congelado en `sessions.scope_json`.

El alcance se puede **ampliar en caliente** solo con una solicitud de expansión
aprobada por el dueño del dominio; queda auditada y con fecha de caducidad.

Implementado en F2.4 (`buildTaskScope` en `manifest.ts` y `routes.ts`):

1. Al crear una tarea de proyecto se leen las especialidades del miembro (o las
   de la tarea si son un subconjunto de las suyas; admin/owner pueden asignar
   otras) y el manifiesto de `main`.
2. Con dominios en el manifiesto y especialidades aplicables, el `writeSet` es la
   unión de `domains.<esp>.write`; `paths` opcionales lo estrechan validando que
   cada ruta cae dentro del dominio (403 si no). Si el manifiesto no define
   dominios o el miembro no tiene especialidad, se mantiene `**` (legado) con
   aviso `warnings` en la auditoría.
3. `deny` = deny seguro + `manifest.deny`; `hotspots` = `DEFAULT_HOTSPOTS` +
   `fragua.project.json` + `manifest.hotspots`; `tools` = herramientas del
   servidor excepto `run_bash` (los admin pueden habilitarlo solo si está en su
   scope).
4. Un miembro no puede saltarse el manifiesto con `scope` explícito cuando el
   proyecto define dominios (403); smokes legados sin dominios siguen enviando
   su scope explícito. Tampoco puede pedir especialidades ajenas (403).
5. RTS/CTS: si el nuevo `writeSet` domain-scoped se solapa con otra tarea activa
   (open/running/review) de writeSet no-`**`, se rechaza con 409 y el nombre de
   las tareas; los scopes `**` heredados no se bloquean entre sí. También hay
   límite de tareas activas por proyecto (`FRAGUA_MAX_ACTIVE_TASKS`, 20).
6. El `Scope` derivado se guarda en `sessions.scope_json` al crear tarea.

Expansiones (`scope_expansions` en `team.db`, `ScopeExpansion` en `team.ts`):

- `POST /api/tasks/:id/scope/expand` (solo autor): `{paths, reason}`; rechaza
  rutas en denySet o traversal (400) y rutas ya cubiertas (400); registra
  `requiredDomains` y audita `scope.expand.request`.
- `POST /api/tasks/:id/scope/approve` (`{expansionId?, ttlMs?}`): no puede
  aprobar el solicitante (403); debe ser owner/admin o un miembro cuya
  especialidad cubra todas las rutas (403 si no). Aprueba con caducidad
  (`ttlMs` acotado 100 ms–7 días, por defecto `FRAGUA_SCOPE_EXPANSION_TTL_MS`
  u 8 h) y audita `scope.expand.approve`.
- `POST /api/tasks/:id/scope/reject`: mismas reglas de autoridad; estado
  `rejected` y auditoría `scope.expand.reject`.
- `GET /api/tasks/:id/scope`: alcance base, alcance efectivo (con expansiones
  aprobadas vigentes), lista de expansiones y `actorKind`/`actorId`.
- `scopeForSession` añade a `write` las rutas de expansiones `approved` aún no
  caducadas; al expirar dejan de aplicarse sin borrar el histórico.

## 5. Protocolo de claims (CSMA/CA)

Estados de un claim:

```
libre ──request──▶ concedido ──renew──▶ concedido
                      │                    │
                      ├──release──────────▶ libre
                      └──expire───────────▶ libre
         (ocupado) ──backoff──▶ reintento ──▶ libre | fallo
```

Reglas:

1. **Granularidad**: ruta de archivo normalizada. Un directorio se reclama
   reclamando sus archivos, salvo hotspot, que se reclama como glob.
2. **Momento**: el primer `write_file`/`edit_file`/`run_bash` que pueda escribir
   exige claim. En modo plan solo se reserva (sin escribir).
3. **TTL**: 30 min, renovado por *heartbeat* cada 60 s mientras el run está vivo.
   Un run caído libera sus claims al expirar.
4. **Exclusividad**: `exclusive` por defecto. `shared` solo para lectura
   compartida declarada.
5. **Hotspots**: claim **obligatorio antes de empezar** y siempre exclusivo. Si
   está ocupado, la tarea espera en cola; no se reintenta en bucle.
6. **Sin anidamiento**: si una tarea necesita varios archivos, los pide **en
   orden alfabético** y todos a la vez. Así se evita el interbloqueo (orden de
   recursos).
7. **Backoff**: 200 ms · 2ⁿ con jitter, tope 5 s, máximo 60 s de espera. Luego
   error claro: «`src/auth.ts` está siendo editado por Ana (tarea #12). Espera,
   pide el relevo o elige otro archivo.»
8. **Relevo**: el titular puede ceder el claim (botón «liberar»). `owner`/`admin`
   pueden romperlo (*break-glass*) con motivo obligatorio y auditoría.
9. **Un claim, un dueño**: el claim apunta a `session_id`, no solo a usuario. Dos
   agentes del mismo humano también se coordinan.

Pseudocódigo del adquirente:

```ts
async function withClaim(projectId, sessionId, pathKey, fn) {
  const deadline = now() + 60_000;
  let delay = 200;
  while (true) {
    const ok = claims.tryAcquire({ projectId, pathKey, sessionId, ttl: 30 * 60_000 });
    if (ok) break;
    if (now() > deadline) throw new ClaimBusy(claims.holder(projectId, pathKey));
    await sleep(delay + jitter());
    delay = Math.min(delay * 2, 5_000);
  }
  try {
    return await fn();
  } finally {
    claims.release({ projectId, pathKey, sessionId });
  }
}
```

Los claims son **coordinación**, no seguridad: quien tenga `run_bash` libre puede
salirse. Para el aislamiento fuerte hace falta F5 (contenedor o usuario de SO por
tarea).

## 6. Worktrees

- Un worktree **por tarea**, no por usuario: `.fragua/worktrees/<proyecto>/<tarea>`.
- Rama `fragua/<usuario>/<tarea>` desde la rama del sprint, no desde `main`.
- El agente corre con `cwd` en ese worktree; `read_file`, `write_file`,
  `edit_file`, `glob`, `grep` y `git_*` quedan enjaulados ahí.
- `git_status`/`git_diff` del worktree alimentan la vista de revisión.
- Al mergear se borra el worktree y, si se quiere, la rama. Al descartar, igual.
- Un worktree huérfano (servidor reiniciado) se detecta al listar y se ofrece
  limpiar; nunca se borra solo si tiene cambios sin commitear.
- `git worktree` no admite dos worktrees en la misma rama: el nombre de rama
  incluye la tarea, así que no colisiona.

## 7. Escritura y enforcement

Nuevo módulo `packages/core/src/policy.ts`:

```ts
export interface Scope {
  write: string[];   // globs permitidos para escritura
  read: string[];
  deny: string[];    // siempre prohibido, aunque esté en write
  tools: string[];   // herramientas habilitadas
  hotspots: string[];
}

export function checkWrite(scope: Scope, relPath: string): Decision;
export function checkTool(scope: Scope, tool: string, args: unknown): Decision;
```

Puntos de aplicación (backend, nunca solo UI):

- `agent.ts`: antes de ejecutar una tool, `checkTool`. `write_file`/`edit_file`
  además `checkWrite` + claim.
- `tools/util.ts`: `resolveInside` pasa a resolver `realpath` y rechazar
  symlinks/junctions que salgan del worktree.
- `tools/git.ts`: deja de usar `path.resolve` directo; mismo jail.
- `routes.ts`: membresía de proyecto + dueño de sesión en **todos** los
  endpoints de sesión, adjuntos, chat, runs y workspace.
- `write_file`/`edit_file` aceptan `expectedHash` opcional (concurrencia
  optimista): si el archivo cambió desde la lectura, falla y obliga a releer.
  Es el `If-Match` de HTTP aplicado al filesystem.

Modo plan: se permite leer y reservar; toda escritura se deniega. Al aprobar el
plan se crea la rama y se abre la tarea de build.

## 8. Merge queue (token ring)

Un solo merge a la vez por proyecto.

```
open ──▶ queued ──▶ checking ──▶ merged
           │            │
           │            └──▶ conflict ──▶ (vuelve al autor)
           └──▶ rejected
```

- `checking`: se actualiza la rama base, se hace `rebase` (o merge de la base),
  se corren `typecheck`, `smoke` y los tests del proyecto.
- `merged`: `git merge --no-ff` a la rama de integración, commit de merge con el
  id del MR, `audit_log`.
- `conflict`: `merge --abort`, se devuelve la lista de archivos y el autor
  resuelve en su worktree. Un conflicto no bloquea la cola: el siguiente pasa.
- Solo `owner`/`admin` del proyecto o quien tenga `approve:merge` puede encolar.
- Un MR necesita al menos una aprobación distinta del autor (*four eyes*), y la
  aprobación de los dueños de las rutas tocadas según el manifiesto.
- La rama del sprint se consolida a `main` al cerrar el sprint, con tag
  (`sprint-01`) y backup. Ahí sí entra GitHub (F2.5).

Implementado en F2.3 (`MergeService` en `packages/core/src/merge.ts`,
`smoke:merge`):

- Tablas `merge_requests` y `merge_approvals` en `team.db`.
- `open` (autor o admin): snapshot de los cambios del worktree de la tarea,
  estado de sesión `review`, diff/stat contra la rama base; rechaza duplicar un
  MR activo por tarea.
- `approve`/`reject`: *four eyes* — el autor no vota su propio MR; un rechazo
  activo deja el MR `rejected` y bloquea el encolado hasta que el revisor cambie
  su decisión.
- `queue` (solo `owner`/`admin` del servidor o del proyecto): exige al menos una
  aprobación de alguien distinto del autor y cero rechazos activos.
- `checking`: un solo merge por proyecto (lock en memoria + orden FIFO de
  `queued_at`); el merge se prueba en un worktree temporal detached
  (`.fragua/merges/<proyecto>/<mr>`) con `git merge --no-ff --no-commit`; se
  corren los checks y solo si pasan se confirma y se avanza `main` (limpieza de
  worktree/rama de tarea y liberación de claims, sesión `merged`).
- `conflict`: el merge se deja iniciado en el worktree de la tarea para que el
  autor resuelva (`conflictFiles` con los archivos), sin bloquear la cola; tras
  resolver se re-encola el mismo MR.
- Checks: `FRAGUA_MERGE_CHECKS` (JSON) si está definido, si no `checks` de
  `fragua.project.json`, si no los scripts `typecheck`/`smoke`/`test` de
  `package.json`; timeout `FRAGUA_MERGE_CHECK_TIMEOUT_MS`. Un check fallido deja
  el MR `rejected` con la salida recortada y no toca `main`.
- `cancel`: autor o admin (no en `checking`/`merged`); borrar una tarea cancela
  sus MRs pendientes (`merge.cancel`). Auditoría de todo el ciclo (`merge.*`).

## 9. `run_bash`: el agujero conocido

Mientras exista shell libre, un miembro puede salirse del worktree o tocar la
base. Medidas para F2:

- `run_bash` **no** está en el `writeSet` por defecto; se habilita por perfil.
- Comandos destructivos (`rm -rf`, `git push`, `git merge`, `npm publish`,
  `format`, `DROP`, `DELETE` masivo) se deniegan o exigen aprobación de
  `owner`/`admin`, no del propio ejecutor.
- `cwd` fijado al worktree, sin credenciales de GitHub en el entorno del run.
- Todo comando y salida queda en `audit_log`.
- El `autoApprove` es **por proyecto y por rol**; nunca global para miembros.
- Aislamiento real (usuario de SO o contenedor por tarea) = F5.

## 10. Multiagente de IA

Un agente se define con un perfil derivado de una especialidad:

```json
{
  "id": "agent-middle",
  "specialty": "middle",
  "scopeFrom": "middle",
  "tools": ["read_file", "write_file", "edit_file", "glob", "grep", "run_bash:test"],
  "approvals": { "shared-schema": ["middle", "backend"] },
  "maxSteps": 40
}
```

- **Hereda autoridad**: `actor_id` = humano que lo lanza; `actor_kind = agent`.
  No puede mergear, invitar ni cambiar configuración salvo que el humano pueda.
- **Sesión propia**: cada agente tiene su sesión/tarea, su worktree y su rama.
  Dos agentes del mismo humano siguen compitiendo por claims.
- **Coordinador** (`architect`): descompone, lee el manifiesto, crea tareas con
  `writeSet` disjunto, ordena dependencias. No escribe código de feature.
- **Workers**: frontend, middle, backend, dba, qa, docs, devops. Cada uno con su
  alcance y sus tests de aceptación.
- **Revisores**: QA y seguridad leen el diff y emiten hallazgos; no aprueban su
  propio trabajo.
- **Merger**: humano con `approve:merge`, o un agente con esa capacidad y
  *four eyes*. Es el único que toca la rama de integración.
- **Límite de concurrencia**: por GPU (una carga a la vez) y por proyecto
  (máximo N tareas activas, configurable). El resto espera en cola.
- **Contratos primero**: si dos workers dependen de un esquema o API, se crea
  antes la tarea de contrato (`middle`/`architect`). Los workers no editan el
  contrato por su cuenta: piden expansión.

Flujo típico de una feature:

1. El coordinador lee la petición y el manifiesto.
2. Define contrato y lo hace aprobar por los dueños.
3. Crea T1 (contrato) → T2 (frontend) ∥ T3 (backend) → T4 (QA) → T5 (docs).
4. Cada worker en su worktree, con claims y tests.
5. QA/seguridad revisan; hallazgos vuelven al worker.
6. El merger encola y mergea; se borran worktrees y ramas; auditoría.
7. Al cerrar el sprint: tag, backup y push a GitHub.

Implementado en F2.4 (`orchestrator.ts`, `routes.ts`, UI «Equipo IA»):

- `listAgentProfiles(manifest, tools)` deriva un perfil por dominio
  (`agent-<especialidad>`, `domains`, `write`, `tools` sin `run_bash`,
  `maxSteps`). `GET /api/projects/:id/profiles` los expone junto a `domains` y
  las especialidades del llamante.
- `POST /api/projects/:id/orchestrate` `{title?, tasks:[{title, specialty,
  paths?, model?, mode?}]}`: `planOrchestration` valida el plan completo antes
  de crear nada, calcula el `writeSet` de cada tarea desde su especialidad y
  rechaza con 409 si dos tareas del plan se solapan (hay que dividir por
  frontera de contrato). Respeta el límite de tareas activas y los conflictos
  con tareas activas existentes.
- Cada tarea creada es una sesión/worktree/rama propias con
  `actorKind: "agent"` y `actorId` = humano que lanzó el plan (hereda su
  autoridad; un member solo puede orquestar especialidades que él tiene, 403 si
  no). Auditoría `orchestrator.plan` con dominios, writeSets, `actorKind` y
  `actorId` por tarea; `task.create` por cada tarea.
- Los agentes pasan por la misma policy/claims/merge queue que los humanos; no
  heredan `autoApprove` global si son de un member y solo pueden encolar merge
  si su humano tiene `approve:merge` (o es owner/admin).

## 11. API y UI

Endpoints nuevos o cambiados:

| Método | Ruta | Quién | Qué hace |
|---|---|---|---|
| `GET` | `/api/projects/:id/manifest` | miembro | Manifiesto efectivo (o defaults) y si existe |
| `PUT` | `/api/projects/:id/manifest` | owner/admin | Valida y commitea `fragua.project.json` en `main` |
| `PATCH` | `/api/projects/:id/members/:userId` | owner/admin | Rol y/o perfil: `specialties`, `capabilities` (`approve:*`) |
| `POST` | `/api/projects/:id/tasks` | miembro | Crea tarea: worktree, rama, alcance derivado del manifiesto, claims |
| `GET/POST` | `/api/projects/:id/merges` | miembro / autor | Lista MRs / abre MR (`{sessionId}`): snapshot + diff |
| `GET` | `/api/projects/:id/profiles` | miembro | Perfiles de agente derivados del manifiesto |
| `POST` | `/api/projects/:id/orchestrate` | miembro (sus especialidades) / admin | Plan multiagente con writeSets disjuntos → tareas `agent` |
| `GET` | `/api/tasks/:id/scope` | miembro | Alcance base/efectivo, expansiones y actor |
| `POST` | `/api/tasks/:id/scope/expand` | autor | Solicitud de expansión (`{paths, reason}`) |
| `POST` | `/api/tasks/:id/scope/approve` | dueño dominio / admin | Aprueba expansión con TTL |
| `POST` | `/api/tasks/:id/scope/reject` | dueño dominio / admin | Rechaza expansión |
| `GET` | `/api/projects/:id/merges/:mergeId` | miembro | Detalle de un MR (incluye `requiredApprovals`) |
| `GET` | `/api/projects/:id/merges/:mergeId/diff` | miembro | Diff y stat del MR |
| `POST` | `/api/projects/:id/merges/:mergeId/approve\|reject` | no autor | Voto *four eyes*; satisface `approve:<dominio>` según capacidades |
| `POST` | `/api/projects/:id/merges/:mergeId/queue` | owner/admin o `approve:merge` | Encola/re-encola el merge (exige aprobaciones sensibles) |
| `POST` | `/api/projects/:id/merges/:mergeId/cancel` | autor/admin | Cancela un MR pendiente |
| `GET` | `/api/projects/:id/sprints` | miembro | Sprint activo, historial, remoto, ramas y `taskBaseBranch` |
| `POST` | `/api/projects/:id/sprints` | owner/admin | Abre un sprint (`{name?}`): reinicia la rama `sprint` desde `main`, tag `sprint-NN` |
| `POST` | `/api/projects/:id/sprints/close` | owner/admin | Cierra el sprint activo: bloquea tareas/MRs abiertos, genera `.github/CODEOWNERS`, merge `--no-ff` a `main`, tag anotado y backup bundle |
| `PUT` | `/api/projects/:id/remote` | owner/admin | Configura el remoto de publicación (`{url}`, rechaza credenciales embebidas) |
| `POST` | `/api/projects/:id/sprints/push` | owner/admin | Publica o reanuda el push por etapas (`main`, `tag`, `sprint`) al remoto |
| `GET` | `/api/projects/:id/audit` | admin+ | Auditoría |

Además, los MR de rutas `sensitive` del manifiesto exponen en `MergeView`
`requiredApprovals` (`capability`, `patterns`, `files`, `satisfiedBy`), y
`MergeService` exige al encolar que cada capacidad requerida tenga una
aprobación de alguien distinto del autor con esa capacidad (owner/admin del
servidor o proyecto las satisfacen; también `members.capabilities`).

UI:

- **Panel de tareas**: rama, worktree, autor, estado, claims, botón «abrir
  revisión».
- **Panel «quién edita qué»**: archivo, persona/agente, desde cuándo, TTL,
  liberar/pedir.
- **Badge de claim** en la tarjeta de sesión y aviso al intentar escribir.
- **Solicitud de expansión** con diff propuesto y aprobación del dueño.
- **Cola de merge** con checks, conflictos, requisitos de capacidades y botón de
  merge (solo autorizados).
- **Panel «Equipo IA»** (F2.4): edición del manifiesto para owner/admin, lista
  de perfiles de agente, formulario de plan multiagente (`orchestrate`), alcance
  de la tarea actual y solicitudes de ampliación con aprobar/rechazar.
- **Miembros** (F2.4): edición inline de especialidades y capacidades por
  miembro (solo owner/admin).
- **Panel «Sprints»** (F2.5): ramas y `taskBaseBranch`, abrir/cerrar sprint
  (owner/admin), remoto del proyecto, historial con tag, merge commit, commit
  de CODEOWNERS, backup y etapas del push (`main`, `tag`, `sprint`) con
  reanudación e idempotencia.
- **Auditoría** filtrable por usuario, tarea y acción.

## 12. Fases

| Fase | Contenido | Estimación |
|---|---|---|
| **F2.0 Seguridad** | Redactar `apiKey` en `/api/config`, `PATCH` solo owner, CORS allowlist, registro por invitación, `server_role`, primer usuario owner. `smoke:security`. | 0.5–1 día |
| **F2.1 Proyecto y tarea** | `projects.workspace_path`, `sessions.project_id` + worktree/branch/scope, membresía en todos los endpoints, UI de proyecto al crear sesión. | 1–2 días |
| **F2.2 Worktrees y claims** | Creación/limpieza de worktrees, `policy.ts`, claims con TTL/backoff/relevo, panel «quién edita qué», jail con `realpath`. `smoke:claims`. | 2–3 días |
| **F2.3 Merge queue** | MR, diff, aprobaciones, cola con lock, conflictos, auditoría. `smoke:merge`. | 2–3 días |
| **F2.4 Especialidades y orquestador** | ✅ Manifiesto, perfiles de agente, cálculo de `writeSet`, expansiones, coordinador multiagente. `smoke:roles`. | 2–3 días |
| **F2.5 Sprint y GitHub** | ✅ Rama de sprint, tag, backup, push por etapas, generación de CODEOWNERS. `smoke:sprint`. | 1–2 días |
| **F5** | Sandbox real: contenedor o usuario de SO por tarea, sin `run_bash` libre. | posterior |

## 13. Criterios de aceptación

1. Dos developers editan el mismo archivo a la vez: el segundo recibe el aviso
   de claim (o espera con backoff); ninguno sobrescribe al otro.
2. Un developer recibe `403` al intentar mergear, cambiar config o borrar
   modelos.
3. Un miembro de otro proyecto recibe `404` en sesión, worktree y workspace.
4. Ninguna respuesta contiene `apiKey`; solo `hasKey`.
5. Un hotspot (`package.json`, migración) tiene un único escritor a la vez; el
   resto espera en cola.
6. Un merge con conflicto devuelve la lista de archivos y no deja la rama a
   medias.
7. Un run cancelado libera sus claims al expirar el TTL (o al cancelar).
8. Un agente no puede escribir fuera de su `writeSet` aunque el prompt se lo
   pida; el error es explícito y auditado.
9. Un sprint abierto hace que las tareas y sus MR apunten a la rama `sprint`;
   cerrar con tareas activas falla, y cerrar sin pendientes produce
   `.github/CODEOWNERS`, merge `--no-ff` a `main`, tag `sprint-NN` y backup
   bundle. Un push fallido en una etapa se puede reanudar sin repetir las ya
   completadas y sin filtrar credenciales.
10. `npm run check` y `build:web` verdes, más `smoke:security`, `smoke:claims`,
    `smoke:merge`, `smoke:roles` y `smoke:sprint`.

## 14. Decisiones abiertas

1. **Worktree por tarea o por usuario**: propongo por tarea (más aislamiento,
   más limpieza). Por usuario simplifica el día a día pero reabre el conflicto.
2. **Rama de sprint intermedia o merge directo a `main`**: propongo sprint
   branch + tag, porque encaja con «consolidar y subir a GitHub por etapas».
3. **`reviewer` como rol o como capacidad**: propongo capacidad
   (`approve:*`) y rol `reviewer` solo si se quiere un usuario de solo revisión.
4. **Edición directa en disco**: si alguien abre el workspace del servidor con
   su IDE, Fragua no puede aplicar claims. Recomendación: en F2 todo pasa por
   Fragua; el acceso directo se reserva al owner y se documenta como fuera de
   garantía.
5. **TTL y *break-glass***: 30 min y solo `owner`/`admin` con motivo, ¿ok?
6. **`run_bash` para developers**: propongo denegado por defecto y, si se
   habilita, con aprobación y auditoría. ¿Se acepta esa fricción?

## 15. Estado de implementación

- **F2.0 Seguridad — ✅ implementado**: `server_role` (primer usuario `owner`,
  migración del más antiguo), invitaciones de un solo uso con email/rol/caducidad
  (`/api/users/invites`), registro cerrado sin invitación, `requireServer`,
  `PATCH /api/config` solo `owner` con validación de campos, mutaciones de
  modelos solo `owner`, `GET /api/config` sin `apiKey` (solo `hasKey`), CORS por
  allowlist (localhost, LAN privada y `FRAGUA_CORS_ORIGINS`), rate limit en
  login (por cuenta) y registro (por IP). Verificado con `npm run smoke:security`.
- **F2.1 Proyecto y tarea — ✅ implementado**: `projects.workspace_path` con repo
  git propio bajo `%APPDATA%\fragua\projects\<id>` (o ruta del owner),
  `sessions.project_id`/`worktree_path`/`branch`/`base_branch`/`actor_*`/`scope_json`/`status`;
  `POST /api/projects/:id/tasks` y `GET /api/projects/:id/tasks`; un worktree por
  tarea en `.fragua/worktrees/<proyecto>/<tarea>` con rama
  `fragua/<usuario>/<tarea>` (el agente corre con ese `cwd`); membresía de
  proyecto en sesiones, adjuntos, chat, runs y `/api/workspace?projectId|sessionId`;
  borrar tarea limpia worktree/rama/adjuntos; UI pasa el proyecto al crear sesión
  y muestra la rama. Verificado con `npm run smoke:projects`.
- **F2.2 Worktrees, claims y policy — ✅ implementado**: `policy.ts` aplica
  `writeSet`/`readSet`/`denySet`/`tools` y `hotspots` en el agente (con `deny`
  ganando siempre y traversal bloqueado); `write_file`/`edit_file` aceptan
  `expectedHash` (concurrencia optimista); jail con `realpath` en
  `tools/util.ts` y `tools/git.ts` (symlinks/junctions fuera del worktree
  rechazados). `file_claims` y `audit_log` en `team.db`: claims exclusivos por
  ruta normalizada y sesión, TTL 30 min configurable, heartbeat mientras el run
  vive, backoff exponencial con jitter, petición de relevo, liberación por el
  titular, *break-glass* de owner/admin con motivo obligatorio y auditoría;
  borrar tarea o cancelar run libera claims. API: `GET/POST
  /api/projects/:id/claims[/:key/release|request]` y `GET /api/projects/:id/audit`
  (solo admin). `run_bash` queda fuera del scope por defecto y exige
  owner/admin del servidor o del proyecto, con comando/salida auditados; en
  tareas de proyecto los members no heredan el `autoApprove` global. Panel
  «Claims» en la UI (quién edita qué, TTL, liberar/pedir relevo/romper y
  auditoría reciente). Verificado con `npm run smoke:claims`.
- **F2.3 Merge queue — ✅ implementado**: `merge.ts` (`MergeService`), tablas
  `merge_requests`/`merge_approvals`, endpoints de MR/diff/aprobaciones/cola/cancel,
  *four eyes*, lock por proyecto, checks por manifiesto/`FRAGUA_MERGE_CHECKS`,
  merge `--no-ff` real a `main` con conflicto devuelto al worktree, limpieza de
  worktree/rama/claims y auditoría `merge.*`; panel «Merges» y botón «Abrir
  revisión» en la UI. Verificado con `npm run smoke:merge`.
- **F2.4 Especialidades, expansiones y orquestador — ✅ implementado**:
  `manifest.ts` (`parseManifest`, `readProjectManifest`, `buildTaskScope`,
  `requiredCapabilitiesForPaths`); `orchestrator.ts` (`listAgentProfiles`,
  `buildAgentProfile`, `planOrchestration`); migración `members.specialties` /
  `capabilities`, tabla `scope_expansions` y auditoría; cálculo de `writeSet` por
  dominio con `paths` opcionales, deny/hotspots del manifiesto y sin `run_bash`;
  solapamiento 409 entre tareas domain-scoped activas y límite
  `FRAGUA_MAX_ACTIVE_TASKS`; `PATCH /api/projects/:id/members/:userId`,
  `GET/PUT /api/projects/:id/manifest`, `GET /api/projects/:id/profiles`,
  `POST /api/projects/:id/orchestrate`, `GET /api/tasks/:id/scope` y
  `POST /api/tasks/:id/scope/{expand,approve,reject}` con TTL y autoridad
  dueño/admin; `approve:merge`, `approve:security`, `approve:schema`,
  `approve:data`, `approve:infra` aplicadas en la cola de merge y en
  `requiredApprovals`; agente denegado al escribir `fragua.project.json` sin
  owner/admin y al usar `run_bash`; UI «Equipo IA», perfil en Miembros y
  capacidades en la cola de merges. Verificado con `npm run smoke:roles`.
- **F2.5 Sprint y GitHub — ✅ implementado**: `sprint.ts` (`SprintService`,
  `buildCodeowners`, `normalizeRemoteUrl`), `projects.remote_url` y tabla
  `sprints`; las tareas y sus MR nacen de la rama `sprint` cuando hay sprint
  activo; apertura reiniciando la rama desde `main`; cierre solo owner/admin y
  sin tareas activas ni MRs abiertos contra la rama, con `.github/CODEOWNERS`
  determinista desde `manifest.domains`, merge `--no-ff` a `main`, tag anotado
  `sprint-NN` y backup bundle de todas las refs; push opcional a GitHub/mirror
  por etapas reanudables e idempotentes (`main`, `tag`, `sprint`) con token solo
  en el servidor (`FRAGUA_GITHUB_TOKEN`/`GITHUB_TOKEN`/`GH_TOKEN`, sin
  credenciales en URLs ni entorno de agentes/checks), auditoría `sprint.*` y
  panel «Sprints» en la UI. Verificado con `npm run smoke:sprint`.
