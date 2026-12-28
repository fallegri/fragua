# Control de cambios — F3.8: progreso de actualización, dashboard y parar servicio

Registro de cambios y punto de rollback para tres mejoras de la gestión local:

1. Progreso visible al actualizar/instalar `llama.cpp` (fases, barra y resultado).
2. Carga clara del modelo y mini dashboard del servicio principal (modelo,
   contexto, VRAM, uptime/PID).
3. Botones **Detener modelo** y **Parar servicio** (principal y ayudante).

## 1. Punto de rollback

| Campo | Valor |
|---|---|
| Fecha | 2026-12-27 |
| Fase | F3.8 — Progreso de actualización + dashboard + parar servicio |
| Tag | `rollback-f3.8-progreso-dashboard` |
| Commit base | `fed3d1a` (`feat(f3.7): actualizacion de llama.cpp al iniciar y buscador de GGUF`) |
| Rama | `main` (baseline con `origin/main` en `fed3d1a`) |

El tag es anotado y apunta al cierre estable de F3.7. Los archivos sin
seguimiento del baseline (`REPLICACION.md`, `iniciar-fragua.bat`) no forman
parte del tag y no se modifican en esta fase.

### Volver al punto de rollback

```powershell
# 1. Detener Fragua (Ctrl+C o cerrar la ventana de iniciar-fragua.bat)
# 2. Restaurar el código al baseline
git checkout rollback-f3.8-progreso-dashboard

# 3. Opcional: volver a main cuando se quiera continuar
# git checkout main

# 4. Reinstalar/verificar y arrancar
npm.cmd install
npm.cmd run build:web
npm.cmd run dev:server
```

Si se quiere revertir solo el commit de la fase conservando el historial:

```powershell
git revert <commit-de-cierre-F3.8>
```

Los datos persistidos en `%APPDATA%\fragua\config.json` no cambian de
estructura en esta fase: no hay claves nuevas obligatorias.

## 2. Alcance del cambio

- **Runtime** (`packages/runtime`):
  - `installLlamaServer()` acepta `onProgress`, `beforeExtract` y `fetcher`
    (objeto de opciones) y reporta `resolving`, `downloading` (bytes/total,
    también para el runtime CUDA), `extracting` y `done`.
  - `RuntimeStatus` añade `pid`, `startedAt`, `context`, `ngl`, `threads`,
    `modelFile` y `modelLabel`; `SupervisorOptions.onStatus` notifica cambios
    de estado en vivo (`loading`, `ready`, `error`, `idle`).
  - `RuntimeManager` emite `status`/`helper_status` al entrar en `loading`,
    permite cancelar una carga principal en curso (queda `idle`, no `error`)
    y expone `createSupervisor` para pruebas.
  - `readGpuUsage()` consulta `nvidia-smi` (uso/total de VRAM y temperatura).
- **Servidor** (`apps/server`):
  - `AppState.llamaInstall` con fases (`resolving`, `downloading`,
    `extracting`, `restarting`, `done`, `error`), versión, backend, asset,
    bytes, progreso, error y resultado del reinicio; expuesto en `/api/info`
    y `/api/models` y por SSE (`llama_install`).
  - `POST /api/models/binary/install` devuelve `409` si ya hay una
    instalación en curso; detiene principal/ayudante antes de extraer y los
    reinicia al terminar (o los restaura si falla). Tras instalar vuelve a
    comprobar la actualización.
  - `POST /api/models/stop` (owner/admin): detiene principal y ayudante.
  - `POST /api/models/:id/load` devuelve `409` si ya hay una carga o una
    instalación en curso.
  - `GET /api/gpu`: uso de GPU cacheado unos segundos (solo lectura).
- **UI** (`apps/web`):
  - Tarjeta **Principal (GPU)**: barra y texto de progreso de instalación,
    aviso de carga con spinner/tiempo, mini dashboard 2×2 (Modelo, Contexto,
    VRAM, Uptime/PID) y botones **Detener modelo** / **Parar servicio**.
  - Topbar: chips `GPU: cargando…`, `RAM: cargando…` y aviso de
    actualización de `llama.cpp` en curso.
  - Al cargar un modelo el panel permanece abierto mostrando el progreso.
- **Pruebas y docs**: ampliación de `scripts/smoke-models.ts` y
  `scripts/smoke-security.ts`, documentación de fase.

## 3. Riesgos y mitigaciones

| Riesgo | Mitigación |
|---|---|
| Archivos bloqueados en Windows al actualizar | Se detienen principal y ayudante antes de extraer y se reinician después. |
| Doble clic en actualizar/descargar | `409` en servidor y botones deshabilitados durante la instalación. |
| Actualización fallida deja sin modelo | Se intenta restaurar los modelos que estaban activos y se muestra el error. |
| Detener durante la carga deja estado `error` | Cancelación explícita: la carga cancelada termina en `idle`. |
| `nvidia-smi` no disponible | La tarjeta muestra tamaño del modelo/VRAM detectada o «VRAM no disponible». |
| Permisos | Instalar, detener y parar servicio siguen siendo owner/admin; miembros en modo lectura. |

## 4. Registro de cambios

| Fecha | Cambio | Verificación |
|---|---|---|
| 2026-12-27 | Punto de rollback `rollback-f3.8-progreso-dashboard` y creación de este documento | Tag anotado sobre `fed3d1a`; `git show rollback-f3.8-progreso-dashboard` |
| 2026-12-27 | Implementación F3.8: progreso/SSE/reinicio de modelos al actualizar llama.cpp, dashboard 2×2 (modelo, contexto, VRAM, uptime/PID), aviso de carga y botones Detener modelo / Parar servicio | `npm.cmd run check` y `npm.cmd run build:web` en verde (ver detalle abajo) |
| 2026-12-27 | Corrección: builds recientes de llama.cpp en Windows traen `llama-server.exe` como lanzador de ~10 KB y la implementación en `llama-server-impl.dll`; la validación lo rechazaba como «extraído parece inválido (10240 bytes)» | `assertValidLlamaServer()` valida cabecera ejecutable y suma la DLL compañera; probado contra el build real `b13736-vulkan` y con casos nuevos en `smoke:models`; `npm.cmd run check` y `npm.cmd run build:web` en verde |

### Verificación de cierre (F3.8)

- `npm.cmd run check` en verde:
  - `smoke:runtime`: metadatos `pid`/`context`/`ngl`/`startedAt` en `loading`,
    evento de estado y cancelación a `idle`.
  - `smoke:models`: `installLlama` simulado con progreso por SSE, `409` para
    doble instalación y carga durante instalación, parada/reinicio de principal
    y ayudante con el mismo modelo/configuración, `POST /api/models/stop`,
    permisos y `GET /api/gpu`.
  - `smoke:security`: `POST /api/models/stop` prohibido para miembros (403).
- `npm.cmd run build:web` en verde.
- Comprobación real: `GET /api/gpu` devolvió la GTX 1070 con VRAM usada/total,
  temperatura y utilización en el equipo de pruebas.
