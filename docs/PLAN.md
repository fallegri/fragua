# fragua — Plan

Agente de código local-first, con runtime propio de modelos (estilo Ollama) y
UI web. Nace como "vertical de desarrollo" y crece por *packs* (datos/BI, RAG).

## Decisiones

| Tema | Decisión |
|---|---|
| Runtime | Node ≥ 24 (`node:sqlite`, `fs.glob` nativos) |
| Monorepo | npm workspaces: `apps/*`, `packages/*` |
| LLM | Capa propia: OpenAI-compatible (streaming+tools) y Anthropic nativo |
| Modelos locales | llama.cpp (`llama-server`) como sidecar gestionado |
| Safetensors | Importación → conversión a GGUF → cuantización (fp16 7B = 14 GB no cabe en 8 GB) |
| Persistencia | SQLite (`node:sqlite`) en `%APPDATA%\fragua` |
| Servidor | Hono + SSE |
| UI | React + Vite + CSS propio |
| Seguridad | *Path jail* al workspace, modo `plan` de solo lectura, aprobaciones |

## Arquitectura

```
apps/web ──HTTP/SSE──▶ apps/server ──▶ packages/core ──▶ providers (nube/local)
                           │                │
                           └────────────▶ packages/runtime (descarga, llama-server)
```

- **core**: loop del agente, tools (`read/write/edit/list/glob/grep/bash`),
  permisos, sesiones, adaptadores de proveedor.
- **runtime**: catálogo de modelos, descarga reanudable desde HuggingFace,
  supervisor de `llama-server`, *probe* de capacidades.
- **server**: API REST + SSE; une core y runtime.
- **web**: chat con streaming, timeline de tools, diffs, aprobaciones, selector
  de modelo y descarga de modelos.

## Modo equipo (LAN)

Escenario multi-usuario en red local con IA propia por usuario (local o
comercial) y opción de consumir la IA del servidor. Diseño completo en
[TEAM-LAN.md](./TEAM-LAN.md).

## Hitos

| # | Entrega | Aceptación |
|---|---|---|
| M0 | Monorepo + capa de modelos | Mismo código habla con OpenAI/Anthropic/Ollama |
| M1 | Runtime propio | Descargar Qwen2.5-Coder-7B, arrancar en la 1070, responder |
| M1b | Import safetensors | Convertir repo HF a GGUF Q4_K_M y servirlo |
| M2 | Motor + tools | `plan`/`build`, aprobaciones, edición con diff |
| M3 | UI web | Chat, tools, diffs, aprobaciones, modelos |
| M4 | Contexto de repo + git | Repo map, commits, evals |
| M5 | Empaquetado | Tauri |

## Hardware de referencia

GTX 1070 8 GB (Pascal, sin FlashAttention) + 32 GB RAM.

- `Qwen2.5-Coder-7B-Instruct Q4_K_M` (~4.7 GB): 8–16k contexto, 20–30 tok/s.
- 14B Q4: *offload* parcial, 6–12 tok/s.
- CUDA funciona; **Vulkan** suele ser más estable en Pascal.

## Estado

- **M0 ✅** monorepo, capa de proveedores, sesiones, SSE.
- **M1 ✅** catálogo, descarga HF reanudable, instalador de `llama-server`,
  supervisor, probe de tool calling. *Verificado con un GGUF real.*
- **M1b ⏳** import safetensors → GGUF (requiere pack Python).
- **M2 ✅** loop, tools, plan/build, aprobaciones, path jail.
- **M3 ✅** UI web servida por el API.
- **M4 ⏳** repo map, git, evals.
- **M5 ⏳** Tauri.

### Equipo (LAN)

- **F1 ✅** servidor LAN (`0.0.0.0`), auth (scrypt + cookie HMAC revocable),
  proyectos y miembros con roles. Ver [TEAM-LAN-F1.md](./TEAM-LAN-F1.md).
- **F2 ✅** trabajo paralelo por roles. F2.0 seguridad ✅, F2.1 proyecto/tarea
  (repo y worktree por tarea, membresía, UI de proyecto) ✅, F2.2
  claims/policy/auditoría (TTL, backoff, relevo, break-glass, jail realpath,
  `run_bash` solo owner/admin, panel Claims) ✅, F2.3 merge queue (MR, diff,
  aprobaciones *four eyes*, cola serializada con lock, checks, conflictos,
  panel Merges) ✅, F2.4 especialidades y orquestador (manifiesto
  `fragua.project.json`, perfiles de agente, `writeSet` por dominio,
  solapamiento RTS/CTS, expansiones con TTL, `approve:merge` y capacidades
  sensibles, orquestador multiagente, panel «Equipo IA») ✅ y F2.5 sprints y
  GitHub (rama de sprint, `.github/CODEOWNERS`, merge a `main` con tag y backup
  bundle, push por etapas reanudable, panel Sprints) ✅. Plan en
  [TEAM-LAN-F2.md](./TEAM-LAN-F2.md).
- **F3 ✅** «Mi IA» por usuario, visión y PDF; **F3.6 ✅** cargador dual
  (principal GPU + ayudante RAM/CPU, `helper/<id>` y tool `ask_helper`). Ver
  [TEAM-LAN-F3.md](./TEAM-LAN-F3.md) y
  [CAMBIOS-AYUDANTE-RAM.md](./CAMBIOS-AYUDANTE-RAM.md).
- **F4–F6 ⏳** catálogo de modelos, companion, fallback, presencia.

## Riesgos

1. Fiabilidad del `edit` (string-replace con contexto único).
2. Tool calling de modelos 7B → mitigado con `--jinja` y esquemas simples.
3. Conversión safetensors requiere Python+torch (~2 GB) → *pack* opcional.
4. Gestión de procesos en Windows (puertos, crash-restart, logs).
5. Licencias de los modelos descargados.
