import { useEffect, useState } from "react";
import { api } from "../api.js";
import type { UserProvider, UserProviderKind, UserProviderModel } from "../types.js";

interface DraftModel {
  id: string;
  label: string;
  vision: boolean;
}

const EMPTY_MODEL: DraftModel = { id: "", label: "", vision: false };

export function MyAIPanel({
  open,
  onClose,
  providers,
  onRefresh,
}: {
  open: boolean;
  onClose: () => void;
  providers: UserProvider[];
  onRefresh: () => Promise<void> | void;
}) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [label, setLabel] = useState("");
  const [kind, setKind] = useState<UserProviderKind>("openai");
  const [baseUrl, setBaseUrl] = useState("http://192.168.1.50:8123/v1");
  const [apiKey, setApiKey] = useState("");
  const [models, setModels] = useState<DraftModel[]>([{ ...EMPTY_MODEL }]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const reset = () => {
    setEditingId(null);
    setLabel("");
    setKind("openai");
    setBaseUrl("http://192.168.1.50:8123/v1");
    setApiKey("");
    setModels([{ ...EMPTY_MODEL }]);
  };

  useEffect(() => {
    if (!open) {
      reset();
      setError(null);
      setNotice(null);
    }
  }, [open]);

  if (!open) return null;

  const startEdit = (provider: UserProvider) => {
    setEditingId(provider.id);
    setLabel(provider.label);
    setKind(provider.kind);
    setBaseUrl(provider.baseUrl);
    setApiKey("");
    setModels(
      provider.models.length
        ? provider.models.map((m) => ({
            id: m.id,
            label: m.label ?? "",
            vision: m.vision === true,
          }))
        : [{ ...EMPTY_MODEL }],
    );
    setError(null);
    setNotice(null);
  };

  const save = async () => {
    setError(null);
    setNotice(null);
    const cleanModels: UserProviderModel[] = models
      .filter((m) => m.id.trim())
      .map((m) => ({
        id: m.id.trim(),
        ...(m.label.trim() ? { label: m.label.trim() } : {}),
        ...(m.vision ? { vision: true } : {}),
      }));
    if (!label.trim()) return setError("Ponle un nombre (p. ej. «Portátil de Ana»).");
    if (!/^https?:\/\/.+/.test(baseUrl.trim())) {
      return setError("La URL debe empezar por http:// o https://");
    }
    if (!cleanModels.length) return setError("Añade al menos un modelo.");
    setBusy(true);
    try {
      if (editingId) {
        await api.updateProvider(editingId, {
          label: label.trim(),
          kind,
          baseUrl: baseUrl.trim(),
          models: cleanModels,
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        });
        setNotice("Proveedor actualizado.");
      } else {
        await api.createProvider({
          label: label.trim(),
          kind,
          baseUrl: baseUrl.trim(),
          apiKey: apiKey.trim() || undefined,
          models: cleanModels,
        });
        setNotice("Proveedor añadido. Ya aparece en el selector de modelos.");
      }
      reset();
      await onRefresh();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (provider: UserProvider) => {
    if (!window.confirm(`¿Eliminar «${provider.label}»?`)) return;
    setError(null);
    try {
      await api.deleteProvider(provider.id);
      if (editingId === provider.id) reset();
      await onRefresh();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const test = async (provider: UserProvider) => {
    setError(null);
    setNotice("Probando…");
    try {
      const res = await api.testProvider(provider.id);
      if (res.ok) {
        setNotice(
          `Responde en ${res.ms ?? "?"} ms${res.models?.length ? ` · modelos: ${res.models.join(", ")}` : ""}`,
        );
      } else {
        setError(res.error ?? "No responde");
      }
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <div className="overlay" onClick={onClose}>
      <div className="drawer" onClick={(e) => e.stopPropagation()}>
        <header className="drawer-head">
          <h2>Mi IA</h2>
          <button className="icon-btn" onClick={onClose}>
            ×
          </button>
        </header>
        <p className="muted small" style={{ margin: 0 }}>
          Añade un endpoint compatible con OpenAI (llama-server, Ollama, LM Studio…)
          que corra en tu PC o en la nube. Solo lo ves y lo usas tú; la inferencia
          ocurre donde esté ese modelo.
        </p>

        {error && (
          <div className="error-banner compact">
            {error}
            <button className="icon-btn" onClick={() => setError(null)}>
              ×
            </button>
          </div>
        )}
        {notice && !error && <div className="notice compact">{notice}</div>}

        {providers.length > 0 && (
          <div className="custom">
            <strong className="small">Mis endpoints</strong>
            {providers.map((provider) => (
              <div className="provider-card" key={provider.id}>
                <div className="row">
                  <div>
                    <div>
                      <strong>{provider.label}</strong>{" "}
                      <span className="pill small">{provider.kind}</span>{" "}
                      <span className={`pill small ${provider.hasKey ? "ok" : ""}`}>
                        {provider.hasKey ? "con clave" : "sin clave"}
                      </span>
                    </div>
                    <div className="muted small mono">{provider.baseUrl}</div>
                    <div className="muted small">
                      {provider.models
                        .map((m) => `${m.label ?? m.id}${m.vision ? " · visión" : ""}`)
                        .join(", ")}
                    </div>
                  </div>
                </div>
                <div className="row gap wrap">
                  <button className="btn small ghost" onClick={() => startEdit(provider)}>
                    Editar
                  </button>
                  <button className="btn small ghost" onClick={() => void test(provider)}>
                    Probar
                  </button>
                  <button className="btn small danger" onClick={() => void remove(provider)}>
                    Eliminar
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="custom">
          <strong className="small">
            {editingId ? "Editar endpoint" : "Añadir endpoint"}
          </strong>
          <div className="row gap wrap" style={{ marginTop: 8 }}>
            <input
              className="input"
              placeholder="Nombre (p. ej. Portátil de Ana)"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
            />
            <select
              className="select compact"
              value={kind}
              onChange={(e) => setKind(e.target.value as UserProviderKind)}
              title="Formato del endpoint"
            >
              <option value="openai">OpenAI compatible</option>
              <option value="anthropic">Anthropic</option>
            </select>
          </div>
          <div className="row gap wrap" style={{ marginTop: 8 }}>
            <input
              className="input"
              placeholder="http://IP:8123/v1"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
            />
            <input
              className="input"
              type="password"
              placeholder={editingId ? "dejar vacío = mantener clave" : "API key (opcional en LAN)"}
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
            />
          </div>

          <div className="model-editor">
            {models.map((model, index) => (
              <div className="model-row" key={index}>
                <input
                  className="input"
                  placeholder="id del modelo (tal cual lo sirve el endpoint)"
                  value={model.id}
                  onChange={(e) => {
                    const next = [...models];
                    next[index] = { ...model, id: e.target.value };
                    setModels(next);
                  }}
                />
                <input
                  className="input"
                  placeholder="etiqueta (opcional)"
                  value={model.label}
                  onChange={(e) => {
                    const next = [...models];
                    next[index] = { ...model, label: e.target.value };
                    setModels(next);
                  }}
                />
                <label className="check" title="El modelo acepta imágenes (visión)">
                  <input
                    type="checkbox"
                    checked={model.vision}
                    onChange={(e) => {
                      const next = [...models];
                      next[index] = { ...model, vision: e.target.checked };
                      setModels(next);
                    }}
                  />
                  visión
                </label>
                <button
                  className="icon-btn"
                  title="Quitar modelo"
                  onClick={() => setModels(models.filter((_, i) => i !== index))}
                >
                  ×
                </button>
              </div>
            ))}
            <button
              className="btn small ghost"
              onClick={() => setModels([...models, { ...EMPTY_MODEL }])}
            >
              + Otro modelo
            </button>
          </div>

          <div className="row gap wrap" style={{ marginTop: 10 }}>
            <button className="btn primary" disabled={busy} onClick={() => void save()}>
              {busy ? "Guardando…" : editingId ? "Guardar cambios" : "Añadir provider"}
            </button>
            {editingId && (
              <button className="btn ghost" onClick={reset}>
                Cancelar
              </button>
            )}
          </div>
        </div>

        <p className="muted small" style={{ margin: 0 }}>
          En el PC que presta el modelo: arranca <code>llama-server</code> con
          <code> --host 0.0.0.0 --port 8123 --api-key TU_CLAVE</code> y abre el
          puerto solo en la red privada. Marca «visión» si cargaste un modelo VL
          con <code>--mmproj</code>: así podrá leer imágenes y PDFs escaneados.
        </p>
      </div>
    </div>
  );
}
