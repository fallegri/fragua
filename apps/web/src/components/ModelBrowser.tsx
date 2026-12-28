import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api.js";
import type { BrowseEntry, BrowseResult } from "../types.js";

function formatSize(bytes?: number): string {
  if (bytes === undefined) return "";
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(0)} MB`;
  if (bytes >= 1e3) return `${(bytes / 1e3).toFixed(0)} KB`;
  return `${bytes} B`;
}

export function ModelBrowser({
  open,
  title,
  initialPath,
  onClose,
  onPick,
}: {
  open: boolean;
  title: string;
  initialPath?: string;
  onClose: () => void;
  onPick: (path: string) => void;
}) {
  const [data, setData] = useState<BrowseResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const requestRef = useRef(0);

  const load = useCallback(async (target?: string, allowFallback = false) => {
    const id = ++requestRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await api.browseModels(target);
      if (id !== requestRef.current) return;
      setData(res);
      setFilter("");
    } catch (err) {
      if (id !== requestRef.current) return;
      const message = (err as Error).message;
      if (allowFallback && target) {
        // La ruta recordada puede no existir: abrir Inicio y avisar.
        try {
          const homeRes = await api.browseModels();
          if (id !== requestRef.current) return;
          setData(homeRes);
          setError(`No se pudo abrir ${target}: ${message}`);
        } catch (fallbackErr) {
          if (id !== requestRef.current) return;
          setError((fallbackErr as Error).message);
        }
      } else {
        setError(message);
      }
    } finally {
      if (id === requestRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) {
      requestRef.current++;
      setData(null);
      setError(null);
      setFilter("");
      setLoading(false);
      return;
    }
    void load(initialPath?.trim() || undefined, true);
  }, [open, initialPath, load]);

  if (!open) return null;

  const entries = (data?.entries ?? []).filter((entry) =>
    entry.name.toLowerCase().includes(filter.trim().toLowerCase()),
  );

  const openEntry = (entry: BrowseEntry) => {
    if (entry.type === "dir") void load(entry.path);
    else onPick(entry.path);
  };

  return (
    <div className="overlay browser-overlay" onClick={onClose}>
      <div className="browser-card" onClick={(e) => e.stopPropagation()}>
        <header className="drawer-head">
          <h2>{title}</h2>
          <button className="icon-btn" onClick={onClose} title="Cerrar">
            ×
          </button>
        </header>
        <div className="row gap wrap">
          <button
            className="btn small"
            disabled={!data?.parent || loading}
            onClick={() => data?.parent && void load(data.parent)}
          >
            ↑ Subir
          </button>
          <div className="browser-path mono ellipsis" title={data?.path ?? ""}>
            {data?.path ?? "…"}
          </div>
        </div>
        <div className="row gap wrap">
          <select
            className="select compact browser-shortcuts"
            value=""
            disabled={!data || loading}
            onChange={(e) => {
              if (e.target.value) void load(e.target.value);
            }}
            title="Unidades y accesos rápidos"
          >
            <option value="">Ir a…</option>
            {data && data.roots.length > 0 && (
              <optgroup label="Unidades">
                {data.roots.map((root) => (
                  <option key={`root:${root.path}`} value={root.path}>
                    {root.label}
                  </option>
                ))}
              </optgroup>
            )}
            {data && data.quick.length > 0 && (
              <optgroup label="Accesos rápidos">
                {data.quick.map((item) => (
                  <option key={`quick:${item.path}`} value={item.path}>
                    {item.label}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
          <input
            className="input"
            placeholder="Filtrar por nombre…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        </div>
        {error && <div className="error-text small">{error}</div>}
        <div className="browser-list">
          {loading && <div className="muted small">Cargando…</div>}
          {!loading && data && entries.length === 0 && (
            <div className="muted small">
              {filter.trim()
                ? "Sin coincidencias en esta carpeta."
                : "No hay carpetas ni archivos .gguf en esta carpeta."}
            </div>
          )}
          {!loading &&
            entries.map((entry) =>
              entry.type === "dir" ? (
                <button
                  key={entry.path}
                  className="browser-entry dir"
                  onClick={() => void load(entry.path)}
                >
                  <span className="browser-icon">📁</span>
                  <span className="ellipsis">{entry.name}</span>
                </button>
              ) : (
                <div
                  key={entry.path}
                  className="browser-entry file"
                  onDoubleClick={() => openEntry(entry)}
                >
                  <span className="browser-icon">📄</span>
                  <span className="ellipsis browser-file-name" title={entry.path}>
                    {entry.name}
                  </span>
                  <span className="muted small browser-size">
                    {formatSize(entry.sizeBytes)}
                  </span>
                  <button
                    className="btn small primary"
                    onClick={() => openEntry(entry)}
                  >
                    Elegir
                  </button>
                </div>
              ),
            )}
        </div>
        <p className="muted small">
          Solo se listan carpetas y archivos <code>.gguf</code> del equipo donde corre
          Fragua. El archivo se usa en su sitio: no se copia ni se mueve.
        </p>
      </div>
    </div>
  );
}
