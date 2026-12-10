# codeAI

Agente de código **local-first** con runtime propio de modelos (estilo Ollama) y
UI web. Plan completo en [`docs/PLAN.md`](docs/PLAN.md).

## Requisitos

- **Node ≥ 24** (usa `node:sqlite` y `fs.glob` nativos)
- Windows/macOS/Linux
- Para modelos locales: `llama-server` de llama.cpp y un GGUF (o descárgalo
  desde la UI)

## Arranque

```bash
npm install
npm run dev:server   # http://127.0.0.1:7317
npm run dev:web      # http://127.0.0.1:5173
```

Abre `http://127.0.0.1:5173`.

## Configuración

`%APPDATA%\codeAI\config.json` (o `CODEAI_HOME`):

```jsonc
{
  "defaultModel": "openai/gpt-4.1-mini",
  "workspace": "F:\\dev\\mi-proyecto",
  "autoApprove": false,
  "providers": [
    { "id": "openai", "kind": "openai", "baseURL": "https://api.openai.com/v1",
      "apiKeyEnv": "OPENAI_API_KEY", "models": ["gpt-4.1-mini", "gpt-4.1"] },
    { "id": "anthropic", "kind": "anthropic", "baseURL": "https://api.anthropic.com",
      "apiKeyEnv": "ANTHROPIC_API_KEY", "models": ["claude-sonnet-4-5"] },
    { "id": "ollama", "kind": "openai", "baseURL": "http://127.0.0.1:11434/v1",
      "apiKeyEnv": null, "models": ["qwen2.5-coder:7b"] }
  ],
  "local": {
    "llamaServerPath": "",
    "ngl": 99,
    "context": 8192
  }
}
```

## Modelos locales

1. Pon `llama-server` en `%APPDATA%\codeAI\bin\llama-server.exe` (o define
   `llamaServerPath` / `CODEAI_LLAMA_SERVER`).
2. En la UI, descarga un GGUF del catálogo y pulsa **Cargar**.
3. El modelo aparece como `local/<id>` y el agente lo usa como cualquier otro.

## Estructura

```
packages/core      motor: loop, tools, permisos, sesiones, proveedores
packages/runtime   catálogo, descarga HF, supervisor de llama-server
apps/server        API REST + SSE
apps/web           UI React
scripts/           init-config, smokes
```

## Scripts

```bash
npm run init         # crea %APPDATA%\codeAI\config.json
npm run typecheck    # TS en los 4 paquetes
npm run smoke        # tools: read/write/edit/glob/grep/bash + path jail
npm run smoke:agent  # loop del agente, plan/build y aprobaciones (LLM simulado)
npm run smoke:api    # API + SSE + persistencia de punta a punta
npm run check        # todo lo anterior
npm run build:web    # UI estática; el server la sirve en :7317
```

## Estado

| Hito | Estado |
|---|---|
| M0 · monorepo + capa de modelos | ✅ |
| M1 · runtime propio (catálogo, descarga, supervisor, probe) | ✅ código; falta probarlo con un GGUF real |
| M1b · import safetensors → GGUF | ⏳ pendiente (pack Python opcional) |
| M2 · motor + tools + plan/build | ✅ |
| M3 · UI web | ✅ |
| M4 · repo map + git + evals | ⏳ |
| M5 · empaquetado Tauri | ⏳ |

## Notas

- Los tests usan un LLM simulado; no requieren claves ni GPU.
- El workspace por defecto es el directorio desde el que arranca el server.
- El `run_bash` no está enjaulado: ejecuta en el workspace pero con los permisos
  del usuario. Requiere aprobación en modo build.
