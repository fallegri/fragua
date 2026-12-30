import { useCallback, useEffect, useState } from "react";
import { api } from "../api.js";
import { ModelBrowser } from "./ModelBrowser.js";
import type {
  ConcurrencyConfig,
  ConfigPatch,
  EscalationConfig,
  GpuUsage,
  HardwareReport,
  HelperConfig,
  HelperConfigPatch,
  LlamaInstallState,
  LlamaUpdateInfo,
  LocalConfig,
  LocalModel,
  ParallelEstimateResult,
  QueueSnapshot,
  RoutingEvent,
  RoutingStats,
  RuntimeStatus,
  VerifyCommandConfig,
  VerifyConfig,
} from "../types.js";

type Backend = "auto" | "cuda" | "vulkan" | "cpu";
type ProviderKind = "openai" | "anthropic" | "claude-mcp";

const INSTALL_ACTIVE_PHASES = ["resolving", "downloading", "extracting", "restarting"];

function isInstallActive(install: LlamaInstallState | null): boolean {
  return install !== null && INSTALL_ACTIVE_PHASES.includes(install.phase);
}

function isServiceBusy(status: RuntimeStatus | null | undefined): boolean {
  return (
    status?.state === "ready" || status?.state === "loading" || status?.state === "error"
  );
}

function formatBytesShort(bytes?: number): string {
  if (!bytes || bytes <= 0) return "0 MB";
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  return `${(bytes / 1e6).toFixed(0)} MB`;
}

const VERIFY_KINDS = ["lint", "type", "test"] as const;

function formatVerifyCommands(commands: VerifyConfig["commands"] | undefined): string {
  return (commands ?? [])
    .map((c) => `${c.name} | ${c.cmd}${c.kind ? ` | ${c.kind}` : ""}`)
    .join("\n");
}

function parseVerifyCommands(text: string): VerifyCommandConfig[] {
  const out: VerifyCommandConfig[] = [];
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split("|").map((p) => p.trim());
    const name = parts[0] ?? "";
    let rest = parts.slice(1);
    let kind: VerifyCommandConfig["kind"];
    const last = rest[rest.length - 1];
    if (rest.length > 1 && last && (VERIFY_KINDS as readonly string[]).includes(last)) {
      kind = last as VerifyCommandConfig["kind"];
      rest = rest.slice(0, -1);
    }
    const cmd = rest.join(" | ").trim();
    if (!name || !cmd) {
      throw new Error(
        `verify.commands línea ${index + 1}: usa «nombre | comando» (kind opcional: lint, type o test)`,
      );
    }
    out.push({ name, cmd, ...(kind ? { kind } : {}) });
  }
  return out;
}

function reasonText(reason: string): string {
  switch (reason) {
    case "lint_error":
      return "lint";
    case "type_error":
      return "tipos";
    case "test_failure":
      return "test";
    default:
      return reason;
  }
}

function formatElapsed(startedAt?: string, now = Date.now()): string {
  if (!startedAt) return "—";
  const started = Date.parse(startedAt);
  if (!Number.isFinite(started)) return "—";
  const total = Math.max(0, Math.floor((now - started) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

export function ModelsPanel({
  open,
  onClose,
  models,
  runtime,
  helper,
  helperConfig,
  helperLogs,
  llamaUpdate,
  llamaInstall,
  gpuUsage,
  queue,
  localConfig,
  verifyConfig,
  escalationConfig,
  concurrency,
  onSaveConfig,
  binary,
  logs,
  error,
  onDismissError,
  hardware,
  analyzing,
  canManage,
  onAnalyze,
  onCheckUpdate,
  onDownload,
  onCancel,
  onLoad,
  onUnload,
  onStopAll,
  onSaveHelperConfig,
  onLoadHelper,
  onUnloadHelper,
  onDelete,
  onCustom,
  onImport,
  onInstall,
}: {
  open: boolean;
  onClose: () => void;
  models: LocalModel[];
  runtime: RuntimeStatus | null;
  helper: RuntimeStatus | null;
  helperConfig: HelperConfig | null;
  helperLogs: string[];
  llamaUpdate: LlamaUpdateInfo | null;
  llamaInstall: LlamaInstallState | null;
  gpuUsage: GpuUsage | null;
  queue: QueueSnapshot | null;
  localConfig: LocalConfig | null;
  verifyConfig: VerifyConfig | null;
  escalationConfig: EscalationConfig | null;
  concurrency: ConcurrencyConfig | null;
  onSaveConfig: (patch: ConfigPatch) => Promise<void>;
  binary: string | null;
  logs: string[];
  error: string | null;
  onDismissError: () => void;
  hardware: HardwareReport | null;
  analyzing: boolean;
  canManage: boolean;
  onAnalyze: () => void;
  onCheckUpdate: () => void;
  onDownload: (id: string) => void;
  onCancel: (id: string) => void;
  onLoad: (id: string) => void;
  onUnload: () => void;
  onStopAll: () => void;
  onSaveHelperConfig: (patch: HelperConfigPatch) => void;
  onLoadHelper: (patch?: HelperConfigPatch) => void;
  onUnloadHelper: () => void;
  onDelete: (id: string) => void;
  onCustom: (repo: string) => void;
  onImport: (path: string, mmprojPath?: string) => void;
  onInstall: (backend: Backend) => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  const [repo, setRepo] = useState("");
  const [ggufPath, setGgufPath] = useState("");
  const [mmprojPath, setMmprojPath] = useState("");
  const [backend, setBackend] = useState<Backend>("auto");
  const [showLogs, setShowLogs] = useState(false);
  const [showHelperLogs, setShowHelperLogs] = useState(false);
  const [provider, setProvider] = useState<ProviderKind>("openai");
  const [helperModelId, setHelperModelId] = useState("");
  const [helperContext, setHelperContext] = useState("4096");
  const [helperThreads, setHelperThreads] = useState("");
  const [helperAutostart, setHelperAutostart] = useState(false);
  const [browseTarget, setBrowseTarget] = useState<"model" | "mmproj" | null>(null);
  // F5: Circuit Breaker, concurrencia y cola.
  const [parallel, setParallel] = useState("1");
  const [mainContext, setMainContext] = useState("8192");
  const [externalLimit, setExternalLimit] = useState("4");
  const [helperLimit, setHelperLimit] = useState("1");
  const [verifyEnabled, setVerifyEnabled] = useState(true);
  const [verifyManifest, setVerifyManifest] = useState(true);
  const [verifyTimeout, setVerifyTimeout] = useState("120000");
  const [verifyCommands, setVerifyCommands] = useState("");
  const [escalationModel, setEscalationModel] = useState("");
  const [f5Busy, setF5Busy] = useState(false);
  const [f5Notice, setF5Notice] = useState<string | null>(null);
  const [estimate, setEstimate] = useState<ParallelEstimateResult | null>(null);
  const [routing, setRouting] = useState<{
    events: RoutingEvent[];
    stats: RoutingStats;
  } | null>(null);

  const loadRouting = useCallback(async () => {
    try {
      setRouting(await api.routingEvents({ limit: 10 }));
    } catch {
      // El panel de auditoría es opcional; no bloquea el resto.
      setRouting(null);
    }
  }, []);

  useEffect(() => {
    setParallel(String(localConfig?.parallel ?? 1));
    setMainContext(String(localConfig?.context ?? 8192));
  }, [localConfig?.parallel, localConfig?.context]);

  useEffect(() => {
    setExternalLimit(String(concurrency?.external ?? 4));
    setHelperLimit(String(concurrency?.helper ?? 1));
  }, [concurrency?.external, concurrency?.helper]);

  useEffect(() => {
    if (!verifyConfig) return;
    setVerifyEnabled(verifyConfig.enabled);
    setVerifyManifest(verifyConfig.useManifestChecks);
    setVerifyTimeout(String(verifyConfig.timeoutMs));
    setVerifyCommands(formatVerifyCommands(verifyConfig.commands));
  }, [
    verifyConfig?.enabled,
    verifyConfig?.useManifestChecks,
    verifyConfig?.timeoutMs,
    verifyConfig?.commands,
  ]);

  useEffect(() => {
    setEscalationModel(escalationConfig?.model ?? "");
  }, [escalationConfig?.model]);

  useEffect(() => {
    if (!open || !canManage) return;
    void loadRouting();
  }, [open, canManage, loadRouting]);

  const saveF5Config = async () => {
    setF5Notice(null);
    let commands: VerifyCommandConfig[];
    try {
      commands = parseVerifyCommands(verifyCommands);
    } catch (err) {
      setF5Notice((err as Error).message);
      return;
    }
    setF5Busy(true);
    try {
      await onSaveConfig({
        local: {
          parallel: Number(parallel),
          context: Number(mainContext),
        },
        concurrency: {
          external: Number(externalLimit),
          helper: Number(helperLimit),
        },
        verify: {
          enabled: verifyEnabled,
          useManifestChecks: verifyManifest,
          timeoutMs: Number(verifyTimeout),
          commands,
        },
        escalation: {
          model: escalationModel.trim() || null,
        },
      });
      setF5Notice("Configuración F5 guardada. Se aplica en la próxima carga de modelo.");
      await loadRouting();
    } catch (err) {
      setF5Notice((err as Error).message);
    } finally {
      setF5Busy(false);
    }
  };

  const estimateParallel = async () => {
    setF5Notice(null);
    try {
      const result = await api.parallelEstimate({
        ...(runtime?.modelId && models.some((m) => m.id === runtime.modelId)
          ? { modelId: runtime.modelId }
          : {}),
        parallel: Number(parallel),
        context: Number(mainContext),
      });
      setEstimate(result);
    } catch (err) {
      setF5Notice((err as Error).message);
    }
  };

  useEffect(() => {
    if (!helperConfig) return;
    setHelperModelId(helperConfig.modelId ?? "");
    setHelperContext(String(helperConfig.context));
    setHelperThreads(String(helperConfig.threads));
    setHelperAutostart(helperConfig.autostart);
  }, [
    helperConfig?.modelId,
    helperConfig?.context,
    helperConfig?.threads,
    helperConfig?.autostart,
  ]);

  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [open]);

  if (!open) return null;

  const install = llamaInstall;
  const installActive = isInstallActive(install);
  const installPercent =
    install?.progress !== undefined
      ? Math.round(Math.max(0, Math.min(1, install.progress)) * 100)
      : undefined;
  let installText: string | null = null;
  if (install && install.phase !== "idle") {
    switch (install.phase) {
      case "resolving":
        installText = "Buscando el último release de llama.cpp…";
        break;
      case "downloading":
        installText = `Descargando ${install.asset ?? "llama.cpp"}${
          install.version ? ` (${install.version})` : ""
        }…${
          install.total
            ? ` ${formatBytesShort(install.received)} de ${formatBytesShort(install.total)}${
                installPercent !== undefined ? ` (${installPercent} %)` : ""
              }`
            : installPercent !== undefined
              ? ` ${installPercent} %`
              : ""
        }`;
        break;
      case "extracting":
        installText = `Extrayendo ${install.asset ?? "llama.cpp"}…`;
        break;
      case "restarting":
        installText = "Reiniciando los modelos locales…";
        break;
      case "done":
        installText = `${install.version ? `llama.cpp ${install.version}` : "llama.cpp"} listo${
          install.backend ? ` (${install.backend})` : ""
        }${install.restarted ? " · modelos reiniciados" : ""}${
          install.restartError ? ` · aviso: ${install.restartError}` : ""
        }`;
        break;
      case "error":
        installText = `Error al actualizar llama.cpp: ${install.error ?? "desconocido"}`;
        break;
    }
  }
  const installBarWidth =
    install?.phase === "resolving"
      ? 5
      : install?.phase === "downloading"
        ? Math.max(2, Math.min(100, installPercent ?? 0))
        : 100;
  const showInstallBar =
    install !== null && install.phase !== "idle" && install.phase !== "error";
  const installTone =
    install?.phase === "done" ? "done" : install?.phase === "error" ? "error" : "";
  const runtimePillTone =
    runtime?.state === "ready"
      ? "ok"
      : runtime?.state === "loading"
        ? "warn"
        : runtime?.state === "error"
          ? "bad"
          : "";
  const runtimeStateLabel =
    runtime?.state === "ready"
      ? "en línea"
      : runtime?.state === "loading"
        ? "cargando…"
        : runtime?.state === "error"
          ? "error"
          : "detenido";
  const helperPillTone =
    helper?.state === "ready"
      ? "ok"
      : helper?.state === "loading"
        ? "warn"
        : helper?.state === "error"
          ? "bad"
          : "";
  const serviceActive = isServiceBusy(runtime) || isServiceBusy(helper);
  const bestGpu = hardware?.profile.bestGpu;

  const pathReady = ggufPath.trim().toLowerCase().endsWith(".gguf");
  const mmprojReady =
    !mmprojPath.trim() || mmprojPath.trim().toLowerCase().endsWith(".gguf");
  const update = llamaUpdate;
  const updateChecking = update?.status === "checking";
  const updateSummary = !update
    ? null
    : update.status === "available"
      ? `Actualización disponible: ${update.installed ?? "?"} → ${update.latest ?? "?"}`
      : update.status === "up-to-date"
        ? `llama.cpp al día${update.installed ? ` (${update.installed})` : ""}`
        : update.status === "checking"
          ? "Comprobando actualización de llama.cpp…"
          : update.status === "not-installed"
            ? "llama.cpp no instalado"
            : update.status === "offline"
              ? "Sin conexión: no se pudo comprobar la actualización"
              : update.status === "error"
                ? `Error al comprobar la actualización${update.error ? `: ${update.error}` : ""}`
                : update.status === "unknown"
                  ? `Build instalado desconocido${update.latest ? ` (último: ${update.latest})` : ""}`
                  : null;
  const updateTone =
    update?.status === "available"
      ? "warn"
      : update?.status === "up-to-date"
        ? "ok"
        : update?.status === "error" || update?.status === "offline"
          ? "bad"
          : "";
  const helperOptions = models.filter(
    (m) => m.downloaded || (helperModelId !== "" && m.id === helperModelId),
  );
  const helperPatch = (): HelperConfigPatch => ({
    modelId: helperModelId || null,
    context: Number(helperContext),
    threads: Number(helperThreads),
    autostart: helperAutostart,
  });
  const helperLogLines = (helperLogs.length ? helperLogs : (helper?.log ?? [])).slice(-40);
  const queueLanes = queue ? Object.entries(queue.lanes) : [];

  return (
    <div className="overlay" onClick={onClose}>
      <div className="drawer" onClick={(e) => e.stopPropagation()}>
        <header className="drawer-head">
          <h2>Modelos locales</h2>
          <select
            className="select tiny"
            value={provider}
            onChange={(e) => setProvider(e.target.value as ProviderKind)}
            title="Proveedor de IA"
          >
            <option value="openai">OpenAI</option>
            <option value="anthropic">Anthropic</option>
            <option value="claude-mcp">Claude-MCP</option>
          </select>
          <button className="icon-btn" onClick={onClose}>
            ×
          </button>
        </header>

        {error && (
          <div className="error-banner compact">
            {error}
            <button className="icon-btn" onClick={onDismissError}>
              ×
            </button>
          </div>
        )}

        {!canManage && (
          <div className="muted small">
            Modo lectura: solo un owner/admin del servidor puede cargar, descargar o
            modificar modelos. Los modelos ya cargados se pueden usar desde el selector.
          </div>
        )}

        <div className={`runtime-card state-${runtime?.state ?? "idle"}`}>
          <div className="row">
            <strong>Principal (GPU)</strong>
            <span className={`pill ${runtimePillTone}`}>{runtimeStateLabel}</span>
          </div>
          {runtime?.baseURL && (
            <div className="muted small">
              endpoint: <code>{runtime.baseURL}</code>
            </div>
          )}
          {runtime?.state === "loading" && (
            <div className="loading-banner">
              <span className="spinner" aria-hidden="true" />
              <span>
                Cargando{" "}
                <strong>{runtime.modelLabel ?? runtime.modelId ?? "modelo"}</strong> en GPU…
                {runtime.startedAt ? ` (${formatElapsed(runtime.startedAt, now)})` : ""}
              </span>
            </div>
          )}
          {runtime?.error && <div className="error-text small">{runtime.error}</div>}

          <div className="svc-grid">
            <div className="svc-card">
              <div className="svc-label">Modelo</div>
              <div className="svc-value" title={runtime?.modelFile ?? runtime?.modelId ?? ""}>
                {runtime?.modelLabel ?? runtime?.modelId ?? "—"}
              </div>
              <div className="muted small">
                {runtime?.state === "ready"
                  ? "cargado en memoria"
                  : runtime?.state === "loading"
                    ? "cargando…"
                    : runtime?.state === "error"
                      ? "error"
                      : "detenido"}
                {runtime?.modelId && runtime?.modelLabel ? ` · ${runtime.modelId}` : ""}
              </div>
            </div>
            <div className="svc-card">
              <div className="svc-label">Contexto</div>
              <div className="svc-value">
                {runtime?.context
                  ? `${runtime.context.toLocaleString("es-ES")} tokens`
                  : "—"}
              </div>
              <div className="muted small">
                {runtime?.ngl !== undefined
                  ? `${runtime.ngl} capa(s) en GPU`
                  : "sin modelo cargado"}
                {runtime?.threads ? ` · ${runtime.threads} hilos` : ""}
              </div>
            </div>
            <div className="svc-card">
              <div className="svc-label">VRAM</div>
              <div className="svc-value">
                {gpuUsage
                  ? `${Math.round(gpuUsage.usedBytes / 2 ** 20)} / ${Math.round(
                      gpuUsage.totalBytes / 2 ** 20,
                    )} MB`
                  : bestGpu
                    ? `${(bestGpu.totalBytes / 2 ** 30).toFixed(1)} GB`
                    : "—"}
              </div>
              <div className="muted small">
                {gpuUsage ? (
                  <>
                    {gpuUsage.name ?? "GPU"}
                    {gpuUsage.temperatureC !== undefined
                      ? ` · ${gpuUsage.temperatureC} °C`
                      : ""}
                    {gpuUsage.utilizationPct !== undefined
                      ? ` · ${gpuUsage.utilizationPct} %`
                      : ""}
                  </>
                ) : bestGpu ? (
                  bestGpu.name
                ) : (
                  "VRAM no disponible (sin nvidia-smi)"
                )}
              </div>
            </div>
            <div className="svc-card">
              <div className="svc-label">Uptime</div>
              <div className="svc-value">
                {runtime?.startedAt &&
                (runtime.state === "ready" || runtime.state === "loading")
                  ? formatElapsed(runtime.startedAt, now)
                  : "—"}
              </div>
              <div className="muted small">
                {runtime?.pid ? `PID ${runtime.pid}` : "sin proceso"}
              </div>
            </div>
          </div>

          {installText && (
            <div className={`install-box ${installTone}`}>
              <div className="install-row">
                {installActive && <span className="spinner" aria-hidden="true" />}
                <span>{installText}</span>
              </div>
              {showInstallBar && (
                <div className="progress install-progress">
                  <div style={{ width: `${installBarWidth}%` }} />
                </div>
              )}
            </div>
          )}

          <div className="muted small">
            llama-server: {binary ? <code>{binary}</code> : "no instalado"}
          </div>
          {updateSummary && (
            <div className="row gap wrap">
              <span className={`pill ${updateTone}`}>{updateSummary}</span>
              {update?.checkedAt && (
                <span className="muted small">
                  comprobado {new Date(update.checkedAt).toLocaleString()}
                </span>
              )}
            </div>
          )}

          <div className="row gap wrap">
            {canManage && (
              <>
                <select
                  className="select compact"
                  value={backend}
                  disabled={installActive}
                  onChange={(e) => setBackend(e.target.value as Backend)}
                  title="Backend de GPU"
                >
                  <option value="auto">auto</option>
                  <option value="vulkan">vulkan</option>
                  <option value="cuda">cuda</option>
                  <option value="cpu">cpu</option>
                </select>
                <button
                  className="btn"
                  title="Comprobar si hay una versión más nueva de llama.cpp"
                  disabled={updateChecking || installActive}
                  onClick={onCheckUpdate}
                >
                  {updateChecking ? "Comprobando…" : "Buscar actualización"}
                </button>
                {update?.updateAvailable && (
                  <button
                    className="btn primary"
                    disabled={installActive}
                    onClick={() => onInstall(backend)}
                  >
                    Actualizar a {update.latest}
                  </button>
                )}
                <button
                  className="btn"
                  disabled={installActive}
                  onClick={() => onInstall(backend)}
                >
                  {installActive
                    ? "Actualizando…"
                    : binary
                      ? "Reinstalar llama.cpp"
                      : "Descargar llama.cpp"}
                </button>
                {runtime && isServiceBusy(runtime) && (
                  <button
                    className="btn danger"
                    disabled={installActive}
                    onClick={onUnload}
                  >
                    {runtime.state === "loading" ? "Cancelar carga" : "Detener modelo"}
                  </button>
                )}
                <button
                  className="btn danger"
                  disabled={installActive || !serviceActive}
                  title="Detiene llama-server principal y ayudante; Fragua sigue funcionando"
                  onClick={onStopAll}
                >
                  Parar servicio
                </button>
              </>
            )}
            <button className="btn ghost" onClick={() => setShowLogs((v) => !v)}>
              {showLogs ? "Ocultar log" : "Ver log"}
            </button>
            <button className="btn" disabled={analyzing} onClick={onAnalyze}>
              {analyzing ? "Analizando…" : "Analizar hardware"}
            </button>
          </div>
          <p className="muted small">
            <strong>Detener modelo</strong> saca el modelo de la VRAM pero deja Fragua y el
            ayudante en marcha. <strong>Parar servicio</strong> detiene el modelo principal y
            el ayudante; Fragua sigue funcionando.
          </p>
          <p className="muted small">
            En GTX 10xx, <code>vulkan</code> suele ser más estable que <code>cuda</code>.
          </p>
          {showLogs && (
            <pre className="log">{logs.slice(-40).join("\n") || "(sin logs)"}</pre>
          )}
        </div>

        <div className={`runtime-card helper-card state-${helper?.state ?? "idle"}`}>
          <div className="row">
            <strong>Ayudante (RAM)</strong>
            <span className={`pill ${helperPillTone}`}>
              {helper?.state === "ready"
                ? "en línea"
                : helper?.state === "loading"
                  ? "cargando…"
                  : helper?.state === "error"
                    ? "error"
                    : "detenido"}
            </span>
          </div>
          {helper?.modelId && <div className="muted small">modelo: {helper.modelId}</div>}
          {helper?.baseURL && <div className="muted small">endpoint: {helper.baseURL}</div>}
          {helper?.state === "loading" && (
            <div className="loading-banner">
              <span className="spinner" aria-hidden="true" />
              <span>
                Cargando <strong>{helper.modelLabel ?? helper.modelId ?? "modelo"}</strong>{" "}
                en RAM…
                {helper.startedAt ? ` (${formatElapsed(helper.startedAt, now)})` : ""}
              </span>
            </div>
          )}
          {helper?.error && <div className="error-text small">{helper.error}</div>}
          <p className="muted small">
            Corre en CPU con <code>-ngl 0 --threads</code>, sin visión ni herramientas.
            Cuando está listo aparece como <code>helper/&lt;id&gt;</code> y el modelo
            principal puede consultarlo con <code>ask_helper</code>.
          </p>

          <div className="helper-form">
            <label className="muted small">
              Modelo instalado
              <select
                className="select"
                value={helperModelId}
                disabled={!canManage}
                onChange={(e) => setHelperModelId(e.target.value)}
              >
                <option value="">(sin modelo)</option>
                {helperOptions.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label} · {m.id}
                  </option>
                ))}
              </select>
            </label>
            <div className="row gap wrap">
              <label className="muted small">
                Contexto
                <input
                  className="input"
                  type="number"
                  min={512}
                  max={131072}
                  step={512}
                  value={helperContext}
                  disabled={!canManage}
                  onChange={(e) => setHelperContext(e.target.value)}
                />
              </label>
              <label className="muted small">
                Hilos CPU
                <input
                  className="input"
                  type="number"
                  min={1}
                  max={256}
                  value={helperThreads}
                  disabled={!canManage}
                  onChange={(e) => setHelperThreads(e.target.value)}
                />
              </label>
              <label className="muted small">
                Puerto
                <span className="mono"> {helperConfig?.port ?? 8124}</span>
              </label>
            </div>
            <label className="check-row small">
              <input
                type="checkbox"
                checked={helperAutostart}
                disabled={!canManage}
                onChange={(e) => setHelperAutostart(e.target.checked)}
              />
              <span>Cargar el ayudante al iniciar el servidor</span>
            </label>
          </div>

          <div className="row gap wrap">
            {canManage && (
              <>
                <button className="btn small" onClick={() => onSaveHelperConfig(helperPatch())}>
                  Guardar
                </button>
                <button
                  className="btn small primary"
                  disabled={!helperModelId || helper?.state === "loading"}
                  onClick={() => onLoadHelper(helperPatch())}
                >
                  Guardar y cargar en RAM
                </button>
                {helper && isServiceBusy(helper) && (
                  <button
                    className="btn small danger"
                    disabled={installActive}
                    onClick={onUnloadHelper}
                  >
                    {helper.state === "loading" ? "Cancelar carga" : "Detener"}
                  </button>
                )}
              </>
            )}
            <button className="btn small ghost" onClick={() => setShowHelperLogs((v) => !v)}>
              {showHelperLogs ? "Ocultar log" : "Ver log"}
            </button>
          </div>
          {showHelperLogs && (
            <pre className="log">{helperLogLines.join("\n") || "(sin logs)"}</pre>
          )}
        </div>

        <div className="runtime-card f5-card">
          <div className="row">
            <strong>Circuit Breaker y concurrencia (F5)</strong>
            <span className="pill small">2 intentos + frontier</span>
          </div>
          <p className="muted small">
            El modelo local tiene hasta 2 intentos con verificación determinística
            (lint/tipos/tests). Si los 2 fallan, se escala una sola vez al modelo
            frontier con micro-especificación, diff, stacktrace y versiones. Al aprobar
            la verificación se guarda la solución como <code>SKILL.md</code> local.
            <code> --parallel</code> no duplica los pesos, pero cada ranura añade
            KV/buffers: ajústalo junto con el contexto y el presupuesto de VRAM.
          </p>

          <div className="helper-form">
            <div className="f5-grid">
              <label className="muted small">
                Ranuras --parallel
                <input
                  className="input"
                  type="number"
                  min={1}
                  max={32}
                  value={parallel}
                  disabled={!canManage}
                  onChange={(e) => setParallel(e.target.value)}
                />
              </label>
              <label className="muted small">
                Contexto por ranura (tokens)
                <input
                  className="input"
                  type="number"
                  min={512}
                  max={131072}
                  step={512}
                  value={mainContext}
                  disabled={!canManage}
                  onChange={(e) => setMainContext(e.target.value)}
                />
              </label>
              <label className="muted small">
                Concurrencia externa
                <input
                  className="input"
                  type="number"
                  min={1}
                  max={64}
                  value={externalLimit}
                  disabled={!canManage}
                  onChange={(e) => setExternalLimit(e.target.value)}
                />
              </label>
              <label className="muted small">
                Concurrencia ayudante (RAM)
                <input
                  className="input"
                  type="number"
                  min={1}
                  max={16}
                  value={helperLimit}
                  disabled={!canManage}
                  onChange={(e) => setHelperLimit(e.target.value)}
                />
              </label>
              <label className="muted small">
                Timeout verificación (ms)
                <input
                  className="input"
                  type="number"
                  min={1000}
                  max={3600000}
                  step={1000}
                  value={verifyTimeout}
                  disabled={!canManage}
                  onChange={(e) => setVerifyTimeout(e.target.value)}
                />
              </label>
              <label className="muted small">
                Modelo frontier (ref)
                <input
                  className="input"
                  placeholder="openrouter/qwen/qwen3-coder"
                  value={escalationModel}
                  disabled={!canManage}
                  onChange={(e) => setEscalationModel(e.target.value)}
                />
              </label>
            </div>

            <div className="row gap wrap">
              <label className="check-row small">
                <input
                  type="checkbox"
                  checked={verifyEnabled}
                  disabled={!canManage}
                  onChange={(e) => setVerifyEnabled(e.target.checked)}
                />
                <span>Verificación determinística activa</span>
              </label>
              <label className="check-row small">
                <input
                  type="checkbox"
                  checked={verifyManifest}
                  disabled={!canManage}
                  onChange={(e) => setVerifyManifest(e.target.checked)}
                />
                <span>Usar checks de fragua.project.json si no hay comandos</span>
              </label>
            </div>

            <label className="muted small">
              Comandos de verificación (uno por línea: nombre | comando | kind opcional)
              <textarea
                className="input f5-textarea"
                rows={3}
                placeholder={"typecheck | npm run typecheck | type\nlint | npm run lint | lint\ntest | npm test | test"}
                value={verifyCommands}
                disabled={!canManage}
                onChange={(e) => setVerifyCommands(e.target.value)}
              />
            </label>
          </div>

          <div className="row gap wrap">
            {canManage && (
              <>
                <button className="btn small primary" disabled={f5Busy} onClick={() => void saveF5Config()}>
                  {f5Busy ? "Guardando…" : "Guardar F5"}
                </button>
                <button className="btn small" onClick={() => void estimateParallel()}>
                  Estimar VRAM
                </button>
              </>
            )}
          </div>
          {f5Notice && <div className="muted small">{f5Notice}</div>}
          {estimate && (
            <div className={`install-box ${estimate.check ? (estimate.check.ok ? "done" : "error") : ""}`}>
              <div className="small">
                {estimate.check
                  ? estimate.check.message
                  : estimate.warning ?? "Estimación calculada sin perfil de hardware."}
              </div>
              <div className="muted small">
                {estimate.estimate.parallel} ranura(s) × {estimate.estimate.context} tokens ·
                pesos {formatBytesShort(estimate.estimate.weightsBytes)} · KV{" "}
                {formatBytesShort(estimate.estimate.kvTotalBytes)} · total{" "}
                {formatBytesShort(estimate.estimate.totalBytes)}
              </div>
            </div>
          )}

          <div className="f5-queue">
            <div className="row">
              <strong className="small">Cola del servidor</strong>
              <span className="muted small">
                {queue
                  ? `${queue.totalActive} activa(s) · ${queue.totalQueued} en espera`
                  : "sin datos"}
              </span>
            </div>
            {queueLanes.length === 0 && (
              <div className="muted small">No hay carriles registrados.</div>
            )}
            {queueLanes.map(([laneName, lane]) => (
              <div key={laneName} className="queue-lane small">
                <span className="pill small">{laneName}</span>
                <span>
                  {lane.active}/{lane.limit} activos · {lane.queued} en cola
                </span>
                {lane.entries.slice(0, 3).map((entry, idx) => (
                  <span key={entry.id} className="muted small">
                    #{idx + 1} {String(entry.meta.label ?? entry.meta.model ?? entry.meta.tool ?? "petición")}
                    {entry.waitMs >= 1000 ? ` (${Math.round(entry.waitMs / 1000)} s)` : ""}
                  </span>
                ))}
              </div>
            ))}
          </div>

          {canManage && routing && (
            <div className="f5-routing">
              <div className="row">
                <strong className="small">Auditoría de enrutamiento</strong>
                <span className="muted small">
                  {routing.stats.total} evento(s) ·{" "}
                  {Math.round(routing.stats.escalationRate * 100)} % escalado
                </span>
              </div>
              {routing.events.length === 0 && (
                <div className="muted small">
                  Todavía no hay eventos en <code>llm_routing_events</code>.
                </div>
              )}
              {routing.events.slice(0, 5).map((ev) => (
                <div key={ev.id} className="queue-lane small">
                  <span className={`pill small ${ev.escalated ? "warn" : "ok"}`}>
                    {ev.escalated ? "escalado" : "local"}
                  </span>
                  <span>
                    {ev.localAttempts} intento(s) · {reasonText(ev.escalationReason)} ·{" "}
                    <code>{ev.modelUsed}</code>
                  </span>
                  <span className="muted small">
                    {new Date(ev.createdAt).toLocaleString()}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        {hardware && (
          <div className="hw-card">
            <div className="row">
              <strong>Hardware detectado</strong>
              <span className="muted small">{hardware.profile.os}</span>
            </div>
            {hardware.profile.gpus.length === 0 && (
              <div className="muted small">sin GPU detectada</div>
            )}
            {hardware.profile.gpus.map((g) => (
              <div key={g.backend} className="muted small">
                <strong>{g.backend}</strong> · {g.name} · {(g.totalBytes / 2 ** 30).toFixed(1)} GB
                VRAM ({((g.freeBytes / 2 ** 30) || 0).toFixed(1)} GB libres)
              </div>
            ))}
            <div className="muted small">
              {hardware.profile.cpu.model} · {hardware.profile.cpu.cores} hilos ·{" "}
              {(hardware.profile.ramTotalBytes / 2 ** 30).toFixed(0)} GB RAM
              {typeof hardware.profile.diskFreeBytes === "number"
                ? ` · ${(hardware.profile.diskFreeBytes / 2 ** 30).toFixed(0)} GB libres en disco`
                : ""}
            </div>
            <div className="hw-headline">{hardware.headline}</div>
            {hardware.profile.notes.map((n) => (
              <div key={n} className="muted small">
                · {n}
              </div>
            ))}
          </div>
        )}

        <div className="model-list">
          {models.length === 0 && (
            <div className="muted small">Todavía no hay modelos importados.</div>
          )}
          {models.map((m) => {
            const loadedGpu = runtime?.state === "ready" && runtime.modelId === m.id;
            const loadedRam = helper?.state === "ready" && helper.modelId === m.id;
            const loadingGpu = runtime?.state === "loading" && runtime.modelId === m.id;
            const loadingRam = helper?.state === "loading" && helper.modelId === m.id;
            const progress = m.progress ?? 0;
            const pct =
              progress > 0 && progress < 0.1
                ? (progress * 100).toFixed(1)
                : String(Math.round(progress * 100));
            const fit = hardware?.fits.find((f) => f.id === m.id);
            return (
              <div key={m.id} className="model-card">
                <div className="model-info">
                  <div className="model-name">
                    <span>{m.label}</span>
                    {m.vision && <span className="pill ok">visión</span>}
                    {loadedGpu && <span className="pill ok">GPU</span>}
                    {loadedRam && <span className="pill ok">RAM</span>}
                    {loadingGpu && <span className="pill warn">cargando GPU…</span>}
                    {loadingRam && <span className="pill warn">cargando RAM…</span>}
                    {fit && (
                      <span
                        className={`pill ${
                          fit.vram === "full"
                            ? "ok"
                            : fit.vram === "partial"
                              ? "warn"
                              : fit.cpuOk
                                ? ""
                                : "bad"
                        }`}
                        title={fit.note}
                      >
                        {fit.vram === "full"
                          ? "cabe en VRAM"
                          : fit.vram === "partial"
                            ? `~${Math.round(fit.maxContext / 1024)}k ctx`
                            : fit.cpuOk
                              ? "solo CPU"
                              : "no cabe"}
                      </span>
                    )}
                  </div>
                  <div className="muted small">
                    {m.repo === "local" ? "archivo local" : m.repo} · ctx {m.context}
                    {m.sizeBytes ? ` · ${(m.sizeBytes / 1e9).toFixed(1)} GB` : ""}
                  </div>
                  {m.filePath && (
                    <div className="muted small ellipsis" title={m.filePath}>
                      {m.filePath}
                    </div>
                  )}
                  {(m.mmprojFile || m.mmprojPath) && (
                    <div className="muted small ellipsis" title={m.mmprojPath ?? m.mmprojFile}>
                      mmproj: {m.mmprojPath ?? m.mmprojFile}
                    </div>
                  )}
                  {m.missing && (
                    <div className="error-text small">el archivo ya no está en disco</div>
                  )}
                  {m.error && <div className="error-text small">{m.error}</div>}
                  {m.downloading && (
                    <div className="muted small">
                      descargando… {pct}%
                      {m.sizeBytes
                        ? ` de ${(m.sizeBytes / 1e9).toFixed(1)} GB`
                        : ""}
                    </div>
                  )}
                  {!m.downloaded && progress > 0 && progress < 1 && (
                    <div className="progress">
                      <div style={{ width: `${Math.round(progress * 100)}%` }} />
                    </div>
                  )}
                </div>
                {canManage && (
                  <div className="model-actions">
                    {m.downloading ? (
                      <button className="btn small ghost" onClick={() => onCancel(m.id)}>
                        Cancelar
                      </button>
                    ) : m.missing ? (
                      <span className="pill">no encontrado</span>
                    ) : m.downloaded ? (
                      <>
                        {!loadedGpu && !loadingGpu && (
                          <button
                            className="btn small"
                            disabled={
                              installActive ||
                              runtime?.state === "loading" ||
                              helper?.state === "loading"
                            }
                            onClick={() => onLoad(m.id)}
                          >
                            Cargar GPU
                          </button>
                        )}
                        {!loadedRam && !loadingRam && (
                          <button
                            className="btn small"
                            disabled={
                              installActive ||
                              helper?.state === "loading" ||
                              runtime?.state === "loading"
                            }
                            onClick={() => onLoadHelper({ modelId: m.id })}
                          >
                            Cargar RAM
                          </button>
                        )}
                      </>
                    ) : (
                      <button className="btn small" onClick={() => onDownload(m.id)}>
                        Descargar
                      </button>
                    )}
                    {!m.downloading && (m.downloaded || m.missing || m.error) && (
                      <button
                        className="icon-btn"
                        title={m.filePath ? "Quitar de la lista (no borra el archivo)" : "Eliminar"}
                        onClick={() => onDelete(m.id)}
                      >
                        ×
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {canManage && (
          <div className="custom">
            <div className="section-label">Usar un modelo ya descargado</div>
            <div className="row gap wrap">
              <input
                className="input"
                placeholder="C:\ruta\al\modelo.gguf"
                value={ggufPath}
                onChange={(e) => setGgufPath(e.target.value)}
              />
              <button
                className="btn"
                title="Buscar un archivo .gguf en este equipo"
                onClick={() => setBrowseTarget("model")}
              >
                Buscar…
              </button>
            </div>
            <div className="row gap wrap">
              <input
                className="input"
                placeholder="C:\ruta\al\mmproj.gguf (opcional, para visión)"
                value={mmprojPath}
                onChange={(e) => setMmprojPath(e.target.value)}
              />
              <button
                className="btn"
                title="Buscar el mmproj .gguf en este equipo"
                onClick={() => setBrowseTarget("mmproj")}
              >
                Buscar…
              </button>
              <button
                className="btn"
                disabled={!pathReady || !mmprojReady}
                onClick={() => {
                  onImport(ggufPath.trim(), mmprojPath.trim() || undefined);
                  setGgufPath("");
                  setMmprojPath("");
                }}
              >
                Añadir
              </button>
            </div>
            <p className="muted small">
              Los archivos se usan en su sitio: no se copian ni se mueven. Si añades el
              <code> mmproj</code>, el modelo se marca como visión.
            </p>
          </div>
        )}

        <ModelBrowser
          open={browseTarget !== null}
          title={
            browseTarget === "mmproj"
              ? "Buscar mmproj (.gguf)"
              : "Buscar modelo (.gguf)"
          }
          initialPath={
            browseTarget === "mmproj" && mmprojPath.trim()
              ? mmprojPath.trim()
              : browseTarget === "model" && ggufPath.trim()
                ? ggufPath.trim()
                : undefined
          }
          onClose={() => setBrowseTarget(null)}
          onPick={(picked) => {
            if (browseTarget === "mmproj") setMmprojPath(picked);
            else setGgufPath(picked);
            setBrowseTarget(null);
          }}
        />

        <div className="custom">
          <div className="section-label">¿No tienes modelo?</div>
          <p className="muted small">
            Descarga un GGUF directamente (elige <strong>Q4_K_M</strong> para 8 GB de VRAM):
          </p>
          <div className="link-row">
            <a
              href="https://huggingface.co/models?library=gguf&sort=trending"
              target="_blank"
              rel="noreferrer"
            >
              Explorar GGUF en Hugging Face ↗
            </a>
            <a
              href="https://huggingface.co/bartowski/Qwen2.5-Coder-7B-Instruct-GGUF"
              target="_blank"
              rel="noreferrer"
            >
              Qwen2.5 Coder 7B (Q4_K_M) ↗
            </a>
            <a href="https://github.com/ggml-org/llama.cpp/releases" target="_blank" rel="noreferrer">
              Releases de llama.cpp ↗
            </a>
          </div>
          <p className="muted small">
            Descarga el archivo, guárdalo donde quieras y pega la ruta arriba.
          </p>
        </div>

        {canManage && (
          <div className="custom">
            <div className="section-label">Añadir desde HuggingFace (lo descarga la app)</div>
            <div className="row gap wrap">
              <input
                className="input"
                placeholder="usuario/repo-GGUF"
                value={repo}
                onChange={(e) => setRepo(e.target.value)}
              />
              <button
                className="btn"
                disabled={!repo.includes("/")}
                onClick={() => {
                  onCustom(repo.trim());
                  setRepo("");
                }}
              >
                Añadir
              </button>
            </div>
            <p className="muted small">
              Se elige automáticamente la cuantización Q4_K_M. Si el repo incluye un
              <code> mmproj-*.gguf</code> (modelos VL), también se descarga y se marca
              como visión.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
