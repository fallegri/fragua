import { useState } from "react";
import type { LocalModel, RuntimeStatus } from "../types.js";

export function ModelsPanel({
  open,
  onClose,
  models,
  runtime,
  binary,
  logs,
  onDownload,
  onLoad,
  onUnload,
  onDelete,
  onCustom,
  onInstall,
}: {
  open: boolean;
  onClose: () => void;
  models: LocalModel[];
  runtime: RuntimeStatus | null;
  binary: string | null;
  logs: string[];
  onDownload: (id: string) => void;
  onLoad: (id: string) => void;
  onUnload: () => void;
  onDelete: (id: string) => void;
  onCustom: (repo: string) => void;
  onInstall: () => void;
}) {
  const [repo, setRepo] = useState("");
  const [showLogs, setShowLogs] = useState(false);

  if (!open) return null;

  return (
    <div className="overlay" onClick={onClose}>
      <div className="drawer" onClick={(e) => e.stopPropagation()}>
        <header className="drawer-head">
          <h2>Modelos locales</h2>
          <button className="icon-btn" onClick={onClose}>
            ×
          </button>
        </header>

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
          <div className="row gap">
            {!binary && (
              <button className="btn" onClick={onInstall}>
                Descargar llama.cpp
              </button>
            )}
            {runtime?.state === "ready" && (
              <button className="btn danger" onClick={onUnload}>
                Descargar modelo
              </button>
            )}
            <button className="btn ghost" onClick={() => setShowLogs((v) => !v)}>
              {showLogs ? "Ocultar log" : "Ver log"}
            </button>
          </div>
          {showLogs && (
            <pre className="log">{logs.slice(-40).join("\n") || "(sin logs)"}</pre>
          )}
        </div>

        <div className="model-list">
          {models.map((m) => {
            const loaded = runtime?.state === "ready" && runtime.modelId === m.id;
            const progress = m.progress ?? 0;
            return (
              <div key={m.id} className="model-card">
                <div className="model-info">
                  <div className="model-name">{m.label}</div>
                  <div className="muted small">
                    {m.repo} · ctx {m.context}
                    {m.sizeBytes ? ` · ${(m.sizeBytes / 1e9).toFixed(1)} GB` : ""}
                  </div>
                  {!m.downloaded && progress > 0 && progress < 1 && (
                    <div className="progress">
                      <div style={{ width: `${Math.round(progress * 100)}%` }} />
                    </div>
                  )}
                </div>
                <div className="model-actions">
                  {loaded ? (
                    <span className="pill ok">cargado</span>
                  ) : m.downloaded ? (
                    <button className="btn small" onClick={() => onLoad(m.id)}>
                      Cargar
                    </button>
                  ) : (
                    <button className="btn small" onClick={() => onDownload(m.id)}>
                      Descargar
                    </button>
                  )}
                  {m.downloaded && (
                    <button className="icon-btn" title="Eliminar" onClick={() => onDelete(m.id)}>
                      ×
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        <div className="custom">
          <div className="section-label">Añadir desde HuggingFace</div>
          <div className="row gap">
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
