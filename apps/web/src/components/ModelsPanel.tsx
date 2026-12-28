import { useEffect, useState } from "react";
import { ModelBrowser } from "./ModelBrowser.js";
import type {
  HardwareReport,
  HelperConfig,
  HelperConfigPatch,
  LlamaUpdateInfo,
  LocalModel,
  RuntimeStatus,
} from "../types.js";

type Backend = "auto" | "cuda" | "vulkan" | "cpu";
type ProviderKind = "openai" | "anthropic" | "claude-mcp";

export function ModelsPanel({
  open,
  onClose,
  models,
  runtime,
  helper,
  helperConfig,
  helperLogs,
  llamaUpdate,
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
  onSaveHelperConfig: (patch: HelperConfigPatch) => void;
  onLoadHelper: (patch?: HelperConfigPatch) => void;
  onUnloadHelper: () => void;
  onDelete: (id: string) => void;
  onCustom: (repo: string) => void;
  onImport: (path: string, mmprojPath?: string) => void;
  onInstall: (backend: Backend) => void;
}) {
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

  if (!open) return null;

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
            <span className="pill">{runtime?.state ?? "idle"}</span>
          </div>
          {runtime?.modelId && <div className="muted small">modelo: {runtime.modelId}</div>}
          {runtime?.baseURL && <div className="muted small">endpoint: {runtime.baseURL}</div>}
          {runtime?.error && <div className="error-text small">{runtime.error}</div>}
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
                  disabled={updateChecking}
                  onClick={onCheckUpdate}
                >
                  {updateChecking ? "Comprobando…" : "Buscar actualización"}
                </button>
                {update?.updateAvailable && (
                  <button className="btn primary" onClick={() => onInstall(backend)}>
                    Actualizar a {update.latest}
                  </button>
                )}
                <button className="btn" onClick={() => onInstall(backend)}>
                  {binary ? "Reinstalar llama.cpp" : "Descargar llama.cpp"}
                </button>
                {runtime?.state === "ready" && (
                  <button className="btn danger" onClick={onUnload}>
                    Liberar VRAM
                  </button>
                )}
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
            En GTX 10xx, <code>vulkan</code> suele ser más estable que <code>cuda</code>.
          </p>
          {showLogs && (
            <pre className="log">{logs.slice(-40).join("\n") || "(sin logs)"}</pre>
          )}
        </div>

        <div className={`runtime-card helper-card state-${helper?.state ?? "idle"}`}>
          <div className="row">
            <strong>Ayudante (RAM)</strong>
            <span className="pill">{helper?.state ?? "idle"}</span>
          </div>
          {helper?.modelId && <div className="muted small">modelo: {helper.modelId}</div>}
          {helper?.baseURL && <div className="muted small">endpoint: {helper.baseURL}</div>}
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
                {(helper?.state === "ready" || helper?.state === "loading") && (
                  <button className="btn small danger" onClick={onUnloadHelper}>
                    Detener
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
                        {!loadedGpu && (
                          <button className="btn small" onClick={() => onLoad(m.id)}>
                            Cargar GPU
                          </button>
                        )}
                        {!loadedRam && (
                          <button
                            className="btn small"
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
