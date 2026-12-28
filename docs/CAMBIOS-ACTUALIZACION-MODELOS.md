# Control de cambios — F3.7: actualización de llama.cpp y buscador de GGUF

Registro de cambios y punto de rollback para dos mejoras de gestión local:

1. Comprobación automática de actualizaciones de llama.cpp al iniciar el
   servidor (si hay internet) y aviso en el panel.
2. Selector de archivos `.gguf` en el equipo servidor para la sección
   «Usar un modelo ya descargado».

## 1. Punto de rollback

| Campo | Valor |
|---|---|
| Fecha | 2026-12-27 |
| Fase | F3.7 — Actualización de llama.cpp + buscador de GGUF |
| Tag | `rollback-f3.7-actualizacion-modelos` |
| Commit base | `421aa23` (`feat(f3.6): cargador dual y ayudante en RAM`) |
| Rama | `main` (baseline con `origin/main` en `421aa23`) |

El tag es anotado y apunta al cierre estable de F3.6. Los archivos sin
seguimiento del baseline (`REPLICACION.md`, `iniciar-fragua.bat`) no forman
parte del tag y no se modifican en esta fase.

### Volver al punto de rollback

```powershell
# 1. Detener Fragua (Ctrl+C o cerrar la ventana de iniciar-fragua.bat)
# 2. Restaurar el código al baseline
git checkout rollback-f3.7-actualizacion-modelos

# 3. Opcional: volver a main cuando se quiera continuar
# git checkout main

# 4. Reinstalar/verificar y arrancar
npm.cmd install
npm.cmd run build:web
npm.cmd run dev:server
```

Si se quiere revertir solo el commit de la fase conservando el historial:

```powershell
git revert <commit-de-cierre-F3.7>
```

Los datos persistidos en `%APPDATA%\fragua\config.json` no cambian de
estructura en esta fase: no hay claves nuevas obligatorias.

## 2. Alcance del cambio

- **Runtime** (`packages/runtime`): detección del build instalado a partir de
  la ruta (`bin/<tag>-<backend>/`), consulta del último release compatible con
  SO/arquitectura con timeout corto, comparación de builds y estado
  `LlamaUpdateInfo` (`idle`, `checking`, `up-to-date`, `available`,
  `not-installed`, `unknown`, `offline`, `error`).
- **Servidor** (`apps/server`):
  - Comprobación en segundo plano al arrancar (`index.ts`), sin bloquear el
    arranque; si no hay internet queda `offline`. Se puede desactivar con
    `FRAGUA_UPDATE_CHECK=off`.
  - Estado `llamaUpdate` en `AppState`, expuesto en `/api/info` y
    `/api/models`, y emitido por SSE como `llama_update`.
  - `POST /api/models/binary/check-update` (owner/admin) y nueva
    comprobación tras instalar/actualizar llama.cpp.
  - `GET /api/models/browse` (owner/admin): navegación de solo lectura por el
    sistema de archivos del servidor mostrando unidades, accesos rápidos,
    carpetas y archivos `.gguf` con tamaño.
- **UI** (`apps/web`):
  - Tarjeta **Principal (GPU)**: estado de actualización de llama.cpp, botón
    «Buscar actualización» y «Actualizar a …» cuando hay una nueva. Los
    miembros ven el estado en modo lectura.
  - **Usar un modelo ya descargado**: botones «Buscar…» para el GGUF y el
    `mmproj`, con modal de navegación (subir carpeta, unidades/accesos
    rápidos, filtro por nombre). Solo owner/admin.
- **Pruebas y docs**: `scripts/smoke-models.ts`, ampliación de
  `scripts/smoke-security.ts`, `package.json` (`smoke:models` incluido en
  `check`) y documentación de fase.

## 3. Riesgos y mitigaciones

| Riesgo | Mitigación |
|---|---|
| Bloquear el arranque esperando a GitHub | Chequeo en segundo plano con timeout corto; el servidor arranca igual. |
| Sin internet o GitHub caído | Estado `offline`/`error` legible; nunca rompe el arranque ni la carga de modelos. |
| Exponer el sistema de archivos a miembros | `/api/models/browse` exige owner/admin y solo lista carpetas y `.gguf`; no lee contenido. |
| Directorios enormes | Límite de entradas y aviso de truncado. |
| Confundir modelo con `mmproj` | Dos botones separados («Buscar…» en cada campo) y título distinto en el modal. |
| Regresión de gestión de modelos | Mismos permisos owner/admin y smokes existentes + nuevo `smoke:models`. |

## 4. Registro de cambios

| Fecha | Cambio | Verificación |
|---|---|---|
| 2026-12-27 | Punto de rollback `rollback-f3.7-actualizacion-modelos` y creación de este documento | Tag anotado sobre `421aa23`; `git show rollback-f3.7-actualizacion-modelos` |
| 2026-12-27 | Implementación F3.7: runtime (`checkLlamaUpdate`, `buildFromBinaryPath`), estado/SSE y arranque, endpoints `check-update` y `browse`, UI de aviso y modal de búsqueda, `smoke:models` y docs | `npm.cmd run check` y `npm.cmd run build:web` en verde |

### Verificación de cierre (F3.7)

- `npm.cmd run check`: typecheck + `smoke`, `smoke:runtime`, `smoke:helper`,
  `smoke:models` (nuevo), `smoke:agent`, `smoke:security` (ampliado),
  `smoke:projects`, `smoke:claims`, `smoke:merge`, `smoke:roles`,
  `smoke:sprint` y `smoke:api`, todo en verde.
- `npm.cmd run build:web`: compilación de la UI correcta.
- Sin red real en las pruebas: el chequeo de versión usa `fetch` simulado y
  `llama-server` es un archivo falso; no se descargó ningún binario ni modelo.
