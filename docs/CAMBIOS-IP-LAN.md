# Control de cambios — F3.10: endpoints de modelos locales con IP de LAN

Registro del cambio que publica `llama-server` (principal y ayudante) con la
IPv4 de LAN del servidor en vez de `127.0.0.1`, para que otros equipos de la
red puedan usar el modelo del servidor desde **Mi IA** o cualquier cliente
OpenAI-compatible.

## 1. Punto de rollback

| Campo | Valor |
|---|---|
| Fecha | 2026-12-28 |
| Fase | F3.10 — IP de LAN en endpoints locales |
| Tag | `rollback-f3.10-ip-lan` |
| Commit base | `28dd5e0` (`feat(projects): chat compartido por proyecto para miembros (F3.9)`) |
| Rama | `main` |

El tag es anotado y apunta al cierre estable de F3.9. Los archivos sin
seguimiento del baseline (`REPLICACION.md`, `iniciar-fragua.bat`,
`dashboard.PNG`) no forman parte del tag y no se modifican en esta fase.

### Volver al punto de rollback

```powershell
# 1. Detener Fragua (Ctrl+C o cerrar la ventana de iniciar-fragua.bat)
# 2. Restaurar el código al baseline
git checkout rollback-f3.10-ip-lan

# 3. Opcional: volver a main cuando se quiera continuar
# git checkout main

# 4. Reinstalar/verificar y arrancar
npm.cmd install
npm.cmd run build:web
npm.cmd run dev:server
```

Si se quiere revertir solo el commit de la fase conservando el historial:

```powershell
git revert <commit-de-cierre-F3.10>
```

No cambia el modelo de datos ni `config.json`; las sesiones guardadas siguen
igual. Tras reiniciar Fragua y recargar el modelo local, `llama-server` vuelve
a escuchar en `127.0.0.1`.

## 2. Alcance del cambio

- **Detección de red** (`packages/runtime/src/network.ts`):
  - Usa `os.networkInterfaces()` (no lanza `ipconfig`/`ifconfig`; funciona en
    Windows, macOS y Linux).
  - Prioriza IPv4 privadas RFC 1918 en interfaces físicas, ignora loopback,
    APIPA (`169.254.x.x`) y penaliza adaptadores virtuales (Docker, WSL,
    Hyper-V, VirtualBox, VPN…). Si no hay IPv4 privada, usa una pública como
    último recurso; si no hay ninguna, deja solo loopback.
  - `FRAGUA_LAN_IP` (alias `CODEAI_LAN_IP`) permite forzar una IPv4 concreta o
    desactivar la publicación LAN con `off`/`0`/`false`/`no`/`none`.
  - `endpointForPort(port, ip)` separa el endpoint publicado (`baseURL`, IP de
    LAN) del endpoint interno (`localURL`, `127.0.0.1`).
- **Supervisor** (`packages/runtime/src/supervisor.ts`):
  - Con IP de LAN: `llama-server --host 0.0.0.0`, `baseURL` =
    `http://<ip>:<puerto>/v1` y `localURL` = `http://127.0.0.1:<puerto>/v1`.
  - Sin IP de LAN (o con `FRAGUA_LAN_IP=off`, o `lanIp: null`): todo queda en
    loopback como antes.
  - La búsqueda de puerto libre comprueba en la misma interfaz de escucha.
  - El estado `RuntimeStatus` expone `localURL` además de `baseURL`.
- **Servidor y ayudante** (`apps/server/src/state.ts`,
  `packages/runtime/src/manager.ts`, `packages/core/src/tools/helper.ts`):
  - El registro de proveedores `local`/`helper` y `ask_helper` usan `localURL`
    (loopback) para las llamadas internas del servidor; no dependen de que la
    IP de LAN sea accesible desde el propio host.
  - El probe de tool calling también usa `localURL`.
- **UI** (`apps/web/src/types.ts`): añade `localURL?` a `RuntimeStatus`; las
  tarjetas de **Modelos locales** siguen mostrando `baseURL`, ahora con la IP
  de LAN publicada.
- **Pruebas y docs**:
  - `scripts/smoke-runtime.ts`: detección/prioridad de interfaces, override
    `FRAGUA_LAN_IP`, `off`, loopback por defecto y `endpointForPort`.
  - `scripts/smoke-helper.ts`: el supervisor falso publica una IP de LAN y
    `localURL` loopback; `info` muestra ambos y `ask_helper` solo funciona si
    el servidor usa `localURL`.
  - `README.md` (variables, sección de modelos locales y tabla de estado) y
    `docs/TEAM-LAN-F3.md` actualizados.

## 3. Riesgos y mitigaciones

| Riesgo | Mitigación |
|---|---|
| Exponer `llama-server` sin clave en la LAN | Se publica en la LAN privada para que otros equipos puedan usarlo; documentar firewall solo en perfil privado y usar `FRAGUA_LAN_IP=off` si no se quiere publicar. |
| Elegir una interfaz virtual (WSL/Docker/VPN) | Puntuación que penaliza adaptadores virtuales y prioriza IPv4 privadas físicas; se puede forzar con `FRAGUA_LAN_IP`. |
| La IP de LAN cambia (DHCP) | El endpoint se recalcula en cada carga del modelo; recargar/reiniciar republica. |
| El servidor no puede alcanzar su propia IP de LAN | Las llamadas internas usan `localURL` (loopback) aunque `baseURL` sea la IP de LAN. |
| `FRAGUA_LAN_IP` con un valor inválido o loopback | Se ignora y se usa la detección automática; `off` desactiva explícitamente. |

## 4. Registro de cambios

| Fecha | Cambio | Verificación |
|---|---|---|
| 2026-12-28 | Punto de rollback `rollback-f3.10-ip-lan` y creación de este documento | Tag anotado sobre `28dd5e0` |
| 2026-12-28 | Implementación F3.10: detección de IP de LAN, publicación de endpoints, `localURL` interno y pruebas | `npm.cmd run check` y `npm.cmd run build:web` en verde |

### Verificación de cierre (F3.10)

- `npm.cmd run check` en verde (incluye `smoke:runtime` y `smoke:helper`
  ampliados).
- `npm.cmd run build:web` en verde.
- Pruebas: se elige una IPv4 privada física frente a WSL/Docker/APIPA; se
  respeta `FRAGUA_LAN_IP` y `off`; `endpointForPort` publica `http://<ip>:<puerto>/v1`
  con host `0.0.0.0` y loopback interno; el servidor usa `localURL` para el
  ayudante.
