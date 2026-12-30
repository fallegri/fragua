import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";

export interface ProviderConfig {
  id: string;
  kind: "openai" | "anthropic" | "claude-mcp";
  baseURL: string;
  apiKeyEnv?: string | null;
  apiKey?: string;
  models: string[];
}

/** Configuración persistente del ayudante en RAM/CPU (`local.helper`). */
export interface HelperConfig {
  /** Id del GGUF instalado que se carga en RAM/CPU. */
  modelId?: string;
  /** Contexto del ayudante; por defecto 4096. */
  context: number;
  /** Hilos de CPU (`--threads`); por defecto la mitad de los lógicos. */
  threads: number;
  /** Puerto base; el supervisor busca uno libre desde aquí (8124). */
  port: number;
  /** Cargar el ayudante al iniciar el servidor (desactivado por defecto). */
  autostart: boolean;
}

export interface LocalConfig {
  llamaServerPath?: string;
  port?: number;
  ngl?: number;
  context?: number;
  /** Ranuras `--parallel` de llama-server (F5). Default 1. */
  parallel?: number;
  helper?: HelperConfig;
}

/** Comando de verificación determinística del Circuit Breaker (F5). */
export interface VerifyCommandConfig {
  name: string;
  cmd: string;
  kind?: "lint" | "type" | "test";
}

export interface VerifyConfig {
  enabled: boolean;
  commands: VerifyCommandConfig[];
  /** Usa `checks` de `fragua.project.json` si no hay comandos explícitos. */
  useManifestChecks: boolean;
  timeoutMs: number;
}

export interface EscalationConfig {
  /** Ref de modelo frontier para el Circuit Breaker (ej. `openrouter/...`). */
  model?: string;
}

/** Límites del semáforo de concurrencia del servidor (F5). */
export interface ConcurrencyConfig {
  /** Peticiones simultáneas a proveedores externos (no locales). */
  external: number;
  /** Ranuras simultáneas del ayudante en RAM. */
  helper: number;
}

export function normalizeParallel(value: unknown, fallback = 1): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 32
    ? value
    : fallback;
}

export function normalizeVerifyConfig(raw?: Partial<VerifyConfig> | null): VerifyConfig {
  const commands: VerifyCommandConfig[] = [];
  if (Array.isArray(raw?.commands)) {
    for (const item of raw.commands) {
      if (!item || typeof item !== "object") continue;
      const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : "";
      const cmd = typeof item.cmd === "string" && item.cmd.trim() ? item.cmd.trim() : "";
      if (!name || !cmd) continue;
      const kind = item.kind === "lint" || item.kind === "type" || item.kind === "test"
        ? item.kind
        : undefined;
      commands.push({ name, cmd, ...(kind ? { kind } : {}) });
    }
  }
  const timeoutMs =
    typeof raw?.timeoutMs === "number" &&
    Number.isFinite(raw.timeoutMs) &&
    raw.timeoutMs >= 1000 &&
    raw.timeoutMs <= 3_600_000
      ? Math.floor(raw.timeoutMs)
      : 120_000;
  return {
    enabled: raw?.enabled !== false,
    commands,
    useManifestChecks: raw?.useManifestChecks !== false,
    timeoutMs,
  };
}

export function normalizeEscalationConfig(
  raw?: Partial<EscalationConfig> | null,
): EscalationConfig {
  const model = typeof raw?.model === "string" && raw.model.trim() ? raw.model.trim() : undefined;
  return model ? { model } : {};
}

export function normalizeConcurrencyConfig(
  raw?: Partial<ConcurrencyConfig> | null,
): ConcurrencyConfig {
  const intIn = (value: unknown, min: number, max: number, fallback: number) =>
    typeof value === "number" && Number.isInteger(value) && value >= min && value <= max
      ? value
      : fallback;
  return {
    external: intIn(raw?.external, 1, 64, 4),
    helper: intIn(raw?.helper, 1, 16, 1),
  };
}

export function defaultHelperConfig(): HelperConfig {
  const logical = Math.max(1, availableParallelism());
  return {
    context: 4096,
    threads: Math.max(1, Math.floor(logical / 2)),
    port: 8124,
    autostart: false,
  };
}

/** Normaliza un `local.helper` persistido o recibido de la API. */
export function normalizeHelperConfig(raw?: Partial<HelperConfig> | null): HelperConfig {
  const defaults = defaultHelperConfig();
  const modelId =
    typeof raw?.modelId === "string" && raw.modelId.trim()
      ? raw.modelId.trim()
      : undefined;
  const intIn = (value: unknown, min: number, max: number, fallback: number) =>
    typeof value === "number" && Number.isInteger(value) && value >= min && value <= max
      ? value
      : fallback;
  return {
    ...(modelId ? { modelId } : {}),
    context: intIn(raw?.context, 512, 131_072, defaults.context),
    threads: intIn(raw?.threads, 1, 256, defaults.threads),
    port: intIn(raw?.port, 1024, 65_535, defaults.port),
    autostart: raw?.autostart === true,
  };
}

export interface AppConfig {
  defaultModel: string;
  workspace: string;
  autoApprove: boolean;
  systemExtra?: string;
  /** Interfaz de escucha del servidor. `0.0.0.0` para LAN. */
  host?: string;
  providers: ProviderConfig[];
  local: LocalConfig;
  /** F5: verificación determinística del Circuit Breaker. */
  verify: VerifyConfig;
  /** F5: modelo frontier al que escalar si fallan los 2 intentos locales. */
  escalation: EscalationConfig;
  /** F5: semáforo de concurrencia del servidor. */
  concurrency: ConcurrencyConfig;
}

/** Lee `FRAGUA_<name>`, con compatibilidad para el antiguo `CODEAI_<name>`. */
function env(name: string): string | undefined {
  return process.env[`FRAGUA_${name}`] ?? process.env[`CODEAI_${name}`];
}

/**
 * Directorio de datos. `FRAGUA_HOME` (o el antiguo `CODEAI_HOME`) lo sobrescribe.
 *
 * La primera vez tras el renombrado mueve `codeAI` → `fragua`, para conservar
 * config, sesiones, usuarios y la clave de firma sin que el usuario haga nada.
 */
export function homeDir(): string {
  const explicit = env("HOME");
  if (explicit) return explicit;
  const base = process.env.APPDATA || process.env.HOME || process.cwd();
  const target = join(base, "fragua");
  const legacy = join(base, "codeAI");
  if (!existsSync(target) && existsSync(legacy)) {
    try {
      renameSync(legacy, target);
    } catch {
      // Si falla (otro proceso lo tiene abierto) seguimos con el directorio
      // nuevo y dejamos el antiguo intacto: nunca se pierde nada.
    }
  }
  return target;
}

export function configPath(): string {
  return join(homeDir(), "config.json");
}

export function defaultConfig(): AppConfig {
  return {
    defaultModel: "openai/gpt-4.1-mini",
    workspace: env("WORKSPACE") || process.cwd(),
    autoApprove: false,
    host: env("HOST") || "0.0.0.0",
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
    local: {
      port: 8123,
      ngl: 99,
      context: 8192,
      parallel: 1,
      helper: defaultHelperConfig(),
    },
    verify: normalizeVerifyConfig(),
    escalation: normalizeEscalationConfig(),
    concurrency: normalizeConcurrencyConfig(),
  };
}

export function loadConfig(): AppConfig {
  const base = defaultConfig();
  const file = configPath();
  if (!existsSync(file)) return base;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<AppConfig>;
    const rawLocal = (raw.local ?? {}) as Partial<LocalConfig>;
    return {
      ...base,
      ...raw,
      providers: raw.providers?.length ? raw.providers : base.providers,
      local: {
        ...base.local,
        ...rawLocal,
        parallel: normalizeParallel(rawLocal.parallel ?? base.local.parallel),
        helper: normalizeHelperConfig(rawLocal.helper ?? base.local.helper),
      },
      verify: normalizeVerifyConfig(raw.verify ?? base.verify),
      escalation: normalizeEscalationConfig(raw.escalation ?? base.escalation),
      concurrency: normalizeConcurrencyConfig(raw.concurrency ?? base.concurrency),
      workspace: env("WORKSPACE") || raw.workspace || base.workspace,
      defaultModel: env("MODEL") || raw.defaultModel || base.defaultModel,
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
