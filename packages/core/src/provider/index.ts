import type { ModelInfo, Provider } from "../types.js";
import { type AppConfig, providerKey } from "../config.js";
import { AnthropicProvider } from "./anthropic.js";
import { ClaudeMCPProvider } from "./claude-mcp.js";
import { OpenAIProvider } from "./openai.js";

export class Registry {
  private providers = new Map<string, Provider>();
  private models: ModelInfo[] = [];

  add(
    provider: Provider,
    models: string[],
    opts: { local?: boolean; vision?: boolean; label?: string } = {},
  ): void {
    this.providers.set(provider.id, provider);
    for (const model of models) {
      const ref = `${provider.id}/${model}`;
      if (this.models.some((m) => m.ref === ref)) continue;
      this.models.push({
        ref,
        provider: provider.id,
        model,
        label: opts.label ?? (opts.local ? `${model} (local)` : `${provider.id} · ${model}`),
        local: opts.local,
        ...(opts.vision ? { vision: true } : {}),
      });
    }
  }

  removeProvider(id: string): void {
    this.providers.delete(id);
    this.models = this.models.filter((m) => m.provider !== id);
  }

  list(): ModelInfo[] {
    return [...this.models];
  }

  has(ref: string): boolean {
    return this.models.some((m) => m.ref === ref);
  }

  resolve(ref: string): { provider: Provider; model: string; info: ModelInfo } {
    const slash = ref.indexOf("/");
    if (slash < 0) throw new Error(`Modelo inválido: "${ref}" (usa provider/modelo)`);
    const providerId = ref.slice(0, slash);
    const model = ref.slice(slash + 1);
    const provider = this.providers.get(providerId);
    if (!provider) throw new Error(`Proveedor desconocido: "${providerId}"`);
    const info = this.models.find((m) => m.ref === ref);
    if (!info) throw new Error(`Modelo no registrado: "${ref}"`);
    return { provider, model, info };
  }
}

export function buildRegistry(config: AppConfig): Registry {
  const registry = new Registry();
  for (const p of config.providers) {
    const key = providerKey(p);
    if (p.kind === "anthropic") {
      if (!key) continue;
      registry.add(new AnthropicProvider(p.id, p.baseURL, key), p.models);
    } else if (p.kind === "claude-mcp") {
      // Keyless or with API key, connects to Anthropic-compatible MCP endpoint
      registry.add(new ClaudeMCPProvider(p.id, p.baseURL, key), p.models);
    } else {
      // Keyless OpenAI-compatible endpoints are local runtimes (Ollama,
      // llama-server, mocks); hosted ones need a key.
      if (!key && p.apiKeyEnv && !isLocalUrl(p.baseURL)) continue;
      registry.add(new OpenAIProvider(p.id, p.baseURL, key), p.models);
    }
  }
  return registry;
}

function isLocalUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "0.0.0.0" || host === "::1";
  } catch {
    return false;
  }
}
