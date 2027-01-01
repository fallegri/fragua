# Control de cambios — F5: Circuit Breaker y concurrencia

Registro de la fase **F5** («Circuit Breaker determinístico y cuello de botella
del servidor»): hasta 2 intentos locales con verificación determinística,
escalado único a un modelo frontier con micro-especificación/diff/stacktrace/
versiones, auditoría en `llm_routing_events`, guardado de soluciones como
`SKILL.md`, semáforo justo por carril (`local`/`helper`/`external`) y
`--parallel` configurable con estimación y presupuesto de VRAM.

## 1. Punto de rollback

| Campo | Valor |
|---|---|
| Fecha | 2026-12-29 |
| Fase | F5 — Circuit Breaker y concurrencia |
| Tag | `rollback-f5-circuit-breaker` |
| Commit base | `3adf54e` (`feat(security): fundaciones y seguridad F4 (scrub, WAL, AGENTS.md, rutas modulares y errores UI)`) |
| Rama | `main` |

El tag es anotado y apunta al cierre estable de F4. Los archivos sin
seguimiento del baseline (`CONTEXTO_ACTUAL_FRAGUA.md`, `REPLICACION.md`,
`iniciar-fragua.bat`, `dashboard.PNG`) no forman parte del tag y no se
modifican en esta fase.

### Volver al punto de rollback

```powershell
# 1. Detener Fragua (Ctrl+C o cerrar la ventana de iniciar-fragua.bat)
# 2. Restaurar el código al baseline
git checkout rollback-f5-circuit-breaker

# 3. Opcional: volver a main cuando se quiera continuar
# git checkout main

# 4. Reinstalar/verificar y arrancar
npm.cmd install
npm.cmd run build:web
npm.cmd run dev:server
```

Si se quiere revertir solo el commit de la fase conservando el historial:

```powershell
git revert <commit-de-cierre-F5>
```

Compatibility notes: no hay migración destructiva. En `team.db` se crea la
tabla nueva `llm_routing_events` (`CREATE TABLE IF NOT EXISTS`); el código de
F4 simplemente la ignora si se vuelve atrás. `SKILL.md` son archivos de texto
en `<FRAGUA_HOME>/skills/` que tampoco afectan al código anterior. La config
añade bloques `verify`, `escalation`, `concurrency` y `local.parallel`; los
valores ausentes se normalizan a defaults (`verify` activo con lista vacía,
`escalation` vacío, `concurrency` 4/1, `parallel` 1), por lo que un
`config.json` de F4 sigue siendo válido.

## 2. Alcance del cambio

### 2.1 Cola justa por carril (`packages/core/src/queue.ts`)

- `FairQueue` implementa un semáforo FIFO por carril con límite configurable,
  sin bloquear el event loop:
  - `acquire({ lane, meta, signal, onUpdate })` devuelve un `QueueLease` con
    `release()` idempotente; si el carril está lleno, encola y notifica
    `state: "queued"` con la posición visible.
  - Cancelación en espera vía `AbortSignal`: rechaza con `AbortError`
    («Ejecución cancelada en cola»), recalcula posiciones del resto y emite
    snapshot; un signal ya abortado se rechaza sin encolar. La cancelación de
    una petición ya activa se gestiona al liberar el lease.
  - `setLimit()` drena la cola inmediatamente si sube el límite;
    `status()` devuelve `lanes` (límite, activos, en cola, entradas con
    `enqueuedAt`/`waitMs`) y totales; cada cambio invoca `onChange(snapshot)`.
- `createAskHelperTool` (`packages/core/src/tools/helper.ts`) acepta
  `acquireSlot(signal)` y libera el lease en `finally`; `AppState` lo conecta
  al carril `helper` (el timeout/cancelación de la herramienta propaga el
  `AbortSignal`).

### 2.2 Circuit Breaker determinístico (`packages/core/src/circuit-breaker.ts`)

- `runWithCircuitBreaker(opts)` ejecuta el flujo del agente local:
  1. Hasta `maxLocalAttempts` (default 2) intentos con el modelo local.
  2. Si hubo escritura real (`write_file`/`edit_file`/`run_bash` exitoso), tras
     cada intento corre los comandos de verificación en orden y para en el
     primer fallo (timeout por comando, salida acotada y auditada). Clasifica
     el motivo como `lint_error` / `type_error` / `test_failure` según `kind`
     del comando o heurística sobre la salida.
  3. El intento 2 recibe el stacktrace/salida exacta del fallo mediante un
     prompt de reintento **transitorio** (no se persiste en el historial).
  4. Si los 2 intentos fallan, emite `escalation` y escala UNA sola vez al
     modelo frontier configurado con un prompt que contiene únicamente:
     micro-especificación, diff actual del workspace (incluye extracto de
     archivos nuevos sin seguimiento), stacktrace/salida de verificación y
     versiones del entorno (`node`, plataforma, SO). El prompt de escalado no
     se persiste en el chat.
  5. Si la verificación final pasa tras el escalado, guarda la solución como
     `SKILL.md` en `<FRAGUA_HOME>/skills/skill-<slug>/SKILL.md` (frontmatter
     con nombre, descripción, fecha, modelo, motivo e intentos; secciones de
     micro-especificación, checks, stacktrace y diff) y emite `skill_saved`.
     Las soluciones locales correctas NO crean skills (ADR-004).
  6. Si no hay frontier o la verificación final también falla, lanza un error
     explícito en español y audita el evento de enrutamiento no escalado.
- Respuestas puramente conversacionales (sin mutaciones) no ejecutan
  verificación y registran el enrutamiento con `escalationReason: "none"`.
- `recordRouting` entrega a persistencia `phase`, `localAttempts`, `escalated`,
  `escalationReason`, `modelUsed`, `tokensIn`, `tokensOut`; cualquier fallo de
  auditoría se aísla y nunca rompe la ejecución.
- Se añaden exports en `@fragua/core` (`queue`, `circuit-breaker`) y los tipos
  de eventos F5 (`attempt`, `verify_start`, `verify_end`, `escalation`,
  `skill_saved`, `queue`, `done.usage`).

### 2.3 Auditoría `llm_routing_events` (`packages/core/src/team.ts`)

- Nueva tabla SQLite con índices por fecha, sesión, proyecto y motivo.
- Métodos `recordRoutingEvent`, `listRoutingEvents({ sessionId, projectId, limit })`
  y `routingStats({ sessionId, projectId })` (`total`, `escalated`,
  `escalationRate`, `byReason`).

### 2.4 Configuración (`packages/core/src/config.ts`, `types.ts`, `manifest.ts`)

- `LocalConfig.parallel` (default 1) y `VerifyConfig` (`enabled`, `commands`,
  `useManifestChecks`, `timeoutMs`), `EscalationConfig.model` y
  `ConcurrencyConfig` (`external`, `helper`), con normalizadores y carga
  compatibles hacia atrás.
- `ManifestCheck.kind` opcional (`lint`/`type`/`test`) para los `checks` de
  `fragua.project.json`.
- Verificación efectiva: `config.verify.commands` o, si está vacío y
  `useManifestChecks` está activo, los `checks` del manifiesto del workspace.

### 2.5 Runtime y VRAM (`packages/runtime/src/`)

- El supervisor acepta `parallel`, emite `--parallel <n>` en
  `buildLlamaArgs` cuando `n >= 1`, y expone `setParallel`/`setContext` para
  aplicar cambios en la próxima carga. `RuntimeStatus` incluye `parallel`.
  `local.context` tiene prioridad sobre el contexto del modelo al cargar y
  validar (`resolveLoadContext`), y `buildLlamaArgs` multiplica `--ctx-size`
  por `--parallel` porque llama.cpp reparte el contexto total entre ranuras:
  así cada ranura recibe el contexto configurado.
- `estimateParallelResources` calcula pesos (sin duplicar), KV por ranura y
  total; `validateParallelBudget` compara contra el presupuesto de VRAM del
  hardware (`bestGpu`/`vramBudgetBytes`) y explica el exceso.
- `RuntimeManager` propaga `parallel` y `setParallel`/`setContext`.

### 2.6 Servidor (`apps/server/src/`)

- `AppState` crea `modelQueue` con carriles `local` (límite `local.parallel`),
  `helper` y `external` (`concurrency`), emite eventos SSE `queue` en
  `/api/models/events`, y en `updateConfig` sincroniza límites y runtime.
- `PATCH /api/config` (solo owner) acepta y valida `local` (`parallel`,
  `context`, `port`, `ngl`, `llamaServerPath`, sin `helper`),
  `verify`, `escalation` (permite borrar con `null`) y `concurrency`.
- `sessions.ts` integra Circuit Breaker cuando el modelo es local y hay
  comandos de verificación; usa `runAgent` normal en el resto. Cada run toma
  un lease del carril correspondiente con eventos SSE `queue`
  (`queued`/`update`/`started`/`left`), y el escalado a frontier toma lease en
  su propio carril si difiere. Al cancelarse el SSE se libera el lease y no se
  emite un evento `error` espurio; se registran eventos de auditoría y se
  persisten los mensajes reales del historial.
- Nuevas rutas: `GET /api/queue`, `GET /api/routing/events` (con filtros y
  permisos por sesión/proyecto/rol), `GET /api/models/parallel-estimate`.
  `/api/info` y `/api/models` exponen `local`, `verify`, `escalation`,
  `concurrency` y `queue`. `POST /api/models/:id/load` valida el presupuesto
  de VRAM y responde `409` con el detalle si `--parallel`/contexto no caben.

### 2.7 UI (`apps/web/src/`)

- Tipos y `api.ts` ampliados: `ConfigPatch`, `QueueSnapshot`, `RoutingEvent`,
  `RoutingStats`, `ParallelEstimateResult`, eventos F5 de `AgentEvent` y
  `RuntimeEvent` `queue`; nuevas llamadas `queue`, `routingEvents`,
  `parallelEstimate` y `patchConfig` ampliado.
- `App.tsx`: estado global `queue`, actualización por SSE `queue` y
  `applyRunQueue`, manejo de eventos de chat `attempt`, `verify_start`,
  `verify_end`, `escalation`, `skill_saved` y `queue`; guardado de config F5
  con recarga de modelos.
- `Chat.tsx`/`styles.css`: filas/timeline para intentos locales/escalados,
  verificación (con salida desplegable), escalado, `SKILL.md` guardada y
  estado de cola.
- `ModelsPanel.tsx`: tarjeta F5 con `--parallel`, contexto por ranura,
  concurrencia externa/ayudante, timeout, modelo frontier, comandos de
  verificación (formato `nombre | comando | kind`), estimación VRAM, cola
  visible por carril y auditoría reciente de enrutamiento.

### 2.8 Pruebas y documentación

- `scripts/mock-llm.ts`: callback opcional `decide(payload, requestIndex)`
  para respuestas controladas por prueba (`toolCall`, `text`, `usage`),
  manteniendo intacto el comportamiento por defecto de los smokes previos.
- `scripts/smoke-f5.ts` (`npm run smoke:f5`): cola FIFO/cancelación/límites;
  `--parallel` y presupuesto VRAM; APIs F5 y validaciones de `PATCH /config`;
  Circuit Breaker E2E con 2 fallos locales + escalado frontier (micro-spec,
  diff, stacktrace y versiones en el prompt), auditoría, `SKILL.md`, historial
  sin prompts transitorios; éxito local sin skill; respuesta conversacional
  sin verificación; error sin frontier; cola E2E con dos chats y cancelación;
  permisos owner/member.
- `package.json`: `smoke:f5` añadido a `check`.
- `README.md`: estado F5 y notas de uso.

## 3. Riesgos y mitigaciones

| Riesgo | Mitigación |
|---|---|
| Sobrecargar la VRAM con `--parallel` | Los pesos no se duplican, pero cada ranura añade KV/buffers; `GET /api/models/parallel-estimate` y `POST /api/models/:id/load` validan contra el presupuesto de hardware (409 con explicación) y la UI muestra la estimación. |
| Peticiones locales/ayudante/externas saturando el servidor | Semáforo FIFO por carril con límite configurable; el resto espera con posición visible y puede cancelarse por `AbortSignal` sin dejar leases colgados (`finally`). |
| Escalado abusivo o costes inesperados | Solo se escala una vez tras 2 intentos locales fallidos con verificación determinística; el prompt frontier se limita a micro-spec/diff/stacktrace/versiones, con truncados; todo se audita en `llm_routing_events`. |
| Prompts transitorios contaminando el historial | El reintento con stacktrace y el prompt de escalado se mantienen fuera de `messages` persistidos; solo se guardan los mensajes reales de asistente/herramientas. |
| `SKILL.md` con soluciones incorrectas | Solo se guarda cuando el escalado a frontier pasa la verificación final; las respuestas locales correctas no crean skills. |
| Comandos de verificación mal configurados o colgados | Validación estricta en `PATCH /api/config` (formatos y rangos), timeout configurable por comando, salida acotada y entorno sin credenciales (`withoutCredentials`). |
| Regresión en smokes previos | El Circuit Breaker solo se activa con modelo local + comandos; `runAgent` sigue igual para el resto; mock-llm mantiene el comportamiento por defecto; `npm run check` completo en verde. |
| Cambios de comportamiento no deseados en el modelo de roles | No se toca el modelo de roles ni se adelantan F6–F8 (federación, SDD vivo, RBAC, MCP/Skills). |

## 4. Registro de cambios

| Fecha | Cambio | Verificación |
|---|---|---|
| 2026-12-29 | Punto de rollback `rollback-f5-circuit-breaker` y creación de este documento | Tag anotado sobre `3adf54e` |
| 2026-12-29 | `FairQueue`, cola de `ask_helper` y eventos de cola | `smoke:f5` (FIFO, cancelación, límites, cola E2E) |
| 2026-12-29 | Circuit Breaker, `llm_routing_events`, `SKILL.md` | `smoke:f5` (2 fallos + frontier + auditoría + skill) |
| 2026-12-29 | `--parallel`, estimación/budget VRAM y APIs F5 | `smoke:f5` + `typecheck` |
| 2026-12-29 | Integración server/SSE y `PATCH /api/config` F5 | `smoke:f5` (APIs, permisos, cancelación) |
| 2026-12-29 | UI F5 (eventos, cola, tarjeta de configuración y auditoría) | `build:web` |
| 2026-12-29 | Documentación F5 y README actualizados | `npm.cmd run check` y `npm.cmd run build:web` en verde |
| 2027-01-01 | `local.context` efectivo al cargar/validar y `--ctx-size` por ranura con `--parallel` | `npm.cmd run check` (incluye smoke F5) y `build:web` en verde; carga real `--parallel 2 --ctx-size 7680` por ranura |

### Verificación de cierre (F5)

- `npm.cmd run check` en verde (typecheck + 14 smokes, incluidos `smoke:api` y
  `smoke:f5`).
- `npm.cmd run build:web` en verde.
- Pruebas específicas de F5:
  - cola FIFO por carril con posición visible, cancelación en espera, drenaje
    al subir el límite y liberación de leases;
  - `buildLlamaArgs` emite `--parallel`, la estimación no duplica pesos y
    multiplica KV por ranura, y `validateParallelBudget` detecta exceso;
  - Circuit Breaker: 2 intentos locales con stacktrace en el reintento,
    escalado único a frontier con micro-especificación/diff/stacktrace/
    versiones, verificación final correcta, `skill_saved` + `SKILL.md`,
    `llm_routing_events` y stats, historial sin prompts transitorios;
  - éxito local sin skill, respuesta conversacional sin verificación y error
    explícito sin frontier configurado;
  - APIs `/api/queue`, `/api/routing/events`, `/api/models/parallel-estimate`,
    validaciones de `PATCH /api/config` y permisos owner/member;
  - cola E2E con dos chats simultáneos y cancelación de una petición en
    espera sin dejar runs huérfanos.
