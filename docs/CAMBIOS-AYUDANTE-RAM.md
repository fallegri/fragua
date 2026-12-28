# Control de cambios — F3.6: cargador dual y ayudante en RAM

Registro de cambios y punto de rollback para el módulo de carga dual de Fragua
(modelo principal en GPU + ayudante en RAM/CPU).

## 1. Punto de rollback

| Campo | Valor |
|---|---|
| Fecha | 2026-12-26 |
| Fase | F3.6 — Cargador dual + ayudante en RAM |
| Tag | `rollback-f3.6-ayudante-ram` |
| Commit base | `19587f3` (`chore: scripts de sondeo de modelos GGUF en Hugging Face`) |
| Rama | `main` (baseline con `origin/main` en `f57d27e`) |

El tag es anotado y apunta al último commit estable antes de tocar el runtime,
la API y la UI para el ayudante. Los archivos sin seguimiento del baseline
(`REPLICACION.md`, `iniciar-fragua.bat`) no forman parte del tag y no se
modifican en esta fase.

### Volver al punto de rollback

```powershell
# 1. Detener Fragua (Ctrl+C o cerrar la ventana de iniciar-fragua.bat)
# 2. Restaurar el código al baseline
git checkout rollback-f3.6-ayudante-ram

# 3. Opcional: volver a main cuando se quiera continuar
# git checkout main

# 4. Reinstalar/verificar y arrancar
npm.cmd install
npm.cmd run build:web
npm.cmd run dev:server
```

Si se quiere revertir solo el commit de la fase conservando el historial:

```powershell
git revert <commit-de-cierre-F3.6>
```

Los datos persistidos en `%APPDATA%\fragua\config.json` pueden contener
`local.helper` tras esta fase. El código del baseline ignora esa clave; para
limpiarla, detén Fragua y elimina `local.helper` del `config.json`.

## 2. Alcance del cambio

- **Runtime** (`packages/runtime`): segundo supervisor `llama-server` para el
  ayudante con `-ngl 0 --threads`, sin `mmproj`, estado/carga/descarga/logs
  independientes y apagado conjunto.
- **Configuración** (`packages/core`): bloque `local.helper` (`modelId`,
  `context`, `threads`, `port`, `autostart`) con defaults seguros.
- **API** (`apps/server`): endpoints `/api/models/helper/{config,load,unload}`,
  estado del ayudante en `/api/info` y `/api/models`, eventos SSE
  `helper_status`/`helper_log`, y gestión de modelos reservada a owner/admin.
- **Modelos** (`packages/core`, `apps/server`): el ayudante se publica como
  `helper/<id>` (proveedor global «Ayudante (RAM)», sin visión).
- **Enrutado** (`packages/core`, `apps/server`): herramienta `ask_helper`
  ofrecida al modelo principal solo cuando el ayudante está listo; no es un
  router oculto ni un fallback automático.
- **UI** (`apps/web`): dos tarjetas (GPU y RAM) en Modelos locales, acciones
  «Cargar GPU» / «Cargar RAM», chips de estado y selector agrupado.
- **Pruebas y docs**: `smoke-runtime`, `smoke-helper` y documentación de fase.

## 3. Riesgos y mitigaciones

| Riesgo | Mitigación |
|---|---|
| Dos `llama-server` compiten por RAM/CPU | Defaults conservadores (contexto 4096, mitad de hilos), carga manual y errores legibles. |
| El ayudante queda huérfano al cerrar el servidor | `shutdown` descarga ambos runtimes antes de salir. |
| Regresión del modelo principal | `local/<id>` y el flujo GPU se mantienen; smokes existentes + nuevos. |
| Permisos insuficientes para miembros | Gestión solo owner/admin; los miembros ven el estado en modo lectura. |
| Recursión del ayudante | `ask_helper` no se ofrece si la sesión usa `helper/...`. |

## 4. Registro de cambios

| Fecha | Cambio | Verificación |
|---|---|---|
| 2026-12-26 | Punto de rollback `rollback-f3.6-ayudante-ram` y creación de este documento | Tag anotado sobre `19587f3`; `git show rollback-f3.6-ayudante-ram` |
| 2026-12-26 | Implementación F3.6 (cargador dual, API, tool, UI y smokes) | `npm.cmd run check` en verde (incluye `smoke:runtime` y `smoke:helper`), `npm.cmd run build:web` OK |

### Verificación de cierre (F3.6)

- `npm.cmd run typecheck`: 4 paquetes sin errores.
- `npm.cmd run check`: todos los smokes en verde, incluidos
  `smoke:runtime` (args `-ngl 0 --threads`, defaults/normalización de
  `local.helper`, runtime dual con supervisor falso) y `smoke:helper`
  (defaults, permisos owner/admin/member, validación y persistencia de config,
  SSE `helper_status`/`helper_log`, publicación `helper/<id>`, tool
  `ask_helper` y su ocultación, descarga y limpieza de `modelId` al borrar).
- `npm.cmd run build:web`: build de la UI correcto.
- El ayudante se prueba con un supervisor falso inyectado
  (`AppState({ createHelperSupervisor })`), sin requerir `llama-server.exe` ni
  GPU real; la integración real con llama.cpp comparte el camino ya verificado
  del supervisor principal más `-ngl 0 --threads`.
