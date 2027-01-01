import { mkdirSync } from "node:fs";
import path from "node:path";
import {
  ClaimService,
  FairQueue,
  MergeService,
  SprintService,
  homeDir,
  loadConfig,
  normalizeConcurrencyConfig,
  normalizeEscalationConfig,
  normalizeHelperConfig,
  normalizeParallel,
  normalizeVerifyConfig,
  saveConfig,
  loadOrCreateSecret,
  SessionStore,
  TeamStore,
  UserProviderStore,
  buildRegistry,
  createAskHelperTool,
  createTools,
  OpenAIProvider,
  type AppConfig,
  type ConcurrencyConfig,
  type EscalationConfig,
  type HelperConfig,
  type LocalConfig,
  type QueueSnapshot,
  type Registry,
  type ToolDef,
  type VerifyConfig,
} from "@fragua/core";
import {
  RuntimeManager,
  buildFromBinaryPath,
  checkLlamaUpdate,
  installLlamaServer,
  type Backend,
  type InstallLlamaOptions,
  type LlamaInstallProgress,
  type LlamaInstallState,
  type LlamaSupervisor,
  type LlamaUpdateInfo,
  type RuntimeEvent,
  type SupervisorOptions,
} from "@fragua/runtime";
import type { Run } from "./runs.js";

export type InstallLlamaFn = (
  home: string,
  backend: Backend,
  onLog: (line: string) => void,
  options: InstallLlamaOptions,
) => Promise<string>;

/** Eventos de modelos/runtime hacia `/api/models/events` (incluye cola F5). */
export type ModelEvent = RuntimeEvent | { type: "queue"; queue: QueueSnapshot };

export interface AppStateOptions {
  /** Para pruebas: construye el supervisor principal con las opciones dadas. */
  createSupervisor?: (opts: SupervisorOptions) => LlamaSupervisor;
  /** Para pruebas: construye el supervisor del ayudante con las opciones dadas. */
  createHelperSupervisor?: (opts: SupervisorOptions) => LlamaSupervisor;
  /** Para pruebas: inyecta el chequeo de actualizaciones de llama.cpp. */
  checkLlamaUpdate?: (binaryPath: string | null) => Promise<LlamaUpdateInfo>;
  /** Para pruebas: inyecta la instalación de llama.cpp (sin red). */
  installLlama?: InstallLlamaFn;
}

export class AppState {
  config: AppConfig;
  registry: Registry;
  sessions: SessionStore;
  team: TeamStore;
  userProviders: UserProviderStore;
  claims: ClaimService;
  merges: MergeService;
  sprints: SprintService;
  authSecret: string;
  runtime: RuntimeManager;
  /** Semáforo/cola justa por carril (`local`, `helper`, `external`) — F5. */
  modelQueue: FairQueue;
  tools: ToolDef[];
  runs = new Map<string, Run>();
  llamaUpdate: LlamaUpdateInfo;
  llamaInstall: LlamaInstallState = { phase: "idle" };

  private modelListeners = new Set<(event: ModelEvent) => void>();
  private updateChecker: (binaryPath: string | null) => Promise<LlamaUpdateInfo>;
  private updateInFlight: Promise<LlamaUpdateInfo> | null = null;
  private installer: InstallLlamaFn;
  private installInFlight: Promise<void> | null = null;

  constructor(opts: AppStateOptions = {}) {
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
    // `FRAGUA_MERGE_CHECKS` (JSON array de comandos u objetos {name,cmd}) fuerza
    // los checks; sin variable se leen de `fragua.project.json` o package.json.
    let checksOverride: { name: string; cmd: string }[] | null = null;
    const rawChecks = process.env.FRAGUA_MERGE_CHECKS ?? process.env.CODEAI_MERGE_CHECKS;
    if (rawChecks !== undefined && rawChecks.trim()) {
      try {
        const parsed = JSON.parse(rawChecks) as unknown;
        if (!Array.isArray(parsed)) throw new Error("debe ser una lista");
        checksOverride = parsed.map((item, index) => {
          if (typeof item === "string") {
            if (!item.trim()) throw new Error(`checks[${index}] vacío`);
            return { name: `check-${index + 1}`, cmd: item.trim() };
          }
          const obj = item as { name?: unknown; cmd?: unknown };
          if (!obj || typeof obj.cmd !== "string" || !obj.cmd.trim()) {
            throw new Error(`checks[${index}].cmd inválido`);
          }
          return {
            name: typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : `check-${index + 1}`,
            cmd: obj.cmd.trim(),
          };
        });
      } catch (err) {
        console.error(`[merge] FRAGUA_MERGE_CHECKS inválido: ${(err as Error).message}`);
        checksOverride = [];
      }
    }
    this.merges = new MergeService(this.team, this.sessions, {
      ...(checksOverride !== null ? { checksOverride } : {}),
      checkTimeoutMs: envNum("MERGE_CHECK_TIMEOUT_MS", 120_000),
    });
    this.sprints = new SprintService(this.team, this.sessions);
    this.authSecret = loadOrCreateSecret(path.join(homeDir(), "auth.key"));
    this.userProviders = new UserProviderStore(
      path.join(homeDir(), "team.db"),
      this.authSecret,
    );

    // Migración: si ya hay cuentas (instalación existente), las conversaciones
    // anteriores a "sesiones por usuario" pasan al primer usuario (el owner).
    const oldest = this.team.listUsers()[0];
    if (oldest) this.sessions.adoptOrphans(oldest.id);

    this.modelQueue = new FairQueue();
    this.modelQueue.ensureLane("local", normalizeParallel(this.config.local.parallel));
    this.modelQueue.ensureLane("helper", this.config.concurrency.helper);
    this.modelQueue.ensureLane("external", this.config.concurrency.external);
    this.modelQueue.setChangeListener((queue) => this.emitModel({ type: "queue", queue }));

    this.runtime = new RuntimeManager({
      home: homeDir(),
      binaryPath: this.config.local.llamaServerPath,
      port: this.config.local.port,
      ngl: this.config.local.ngl,
      context: this.config.local.context,
      parallel: normalizeParallel(this.config.local.parallel),
      helper: this.helperConfig(),
      ...(opts.createSupervisor ? { createSupervisor: opts.createSupervisor } : {}),
      ...(opts.createHelperSupervisor
        ? { createHelperSupervisor: opts.createHelperSupervisor }
        : {}),
    });
    this.tools = [
      ...createTools(),
      createAskHelperTool(() => this.runtime.helperStatus(), {
        acquireSlot: async (signal) => {
          const lease = await this.modelQueue.acquire({
            lane: "helper",
            signal,
            meta: { tool: "ask_helper" },
          });
          return () => lease.release();
        },
      }),
    ];
    this.updateChecker =
      opts.checkLlamaUpdate ?? ((binaryPath) => checkLlamaUpdate({ binaryPath }));
    this.installer = opts.installLlama ?? installLlamaServer;
    this.llamaUpdate = {
      status: "idle",
      installed: buildFromBinaryPath(this.runtime.resolveBinary()),
      latest: null,
      updateAvailable: false,
      checkedAt: null,
    };

    this.runtime.on((event) => {
      if (event.type === "status") this.registerLocal(event.status);
      if (event.type === "helper_status") this.registerHelper(event.status);
      this.emitModel(event);
    });
    this.registerLocal(this.runtime.status());
    this.registerHelper(this.runtime.helperStatus());

    const helper = this.helperConfig();
    if (helper.autostart && helper.modelId) {
      void this.runtime
        .loadHelper(helper.modelId, {
          context: helper.context,
          threads: helper.threads,
          port: helper.port,
        })
        .catch((err) => this.logHelper(`ayudante: ${(err as Error).message}`));
    }

    if (!path.isAbsolute(this.config.workspace)) {
      this.config.workspace = path.resolve(this.config.workspace);
    }
  }

  private registerLocal(status: {
    state: string;
    baseURL?: string;
    localURL?: string;
    modelId?: string;
  }): void {
    this.registry.removeProvider("local");
    const url = status.localURL ?? status.baseURL;
    if (status.state === "ready" && url && status.modelId) {
      const model = this.runtime.get(status.modelId);
      this.registry.add(
        new OpenAIProvider("local", url, "local", { toolUseHint: true }),
        [status.modelId],
        { local: true, vision: model?.vision === true },
      );
    }
  }

  private registerHelper(status: {
    state: string;
    baseURL?: string;
    localURL?: string;
    modelId?: string;
  }): void {
    this.registry.removeProvider("helper");
    const url = status.localURL ?? status.baseURL;
    if (status.state === "ready" && url && status.modelId) {
      this.registry.add(
        new OpenAIProvider("helper", url, "helper"),
        [status.modelId],
        { vision: false, label: `${status.modelId} (RAM)` },
      );
    }
  }

  /** Configuración normalizada del ayudante (defaults incluidos). */
  helperConfig(): HelperConfig {
    return normalizeHelperConfig(this.config.local.helper);
  }

  onModels(listener: (event: ModelEvent) => void): () => void {
    this.modelListeners.add(listener);
    return () => this.modelListeners.delete(listener);
  }

  private emitModel(event: ModelEvent): void {
    for (const listener of this.modelListeners) listener(event);
  }

  /**
   * Comprueba si hay un release más nuevo de llama.cpp. Deduplica llamadas
   * simultáneas y nunca lanza: los fallos quedan en `llamaUpdate`.
   */
  async checkLlamaUpdate(): Promise<LlamaUpdateInfo> {
    if (this.updateInFlight) return this.updateInFlight;
    const binary = this.runtime.resolveBinary() ?? null;
    const installed = buildFromBinaryPath(binary);
    this.llamaUpdate = {
      status: "checking",
      installed,
      latest: this.llamaUpdate.latest,
      updateAvailable: false,
      checkedAt: this.llamaUpdate.checkedAt,
    };
    this.emitModel({ type: "llama_update", update: this.llamaUpdate });

    const run = (async (): Promise<LlamaUpdateInfo> => {
      let next: LlamaUpdateInfo;
      try {
        next = await this.updateChecker(binary);
      } catch (err) {
        next = {
          status: "error",
          installed,
          latest: null,
          updateAvailable: false,
          checkedAt: new Date().toISOString(),
          error: (err as Error).message,
        };
      }
      this.llamaUpdate = next;
      this.emitModel({ type: "llama_update", update: next });
      this.log(describeLlamaUpdate(next));
      return next;
    })();
    this.updateInFlight = run;
    try {
      return await run;
    } finally {
      if (this.updateInFlight === run) this.updateInFlight = null;
    }
  }

  /** Hay una instalación/actualización de llama.cpp en curso. */
  get installing(): boolean {
    return this.installInFlight !== null;
  }

  /**
   * Lanza la instalación/actualización de llama.cpp en segundo plano.
   * Devuelve `false` si ya había una en curso. Antes de extraer detiene los
   * modelos locales (en Windows bloquean los archivos) y al terminar intenta
   * recargar los que estaban activos.
   */
  startInstall(backend: Backend = "auto"): boolean {
    if (this.installInFlight) return false;
    const startedAt = new Date().toISOString();
    const emit = (next: LlamaInstallState): void => {
      this.llamaInstall = next;
      this.emitModel({ type: "llama_install", install: next });
    };

    const mainStatus = this.runtime.status();
    const mainModel =
      (mainStatus.state === "ready" || mainStatus.state === "loading") &&
      mainStatus.modelId &&
      this.runtime.get(mainStatus.modelId)?.downloaded
        ? mainStatus.modelId
        : undefined;
    const helperStatus = this.runtime.helperStatus();
    const helperModel =
      (helperStatus.state === "ready" || helperStatus.state === "loading") &&
      helperStatus.modelId &&
      this.runtime.get(helperStatus.modelId)?.downloaded
        ? helperStatus.modelId
        : undefined;
    const helperCfg = this.helperConfig();

    const restore = async (): Promise<string | undefined> => {
      let failed: string | undefined;
      if (mainModel) {
        try {
          await this.runtime.load(mainModel);
        } catch (err) {
          failed = `principal: ${(err as Error).message}`;
          this.log(`no se pudo recargar el modelo principal: ${(err as Error).message}`);
        }
      }
      if (helperModel) {
        try {
          await this.runtime.loadHelper(helperModel, {
            context: helperCfg.context,
            threads: helperCfg.threads,
            port: helperCfg.port,
          });
        } catch (err) {
          const message = `ayudante: ${(err as Error).message}`;
          failed = failed ? `${failed}; ${message}` : message;
          this.log(`no se pudo recargar el ayudante: ${(err as Error).message}`);
        }
      }
      return failed;
    };

    emit({ phase: "resolving", backend, startedAt });
    this.log(`llama.cpp: iniciando instalación (${backend})…`);

    // Ceder un microtask permite asignar `installInFlight` antes de que el
    // instalador empiece, incluso si fallara de forma síncrona.
    this.installInFlight = (async () => {
      await Promise.resolve();
      let stopped = false;
      try {
        const binary = await this.installer(
          homeDir(),
          backend,
          (line) => this.log(line),
          {
            onProgress: (p: LlamaInstallProgress) => {
              const phase =
                p.phase === "done"
                  ? "restarting"
                  : p.phase === "resolving"
                    ? "resolving"
                    : p.phase;
              emit({
                ...this.llamaInstall,
                ...p,
                phase,
                backend: p.backend ?? backend,
                startedAt,
              });
            },
            beforeExtract: async () => {
              stopped = true;
              this.log("llama.cpp: deteniendo modelos locales antes de extraer…");
              await this.runtime.unloadAll();
            },
          },
        );
        this.runtime.setBinaryPath(binary);
        this.updateConfig({ local: { llamaServerPath: binary } });
        this.log(`llama-server instalado en ${binary}`);
        emit({ ...this.llamaInstall, phase: "restarting", startedAt, progress: 1 });
        const restartError = await restore();
        emit({
          ...this.llamaInstall,
          phase: "done",
          startedAt,
          finishedAt: new Date().toISOString(),
          progress: 1,
          restarted: Boolean(mainModel || helperModel),
          ...(restartError ? { restartError } : {}),
        });
        this.log(
          `llama.cpp listo${this.llamaInstall.version ? ` (${this.llamaInstall.version})` : ""}` +
            (restartError ? `; reinicio con avisos: ${restartError}` : ""),
        );
        // El build cambió: volver a comprobar si hay otro release más nuevo.
        void this.checkLlamaUpdate();
      } catch (err) {
        const message = (err as Error).message;
        emit({
          ...this.llamaInstall,
          phase: "error",
          error: message,
          startedAt,
          finishedAt: new Date().toISOString(),
        });
        this.log(`instalación de llama.cpp fallida: ${message}`);
        // Si los modelos ya estaban detenidos antes de extraer, intentar
        // recuperarlos con el binario anterior.
        if (stopped && (mainModel || helperModel)) {
          const restartError = await restore();
          if (restartError) {
            emit({ ...this.llamaInstall, restartError });
          }
        }
      } finally {
        this.installInFlight = null;
      }
    })();
    return true;
  }

  log(line: string): void {
    this.emitModel({ type: "log", line });
  }

  logHelper(line: string): void {
    for (const listener of this.modelListeners) listener({ type: "helper_log", line });
  }

  updateConfig(
    patch: Partial<Omit<AppConfig, "local" | "verify" | "escalation" | "concurrency">> & {
      local?: Partial<LocalConfig>;
      verify?: Partial<VerifyConfig>;
      escalation?: Partial<EscalationConfig>;
      concurrency?: Partial<ConcurrencyConfig>;
    },
  ): AppConfig {
    const { local, verify, escalation, concurrency, ...rest } = patch;
    this.config = { ...this.config, ...rest };
    if (verify) {
      this.config.verify = normalizeVerifyConfig({ ...this.config.verify, ...verify });
    }
    if (escalation) {
      this.config.escalation = normalizeEscalationConfig({
        ...this.config.escalation,
        ...escalation,
      });
    }
    if (concurrency) {
      this.config.concurrency = normalizeConcurrencyConfig({
        ...this.config.concurrency,
        ...concurrency,
      });
      this.modelQueue.setLimit("helper", this.config.concurrency.helper);
      this.modelQueue.setLimit("external", this.config.concurrency.external);
    }
    if (local) {
      const mergedLocal: LocalConfig = { ...this.config.local, ...local };
      // `helper` se guarda completo (no parcial): así borrar `modelId` al
      // eliminar el modelo no resucita el valor anterior al fusionar.
      if (local.helper) {
        mergedLocal.helper = normalizeHelperConfig(local.helper);
      }
      if (local.parallel !== undefined) {
        mergedLocal.parallel = normalizeParallel(local.parallel, this.config.local.parallel ?? 1);
        this.runtime.setParallel(mergedLocal.parallel);
        this.modelQueue.setLimit("local", mergedLocal.parallel);
      }
      if (local.context !== undefined) {
        const nextContext =
          typeof local.context === "number" && Number.isFinite(local.context) && local.context > 0
            ? Math.floor(local.context)
            : this.config.local.context;
        mergedLocal.context = nextContext;
        this.runtime.setContext(nextContext);
      }
      this.config.local = mergedLocal;
    }
    if (local?.llamaServerPath !== undefined) {
      this.runtime.setBinaryPath(local.llamaServerPath || undefined);
      this.llamaUpdate = {
        ...this.llamaUpdate,
        installed: buildFromBinaryPath(this.runtime.resolveBinary()),
      };
      this.emitModel({ type: "llama_update", update: this.llamaUpdate });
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

function describeLlamaUpdate(info: LlamaUpdateInfo): string {
  switch (info.status) {
    case "available":
      return `llama.cpp: actualización disponible ${info.installed ?? "?"} → ${info.latest ?? "?"}`;
    case "up-to-date":
      return `llama.cpp al día (${info.installed ?? "?"})`;
    case "not-installed":
      return "llama.cpp: no instalado; no se comprobó actualización";
    case "unknown":
      return `llama.cpp: build instalado desconocido; última versión ${info.latest ?? "?"}`;
    case "offline":
      return "llama.cpp: sin conexión; no se pudo comprobar la actualización";
    case "error":
      return `llama.cpp: error al comprobar la actualización: ${info.error ?? "desconocido"}`;
    default:
      return "llama.cpp: comprobando actualización";
  }
}
