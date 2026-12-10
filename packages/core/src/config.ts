import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface ProviderConfig {
  id: string;
  kind: "openai" | "anthropic";
  baseURL: string;
  apiKeyEnv?: string | null;
  apiKey?: string;
  models: string[];
}

export interface LocalConfig {
  llamaServerPath?: string;
  port?: number;
  ngl?: number;
  context?: number;
}

export interface AppConfig {
  defaultModel: string;
  workspace: string;
  autoApprove: boolean;
  systemExtra?: string;
  providers: ProviderConfig[];
  local: LocalConfig;
}

export function homeDir(): string {
  if (process.env.CODEAI_HOME) return process.env.CODEAI_HOME;
  const base = process.env.APPDATA || process.env.HOME || process.cwd();
  return join(base, "codeAI");
}

export function configPath(): string {
  return join(homeDir(), "config.json");
}

export function defaultConfig(): AppConfig {
  return {
    defaultModel: "openai/gpt-4.1-mini",
    workspace: process.env.CODEAI_WORKSPACE || process.cwd(),
    autoApprove: false,
    providers: [
      {
        id: "openai",
        kind: "openai",
        baseURL: "https://api.openai.com/v1",
        apiKeyEnv: "OPENAI_API_KEY",
        models: ["gpt-4.1-mini", "gpt-4.1"],
      },
      {
        id: "anthropic",
        kind: "anthropic",
        baseURL: "https://api.anthropic.com",
        apiKeyEnv: "ANTHROPIC_API_KEY",
        models: ["claude-sonnet-4-5"],
      },
      {
        id: "openrouter",
        kind: "openai",
        baseURL: "https://openrouter.ai/api/v1",
        apiKeyEnv: "OPENROUTER_API_KEY",
        models: [],
      },
      {
        id: "ollama",
        kind: "openai",
        baseURL: "http://127.0.0.1:11434/v1",
        apiKeyEnv: null,
        models: ["qwen2.5-coder:7b"],
      },
    ],
    local: { port: 8123, ngl: 99, context: 8192 },
  };
}

export function loadConfig(): AppConfig {
  const base = defaultConfig();
  const file = configPath();
  if (!existsSync(file)) return base;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<AppConfig>;
    return {
      ...base,
      ...raw,
      providers: raw.providers?.length ? raw.providers : base.providers,
      local: { ...base.local, ...(raw.local ?? {}) },
      workspace: process.env.CODEAI_WORKSPACE || raw.workspace || base.workspace,
      defaultModel: process.env.CODEAI_MODEL || raw.defaultModel || base.defaultModel,
    };
  } catch (err) {
    console.error(`[config] no se pudo leer ${file}:`, (err as Error).message);
    return base;
  }
}

export function saveConfig(config: AppConfig): void {
  mkdirSync(homeDir(), { recursive: true });
  writeFileSync(configPath(), JSON.stringify(config, null, 2), "utf8");
}

export function providerKey(p: ProviderConfig): string | undefined {
  if (p.apiKey) return p.apiKey;
  if (p.apiKeyEnv) return process.env[p.apiKeyEnv] || undefined;
  return undefined;
}
