import { mkdirSync } from "node:fs";
import path from "node:path";
import {
  ClaimService,
  homeDir,
  loadConfig,
  saveConfig,
  loadOrCreateSecret,
  SessionStore,
  TeamStore,
  UserProviderStore,
  buildRegistry,
  createTools,
  OpenAIProvider,
  type AppConfig,
  type Registry,
  type ToolDef,
} from "@fragua/core";
import { RuntimeManager, type RuntimeEvent } from "@fragua/runtime";
import type { Run } from "./runs.js";

export class AppState {
  config: AppConfig;
  registry: Registry;
  sessions: SessionStore;
  team: TeamStore;
  userProviders: UserProviderStore;
  claims: ClaimService;
  authSecret: string;
  runtime: RuntimeManager;
  tools: ToolDef[];
  runs = new Map<string, Run>();

  private modelListeners = new Set<(event: RuntimeEvent) => void>();

  constructor() {
    this.config = loadConfig();

    // Running the server from apps/server should not jail the agent there.
    if (/[\\/]apps[\\/]server$/.test(this.config.workspace)) {
      this.config.workspace = path.resolve(this.config.workspace, "..", "..");
    }
    mkdirSync(this.config.workspace, { recursive: true });

    this.registry = buildRegistry(this.config);
    this.sessions = new SessionStore(path.join(homeDir(), "sessions.db"));
    this.team = new TeamStore(path.join(homeDir(), "team.db"));
    const envNum = (name: string, fallback: number) => {
      const raw = process.env[`FRAGUA_${name}`] ?? process.env[`CODEAI_${name}`];
      const n = Number(raw);
      return Number.isFinite(n) && n > 0 ? n : fallback;
    };
    this.claims = new ClaimService(this.team, {
      ttlMs: envNum("CLAIM_TTL_MS", 30 * 60_000),
      waitMs: envNum("CLAIM_WAIT_MS", 60_000),
      baseDelayMs: envNum("CLAIM_BASE_MS", 200),
      maxDelayMs: envNum("CLAIM_MAX_MS", 5_000),
    });
    this.authSecret = loadOrCreateSecret(path.join(homeDir(), "auth.key"));
    this.userProviders = new UserProviderStore(
      path.join(homeDir(), "team.db"),
      this.authSecret,
    );

    // Migración: si ya hay cuentas (instalación existente), las conversaciones
    // anteriores a "sesiones por usuario" pasan al primer usuario (el owner).
    const oldest = this.team.listUsers()[0];
    if (oldest) this.sessions.adoptOrphans(oldest.id);

    this.tools = createTools();
    this.runtime = new RuntimeManager({
      home: homeDir(),
      binaryPath: this.config.local.llamaServerPath,
      port: this.config.local.port,
      ngl: this.config.local.ngl,
      context: this.config.local.context,
    });

    this.runtime.on((event) => {
      if (event.type === "status") this.registerLocal(event.status);
      for (const listener of this.modelListeners) listener(event);
    });
    this.registerLocal(this.runtime.status());

    if (!path.isAbsolute(this.config.workspace)) {
      this.config.workspace = path.resolve(this.config.workspace);
    }
  }

  private registerLocal(status: {
    state: string;
    baseURL?: string;
    modelId?: string;
  }): void {
    this.registry.removeProvider("local");
    if (status.state === "ready" && status.baseURL && status.modelId) {
      const model = this.runtime.get(status.modelId);
      this.registry.add(
        new OpenAIProvider("local", status.baseURL, "local"),
        [status.modelId],
        { local: true, vision: model?.vision === true },
      );
    }
  }

  onModels(listener: (event: RuntimeEvent) => void): () => void {
    this.modelListeners.add(listener);
    return () => this.modelListeners.delete(listener);
  }

  log(line: string): void {
    for (const listener of this.modelListeners) listener({ type: "log", line });
  }

  updateConfig(patch: Partial<AppConfig>): AppConfig {
    this.config = { ...this.config, ...patch };
    if (patch.local) this.config.local = { ...this.config.local, ...patch.local };
    if (patch.local?.llamaServerPath !== undefined) {
      this.runtime.setBinaryPath(patch.local.llamaServerPath || undefined);
    }
    saveConfig(this.config);
    return this.config;
  }

  close(): void {
    try {
      this.sessions.close();
    } catch {
      // ignore
    }
    try {
      this.team.close();
    } catch {
      // ignore
    }
    try {
      this.userProviders.close();
    } catch {
      // ignore
    }
  }
}
