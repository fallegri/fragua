# Control de cambios — F3.9: chat compartido por proyecto

Registro del cambio que hace que los **miembros de un proyecto compartan el
chat del proyecto**: ven el proyecto y sus sesiones, leen los mensajes del
owner y pueden escribir en la misma sesión (útil para Plan/Build y, sobre todo,
para planificación en equipo).

## 1. Punto de rollback

| Campo | Valor |
|---|---|
| Fecha | 2026-12-27 |
| Fase | F3.9 — Chat compartido por proyecto |
| Tag | `rollback-f3.9-chat-compartido` |
| Commit base | `866e291` (`fix(runtime): acepta llama-server lanzador con llama-server-impl.dll al extraer`) |
| Rama | `main` (baseline con `origin/main` en `866e291`) |

El tag es anotado y apunta al cierre estable de F3.8 + fix de extracción. Los
archivos sin seguimiento del baseline (`REPLICACION.md`, `iniciar-fragua.bat`,
`dashboard.PNG`) no forman parte del tag y no se modifican en esta fase.

### Volver al punto de rollback

```powershell
# 1. Detener Fragua (Ctrl+C o cerrar la ventana de iniciar-fragua.bat)
# 2. Restaurar el código al baseline
git checkout rollback-f3.9-chat-compartido

# 3. Opcional: volver a main cuando se quiera continuar
# git checkout main

# 4. Reinstalar/verificar y arrancar
npm.cmd install
npm.cmd run build:web
npm.cmd run dev:server
```

Si se quiere revertir solo el commit de la fase conservando el historial:

```powershell
git revert <commit-de-cierre-F3.9>
```

Los datos persistidos en `%APPDATA%\fragua` no cambian de estructura: no hay
tablas ni columnas nuevas ni claves obligatorias. Las sesiones ya guardadas
con `project_id` pasan a comportarse como chats compartidos del proyecto sin
migración.

## 2. Alcance del cambio

- **Servidor** (`apps/server/src/routes.ts`):
  - Las sesiones con `projectId` son **chats compartidos** del proyecto: el
    miembro puede leer (`GET /api/sessions/:id`), escribir
    (`POST /api/sessions/:id/chat`), adjuntar
    (`POST /api/sessions/:id/attachments`), cambiar modo/modelo/título
    (`PATCH /api/sessions/:id`) y aprobar/cancelar un run en curso
    (`POST /api/runs/:runId/approve|cancel`).
  - Borrar (`DELETE /api/sessions/:id`) sigue siendo exclusivo del dueño de la
    sesión.
  - `GET /api/sessions/:id` añade `running: boolean` para que la UI sepa si
    otro miembro está ejecutando en el chat compartido.
  - El aislamiento se mantiene: un no miembro recibe `403`/`404`; los chats
    personales sin proyecto siguen siendo privados (`404` para otro usuario).
  - Los permisos de proyecto y runtime/modelos no cambian: un miembro sigue
    sin `run_bash` ni auto-approve de owner/admin; cada miembro usa su propia
    IA al enviar (`resolveModel` con su usuario).
- **UI** (`apps/web/src/App.tsx`, `components/Sidebar.tsx`, `api.ts`,
  `types.ts`):
  - Refresco periódico (5 s) y al recuperar foco de **proyectos y sesiones**:
    al añadir un miembro al proyecto, este y los chats del owner aparecen sin
    recargar la página.
  - Refresco en vivo del chat de proyecto abierto (2,5 s): mensajes nuevos de
    otros miembros y aviso «Hay una ejecución en curso en este chat
    compartido» con el envío deshabilitado mientras tanto.
  - El selector de modelo elige un modelo válido para el usuario si el modelo
    guardado en la sesión es personal de otro miembro; el envío usa el modelo
    seleccionado por quien escribe.
  - Marca «compartido» en el topbar y en las sesiones de proyecto del
    sidebar; el botón de borrar solo aparece en sesiones propias.
  - El modo Plan/Build del chat compartido se sincroniza entre miembros.
- **Pruebas y docs**:
  - `scripts/smoke-projects.ts`: el miembro escribe en el chat del owner, ve
    el historial compartido, cambia el modo, adjunta un archivo y no puede
    borrar la tarea ajena; no miembro y chats privados siguen aislados.
  - `README.md` y `docs/TEAM-LAN-F3.md` actualizados.

## 3. Riesgos y mitigaciones

| Riesgo | Mitigación |
|---|---|
| Dos miembros ejecutan a la vez en el mismo chat | `state.runs` rechaza el segundo envío con `409`; la UI muestra el aviso y deshabilita Enviar mientras `running` siga activo. |
| Un miembro borra el chat/tarea del owner | `DELETE` sigue exigiendo propiedad de la sesión; el botón × solo se muestra en sesiones propias. |
| Modelo personal del owner no disponible para el miembro | El miembro elige su propio modelo; al abrir la sesión se cae a un modelo válido del usuario; cada envío resuelve el modelo con su cuenta. |
| Respuesta de fondo vieja pisa una sesión recién creada | La limpieza de sesión actual en `refreshSessions` usa secuencia de petición; el refresco de sesión ignora respuestas que llegan durante un streaming. |
| Fuga entre proyectos o chats privados | La participación usa la misma comprobación de membresía (`accessibleSession`); los chats sin `projectId` no se comparten. |

## 4. Registro de cambios

| Fecha | Cambio | Verificación |
|---|---|---|
| 2026-12-27 | Punto de rollback `rollback-f3.9-chat-compartido` y creación de este documento | Tag anotado sobre `866e291` |
| 2026-12-27 | Implementación F3.9: chat compartido por proyecto, refresco de proyectos/sesiones/chat y aviso de ejecución compartida | `npm.cmd run check` y `npm.cmd run build:web` en verde |

### Verificación de cierre (F3.9)

- `npm.cmd run check` en verde (incluye `smoke:projects` ampliado).
- `npm.cmd run build:web` en verde.
- Caso guía cubierto en `smoke:projects`: owner crea proyecto y tarea, añade a
  un miembro; el miembro lista proyecto y tareas, lee el chat, cambia el modo
  a plan, escribe en la misma sesión, adjunta un archivo y no puede borrar la
  tarea; el owner ve el mensaje del miembro. Un tercer usuario no miembro y
  un chat privado del owner siguen devolviendo `404`.
