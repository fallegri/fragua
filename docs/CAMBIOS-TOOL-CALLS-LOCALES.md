# Cambio: tool calls escritas como texto en modelos locales

Fecha: 2027-01-01
Rama: `main` (hotfix posterior a F5, sin migración de datos)

## Problema

Al usar modelos locales pequeños (probado con `qwen2.5-coder-7b-q4` servido por
`llama-server` con `--jinja`), el modelo no devolvía `tool_calls` nativos en la
respuesta OpenAI. En su lugar escribía la llamada dentro del texto, por ejemplo:

- bloque ```` ```json {"name": "write_file", "arguments": {...}} ``` ````;
- JSON suelto multilínea `{ "name": "write_file", "arguments": {...} }`;
- etiquetas `<tool_call>{...}</tool_call>`, `<{"name": ...}>` o
  `<function name="write_file" arguments='{...}'/>`.

Fragua mostraba ese JSON como respuesta (pantalla de chat) y nunca ejecutaba la
herramienta, así que no escribía archivos. Además, la sesión de prueba estaba en
modo **PLAN** (solo lectura), donde las herramientas que modifican archivos se
deniegan por diseño; para escribir hay que usar modo **BUILD**.

## Cambio

- Nuevo `packages/core/src/provider/tool-call-text.ts`:
  - `TextToolCallFilter` detecta llamadas en texto durante el streaming sin
    mostrar el JSON de la llamada en el chat.
  - Reconoce bloque ```` ```json ````/sin lenguaje, JSON suelto, `<tool_call>`,
    `<{...}>` y `<function .../>`; soporta argumentos como objeto o como string
    JSON y listas de llamadas.
  - Solo acepta nombres de herramientas conocidas (`allowed`); un JSON con un
    nombre desconocido o un bloque de código normal (p. ej. ```` ```python ````)
    se conserva como texto. `extractTextToolCalls()` disponible para pruebas.
- `packages/core/src/provider/openai.ts`:
  - `OpenAIProvider` activa el filtro cuando el endpoint es loopback
    (`localhost`/`127.0.0.1`/`::1`) o con `parseTextToolCalls: true`; los
    proveedores remotos siguen confiando solo en `tool_calls` nativos.
  - Si el proveedor sí devuelve `tool_calls` nativos, tienen prioridad y no se
    usa el fallback.
  - Las llamadas extraídas se emiten como `tool_call` y pasan por el mismo
    agente, permisos, modo (`plan` deniega, `build` pide aprobación o escribe
    según `autoApprove`), claims y auditoría que las nativas.
- `packages/core/src/index.ts`: exporta el nuevo módulo.
- `scripts/smoke-agent.ts`: pruebas del filtro (formatos, streaming por
  caracteres, herramienta desconocida, bloque de código normal) y prueba
  `OpenAIProvider` local con mock que responde la llamada como texto.

## Verificación

- `npm.cmd run check` en verde (incluye las nuevas comprobaciones de
  `smoke:agent`).
- `npm.cmd run build:web` en verde.
- Prueba E2E real con `qwen2.5-coder-7b-q4` en `llama-server`:
  - modo `build`: la llamada en texto se convierte en `write_file`, pide
    aprobación, escribe `saludo.txt` (`hola`) y el modelo responde el resumen;
  - modo `plan`: la misma llamada se deniega con «modo plan es de solo
    lectura» y no escribe el archivo.

## Seguimiento: el modelo seguía pegando el código en el chat

Tras el primer arreglo, al pedir una página web en una sesión con historial
largo (turnos anteriores donde el asistente respondió con bloques ```` ```html ````
sin usar herramientas), `qwen2.5-coder-7b-q4` seguía imitando ese patrón y
respondía con el HTML en el chat, sin emitir ninguna llamada a herramienta.
El filtro de texto no tenía nada que detectar.

Cambios añadidos:

- `packages/core/src/types.ts`: `StreamRequest.mode` para que el proveedor sepa
  si la sesión está en `plan` o `build`.
- `packages/core/src/agent.ts`: pasa `mode` en cada petición al proveedor.
- `packages/core/src/provider/openai.ts`:
  - Nueva opción `toolUseHint` (activada solo para el proveedor `local` en
    `apps/server/src/state.ts`).
  - En modo `build`, si el último mensaje de la petición es del usuario, se le
    añade al final un recordatorio fuerte (`BUILD_TOOL_HINT`) para que invoque
    `write_file`/`edit_file` en vez de pegar el código. No se persiste en la
    sesión ni se repite tras los resultados de herramientas (donde toca resumir).
  - `toOpenAIMessages()` recibe `buildToolHint` para aplicar lo anterior.
- `packages/core/src/prompt.ts`: reglas explícitas de modo BUILD (usar
  `write_file`/`edit_file`, no pegar el código como sustituto, no pedir permiso
  en texto).
- `packages/core/src/provider/tool-call-text.ts`: si el modelo cierra el objeto
  con una llave extra (`}}}`) antes del fence, se ignora para no dejar restos
  ```` ```json ```` en el chat.
- `scripts/smoke-agent.ts`: prueba del bloque con llave extra y comprobaciones
  de que el recordatorio se añade en modo build solo en el turno del usuario y
  no tras los resultados de herramientas.

Verificación adicional:

- `npm.cmd run check` y `npm.cmd run build:web` en verde.
- Reproducción del historial real de la sesión del usuario contra
  `qwen2.5-coder-7b-q4`: con el recordatorio, el modelo emite `write_file`,
  se escribe `index.html` y luego responde el resumen.
- E2E por la API de Fragua en una sesión temporal en modo build: la petición
  «realiza un archivo html, con el onepage para promocionar una darkkitchen
  llamada Fragua» genera `assistant(calls=write_file)` → `approval(write_file)` →
  `tool_end` (escrito) → respuesta final en ~20 s.

## Rollback

No hay cambios de esquema ni de datos. Para revertir este hotfix:

```powershell
git revert <commit-de-este-cambio>
npm.cmd run check
npm.cmd run build:web
```
