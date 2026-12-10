import { useCallback, useEffect, useRef, useState } from "react";
import { api, streamChat } from "./api.js";
import { Chat } from "./components/Chat.js";
import { ModelsPanel } from "./components/ModelsPanel.js";
import { Sidebar } from "./components/Sidebar.js";
import type {
  AgentEvent,
  ChatMessage,
  Info,
  Item,
  LocalModel,
  Mode,
  ModelInfo,
  RuntimeEvent,
  RuntimeStatus,
  Session,
  ToolCall,
} from "./types.js";

export default function App() {
  const [info, setInfo] = useState<Info | null>(null);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [current, setCurrent] = useState<Session | null>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [allModels, setAllModels] = useState<ModelInfo[]>([]);
  const [localModels, setLocalModels] = useState<LocalModel[]>([]);
  const [runtime, setRuntime] = useState<RuntimeStatus | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  const [streaming, setStreaming] = useState(false);
  const [runId, setRunId] = useState<string | null>(null);
  const [approval, setApproval] = useState<{
    approvalId: string;
    call: ToolCall;
    title: string;
  } | null>(null);
  const [showModels, setShowModels] = useState(false);
  const [mode, setMode] = useState<Mode>("build");
  const [model, setModel] = useState("");
  const [input, setInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [panelError, setPanelError] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const refreshSessions = useCallback(async () => {
    const { sessions: list } = await api.sessions();
    setSessions(list);
  }, []);

  const refreshModels = useCallback(async () => {
    const [res, next] = await Promise.all([api.models(), api.info()]);
    setAllModels(res.models);
    setLocalModels(res.local);
    setRuntime(res.runtime);
    setInfo(next);
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        const [i, m, s] = await Promise.all([api.info(), api.models(), api.sessions()]);
        setInfo(i);
        setRuntime(i.runtime);
        setModel(i.defaultModel);
        setAllModels(m.models);
        setLocalModels(m.local);
        setSessions(s.sessions);
      } catch (err) {
        setError((err as Error).message);
      }
    })();
  }, []);

  useEffect(() => {
    const source = new EventSource("/api/models/events");
    source.onmessage = (message) => {
      let event: RuntimeEvent;
      try {
        event = JSON.parse(message.data) as RuntimeEvent;
      } catch {
        return;
      }
      if (event.type === "status") {
        setRuntime(event.status);
        void refreshModels();
      } else if (event.type === "model") {
        setLocalModels((prev) => {
          const idx = prev.findIndex((m) => m.id === event.model.id);
          if (idx < 0) return [...prev, event.model];
          const next = [...prev];
          next[idx] = { ...next[idx], ...event.model };
          return next;
        });
      } else {
        setLogs((prev) => [...prev.slice(-199), event.line]);
      }
    };
    return () => source.close();
  }, [refreshModels]);

  const openSession = useCallback(async (id: string) => {
    const { session, messages } = await api.getSession(id);
    setCurrent(session);
    setMode(session.mode);
    setModel(session.model);
    setItems(toItems(messages));
  }, []);

  const newSession = useCallback(async () => {
    const { session } = await api.createSession(model || info?.defaultModel || "", mode);
    setSessions((prev) => [session, ...prev]);
    setCurrent(session);
    setItems([]);
    setError(null);
  }, [model, mode, info]);

  const send = useCallback(async () => {
    const text = input.trim();
    if (!text || streaming) return;
    setInput("");
    setError(null);

    let session = current;
    if (!session) {
      try {
        const res = await api.createSession(model, mode);
        session = res.session;
        setCurrent(session);
        setSessions((prev) => [res.session, ...prev]);
        setItems([]);
      } catch (err) {
        setError((err as Error).message);
        return;
      }
    }

    setItems((prev) => [...prev, { kind: "user", text }]);
    setStreaming(true);

    const onEvent = (event: AgentEvent) => {
      switch (event.type) {
        case "run_start":
          setRunId(event.runId);
          break;
        case "text":
          setItems((prev) => {
            const last = prev[prev.length - 1];
            if (last?.kind === "assistant") {
              return [...prev.slice(0, -1), { ...last, text: last.text + event.delta }];
            }
            return [...prev, { kind: "assistant", text: event.delta }];
          });
          break;
        case "assistant":
          break;
        case "tool_start":
          setItems((prev) => [
            ...prev,
            {
              kind: "tool",
              call: event.call,
              title: event.title,
              status: "running",
            },
          ]);
          break;
        case "tool_end":
          setItems((prev) => patchTool(prev, event.call.id, {
            content: event.content,
            isError: event.isError,
            data: event.data,
            status: "done",
          }));
          break;
        case "approval":
          setApproval({
            approvalId: event.approvalId,
            call: event.call,
            title: event.title,
          });
          break;
        case "error":
          setItems((prev) => [...prev, { kind: "error", message: event.message }]);
          break;
        case "done":
          break;
      }
    };

    try {
      await streamChat(session.id, { text, model: session.model, mode }, onEvent);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setStreaming(false);
      setRunId(null);
      setApproval(null);
      void refreshSessions();
    }
  }, [input, streaming, current, model, mode, refreshSessions]);

  const respond = async (approved: boolean) => {
    if (!approval || !runId) return;
    try {
      await api.approve(runId, approval.approvalId, approved);
    } catch (err) {
      setError((err as Error).message);
    }
    setApproval(null);
  };

  const cancel = async () => {
    if (runId) await api.cancel(runId).catch(() => undefined);
  };

  const changeMode = async (next: Mode) => {
    setMode(next);
    if (current) {
      const { session } = await api.patchSession(current.id, { mode: next });
      setCurrent(session);
    }
  };

  const changeModel = async (ref: string) => {
    setModel(ref);
    if (current) {
      const { session } = await api.patchSession(current.id, { model: ref });
      setCurrent(session);
    }
  };

  const deleteSession = async (id: string) => {
    await api.deleteSession(id);
    setSessions((prev) => prev.filter((s) => s.id !== id));
    if (current?.id === id) {
      setCurrent(null);
      setItems([]);
    }
  };

  const editWorkspace = async () => {
    const value = window.prompt("Workspace (ruta absoluta)", info?.workspace ?? "");
    if (!value) return;
    await api.patchConfig({ workspace: value });
    const next = await api.info();
    setInfo(next);
    setError(null);
  };

  const toggleAutoApprove = async () => {
    const value = !(info?.autoApprove ?? false);
    await api.patchConfig({ autoApprove: value });
    const next = await api.info();
    setInfo(next);
  };

  const importModel = async (filePath: string) => {
    setPanelError(null);
    try {
      await api.importModel(filePath);
      await refreshModels();
    } catch (err) {
      setPanelError((err as Error).message);
    }
  };

  const installBinary = async (backend: "auto" | "cuda" | "vulkan" | "cpu") => {
    setPanelError(null);
    try {
      await api.installBinary(backend);
    } catch (err) {
      setPanelError((err as Error).message);
    }
  };

  const loadModel = async (id: string) => {
    setPanelError(null);
    try {
      await api.loadModel(id);
      setShowModels(false);
    } catch (err) {
      setPanelError((err as Error).message);
    }
  };

  const providers = groupByProvider(allModels);

  return (
    <div className="app">
      <Sidebar
        sessions={sessions}
        currentId={current?.id}
        workspace={info?.workspace ?? ""}
        autoApprove={info?.autoApprove ?? false}
        onNew={() => void newSession()}
        onSelect={(id) => void openSession(id)}
        onDelete={(id) => void deleteSession(id)}
        onOpenModels={() => setShowModels(true)}
        onEditWorkspace={() => void editWorkspace()}
        onToggleAutoApprove={() => void toggleAutoApprove()}
      />

      <main className="main">
        <header className="topbar">
          <div className="title">
            {current ? current.title : "Nueva sesión"}
            {runtime?.state === "ready" && (
              <span className="pill ok small">local: {runtime.modelId}</span>
            )}
          </div>

          <div className="controls">
            <div className="segmented">
              <button
                className={mode === "plan" ? "active" : ""}
                onClick={() => void changeMode("plan")}
              >
                Plan
              </button>
              <button
                className={mode === "build" ? "active" : ""}
                onClick={() => void changeMode("build")}
              >
                Build
              </button>
            </div>

            <select
              className="select"
              value={model}
              onChange={(e) => void changeModel(e.target.value)}
            >
              {!allModels.some((m) => m.ref === model) && (
                <option value={model}>{model || "(sin modelo)"}</option>
              )}
              {Object.entries(providers).map(([provider, models]) => (
                <optgroup key={provider} label={provider}>
                  {models.map((m) => (
                    <option key={m.ref} value={m.ref}>
                      {m.label}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </div>
        </header>

        {allModels.length === 0 && (
          <div className="notice">
            Sin modelos disponibles: añade una API key en{" "}
            <code>%APPDATA%\codeAI\config.json</code> o carga un modelo local en{" "}
            <strong>Modelos locales</strong>.
          </div>
        )}

        <section className="scroll">
          <Chat items={items} streaming={streaming} workspace={info?.workspace ?? ""} />
        </section>

        {approval && (
          <div className="approval">
            <div className="approval-body">
              <div>
                <strong>Permiso requerido:</strong> {approval.title}
              </div>
              <pre className="approval-args">
                {JSON.stringify(approval.call.args, null, 2).slice(0, 600)}
              </pre>
            </div>
            <div className="row gap">
              <button className="btn danger" onClick={() => void respond(false)}>
                Rechazar
              </button>
              <button className="btn primary" onClick={() => void respond(true)}>
                Aprobar
              </button>
            </div>
          </div>
        )}

        {error && (
          <div className="error-banner">
            {error}
            <button className="icon-btn" onClick={() => setError(null)}>
              ×
            </button>
          </div>
        )}

        <footer className="composer">
          <textarea
            ref={inputRef}
            rows={1}
            className="textarea"
            placeholder="Pide algo… (Enter envía, Shift+Enter salto de línea)"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void send();
              }
            }}
            disabled={streaming}
          />
          {streaming ? (
            <button className="btn danger" onClick={() => void cancel()}>
              Cancelar
            </button>
          ) : (
            <button className="btn primary" disabled={!input.trim()} onClick={() => void send()}>
              Enviar
            </button>
          )}
        </footer>
      </main>

      <ModelsPanel
        open={showModels}
        onClose={() => setShowModels(false)}
        models={localModels}
        runtime={runtime}
        binary={info?.binary ?? null}
        logs={logs}
        error={panelError}
        onDismissError={() => setPanelError(null)}
        onDownload={(id) => {
          setPanelError(null);
          void api.downloadModel(id).catch((err) => setPanelError((err as Error).message));
        }}
        onLoad={(id) => void loadModel(id)}
        onUnload={() => void api.unloadModel()}
        onDelete={(id) => {
          void api.deleteModel(id);
          void refreshModels();
        }}
        onCustom={(repo) => {
          setPanelError(null);
          void api
            .customModel(repo)
            .then(() => refreshModels())
            .catch((err) => setPanelError((err as Error).message));
        }}
        onImport={(path) => void importModel(path)}
        onInstall={(backend) => void installBinary(backend)}
      />
    </div>
  );
}

function patchTool(
  items: Item[],
  callId: string,
  patch: Partial<Extract<Item, { kind: "tool" }>>,
): Item[] {
  const next = [...items];
  for (let i = next.length - 1; i >= 0; i--) {
    const item = next[i];
    if (item?.kind === "tool" && item.call.id === callId) {
      next[i] = { ...item, ...patch };
      return next;
    }
  }
  return next;
}

function groupByProvider(models: ModelInfo[]): Record<string, ModelInfo[]> {
  const groups: Record<string, ModelInfo[]> = {};
  for (const model of models) {
    const key = model.local ? "local" : model.provider;
    (groups[key] ??= []).push(model);
  }
  return groups;
}

function toItems(messages: ChatMessage[]): Item[] {
  const items: Item[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      items.push({ kind: "user", text: message.text });
    } else if (message.role === "assistant") {
      if (message.text?.trim()) items.push({ kind: "assistant", text: message.text });
      for (const call of message.toolCalls ?? []) {
        items.push({ kind: "tool", call, title: call.name, status: "running" });
      }
    } else {
      for (const result of message.results) {
        const patched = patchTool(items, result.id, {
          content: result.content,
          isError: result.isError,
          status: "done",
        });
        items.length = 0;
        items.push(...patched);
      }
    }
  }
  return items;
}
