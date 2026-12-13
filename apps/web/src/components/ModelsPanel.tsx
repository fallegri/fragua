import { useState } from "react";
import type { HardwareReport, LocalModel, RuntimeStatus } from "../types.js";

type Backend = "auto" | "cuda" | "vulkan" | "cpu";
type ProviderKind = "openai" | "anthropic" | "claude-mcp";

export function ModelsPanel({
  open,
  onClose,
  models,
  runtime,
  binary,
  logs,
  error,
  onDismissError,
  hardware,
  analyzing,
  onAnalyze,
  onDownload,
  onCancel,
  onLoad,
  onUnload,
  onDelete,
  onCustom,
  onImport,
  onInstall,
}: {
  open: boolean;
  onClose: () => void;
  models: LocalModel[];
  runtime: RuntimeStatus | null;
  binary: string | null;
  logs: string[];
  error: string | null;
  onDismissError: () => void;
  hardware: HardwareReport | null;
  analyzing: boolean;
  onAnalyze: () => void;
  onDownload: (id: string) => void;
  onCancel: (id: string) => void;
  onLoad: (id: string) => void;
  onUnload: () => void;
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
  const [provider, setProvider] = useState<ProviderKind>("openai");

  if (!open) return null;

  const pathReady = ggufPath.trim().toLowerCase().endsWith(".gguf");
  const mmprojReady =
    !mmprojPath.trim() || mmprojPath.trim().toLowerCase().endsWith(".gguf");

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

        <div className={`runtime-card state-${runtime?.state ?? "idle"}`}>
          <div className="row">
            <strong>Runtime</strong>
            <span className="pill">{runtime?.state ?? "idle"}</span>
          </div>
          {runtime?.modelId && <div className="muted small">modelo: {runtime.modelId}</div>}
          {runtime?.baseURL && <div className="muted small">endpoint: {runtime.baseURL}</div>}
          {runtime?.error && <div className="error-text small">{runtime.error}</div>}
          <div className="muted small">
            llama-server: {binary ? <code>{binary}</code> : "no instalado"}
          </div>

          <div className="row gap wrap">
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
            <button className="btn" onClick={() => onInstall(backend)}>
              {binary ? "Reinstalar llama.cpp" : "Descargar llama.cpp"}
            </button>
            {runtime?.state === "ready" && (
              <button className="btn danger" onClick={onUnload}>
                Liberar VRAM
              </button>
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
            const loaded = runtime?.state === "ready" && runtime.modelId === m.id;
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
                <div className="model-actions">
                  {loaded ? (
                    <span className="pill ok">cargado</span>
                  ) : m.missing ? (
                    <span className="pill">no encontrado</span>
                  ) : m.downloading ? (
                    <button className="btn small ghost" onClick={() => onCancel(m.id)}>
                      Cancelar
                    </button>
                  ) : m.downloaded ? (
                    <button className="btn small" onClick={() => onLoad(m.id)}>
                      Cargar
                    </button>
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
              </div>
            );
          })}
        </div>

        <div className="custom">
          <div className="section-label">Usar un modelo ya descargado</div>
          <div className="row gap wrap">
            <input
              className="input"
              placeholder="C:\ruta\al\modelo.gguf"
              value={ggufPath}
              onChange={(e) => setGgufPath(e.target.value)}
            />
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
      </div>
    </div>
  );
}
