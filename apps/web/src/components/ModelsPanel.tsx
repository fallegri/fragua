import { useState } from "react";
import type { LocalModel, RuntimeStatus } from "../types.js";

type Backend = "auto" | "cuda" | "vulkan" | "cpu";

export function ModelsPanel({
  open,
  onClose,
  models,
  runtime,
  binary,
  logs,
  error,
  onDismissError,
  onDownload,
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
  onDownload: (id: string) => void;
  onLoad: (id: string) => void;
  onUnload: () => void;
  onDelete: (id: string) => void;
  onCustom: (repo: string) => void;
  onImport: (path: string) => void;
  onInstall: (backend: Backend) => void;
}) {
  const [repo, setRepo] = useState("");
  const [ggufPath, setGgufPath] = useState("");
  const [backend, setBackend] = useState<Backend>("auto");
  const [showLogs, setShowLogs] = useState(false);

  if (!open) return null;

  const pathReady = ggufPath.trim().toLowerCase().endsWith(".gguf");

  return (
    <div className="overlay" onClick={onClose}>
      <div className="drawer" onClick={(e) => e.stopPropagation()}>
        <header className="drawer-head">
          <h2>Modelos locales</h2>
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
          </div>
          <p className="muted small">
            En GTX 10xx, <code>vulkan</code> suele ser más estable que <code>cuda</code>.
          </p>
          {showLogs && (
            <pre className="log">{logs.slice(-40).join("\n") || "(sin logs)"}</pre>
          )}
        </div>

        <div className="model-list">
          {models.length === 0 && (
            <div className="muted small">Todavía no hay modelos importados.</div>
          )}
          {models.map((m) => {
            const loaded = runtime?.state === "ready" && runtime.modelId === m.id;
            const progress = m.progress ?? 0;
            return (
              <div key={m.id} className="model-card">
                <div className="model-info">
                  <div className="model-name">{m.label}</div>
                  <div className="muted small">
                    {m.repo === "local" ? "archivo local" : m.repo} · ctx {m.context}
                    {m.sizeBytes ? ` · ${(m.sizeBytes / 1e9).toFixed(1)} GB` : ""}
                  </div>
                  {m.filePath && (
                    <div className="muted small ellipsis" title={m.filePath}>
                      {m.filePath}
                    </div>
                  )}
                  {m.missing && (
                    <div className="error-text small">el archivo ya no está en disco</div>
                  )}
                  {m.error && <div className="error-text small">{m.error}</div>}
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
                  ) : m.downloaded ? (
                    <button className="btn small" onClick={() => onLoad(m.id)}>
                      Cargar
                    </button>
                  ) : (
                    <button className="btn small" onClick={() => onDownload(m.id)}>
                      Descargar
                    </button>
                  )}
                  {(m.downloaded || m.missing || m.error) && (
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
            <button
              className="btn"
              disabled={!pathReady}
              onClick={() => {
                onImport(ggufPath.trim());
                setGgufPath("");
              }}
            >
              Añadir
            </button>
          </div>
          <p className="muted small">
            El archivo se usa en su sitio: no se copia ni se mueve. Debe ser <code>.gguf</code>.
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
            Se elige automáticamente la cuantización Q4_K_M si existe.
          </p>
        </div>
      </div>
    </div>
  );
}
