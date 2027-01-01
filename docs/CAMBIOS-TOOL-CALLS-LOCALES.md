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

## Rollback

No hay cambios de esquema ni de datos. Para revertir este hotfix:

```powershell
git revert <commit-de-este-cambio>
npm.cmd run check
npm.cmd run build:web
```
