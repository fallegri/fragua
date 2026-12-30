import { useCallback, useEffect, useRef, useState } from "react";
import { api, streamChat } from "./api.js";
import { classifyAgentError } from "./errors.js";
import { AuthScreen } from "./components/AuthScreen.js";
import { Chat } from "./components/Chat.js";
import { ClaimsPanel } from "./components/ClaimsPanel.js";
import { MembersPanel } from "./components/MembersPanel.js";
import { MergeQueuePanel } from "./components/MergeQueuePanel.js";
import { RolesPanel } from "./components/RolesPanel.js";
import { SprintPanel } from "./components/SprintPanel.js";
import { ModelsPanel } from "./components/ModelsPanel.js";
import { MyAIPanel } from "./components/MyAIPanel.js";
import { Sidebar } from "./components/Sidebar.js";
import type {
  AgentEvent,
  AuthState,
  ChatAttachment,
  ChatMessage,
  ConfigPatch,
  GpuUsage,
  HardwareReport,
  HelperConfig,
  HelperConfigPatch,
  Info,
  Item,
  LlamaInstallState,
  LlamaUpdateInfo,
  LocalModel,
  Mode,
  ModelInfo,
  Project,
  ProjectMember,
  ProjectRole,
  QueueSnapshot,
  RuntimeEvent,
  RuntimeStatus,
  Session,
  ToolCall,
  UserProvider,
} from "./types.js";

export default function App() {
  const [info, setInfo] = useState<Info | null>(null);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [current, setCurrent] = useState<Session | null>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [allModels, setAllModels] = useState<ModelInfo[]>([]);
  const [localModels, setLocalModels] = useState<LocalModel[]>([]);
  const [runtime, setRuntime] = useState<RuntimeStatus | null>(null);
  const [helper, setHelper] = useState<RuntimeStatus | null>(null);
  const [helperConfig, setHelperConfig] = useState<HelperConfig | null>(null);
  const [llamaUpdate, setLlamaUpdate] = useState<LlamaUpdateInfo | null>(null);
  const [llamaInstall, setLlamaInstall] = useState<LlamaInstallState | null>(null);
  const [queue, setQueue] = useState<QueueSnapshot | null>(null);
  const [gpuUsage, setGpuUsage] = useState<GpuUsage | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  const [helperLogs, setHelperLogs] = useState<string[]>([]);
  const [streaming, setStreaming] = useState(false);
  const [sharedRunning, setSharedRunning] = useState(false);
  const [runId, setRunId] = useState<string | null>(null);
  const [approval, setApproval] = useState<{
    approvalId: string;
    call: ToolCall;
    title: string;
  } | null>(null);
  const [showModels, setShowModels] = useState(false);
  const [showMyAI, setShowMyAI] = useState(false);
  const [myProviders, setMyProviders] = useState<UserProvider[]>([]);
  const [mode, setMode] = useState<Mode>("build");
  const [model, setModel] = useState("");
  const [input, setInput] = useState("");
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [panelError, setPanelError] = useState<string | null>(null);
  const [connectionLost, setConnectionLost] = useState(false);
  const [hardware, setHardware] = useState<HardwareReport | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [anon, setAnon] = useState(false);
  const [projects, setProjects] = useState<Project[]>([]);
  const [project, setProject] = useState<Project | null>(null);
  const [members, setMembers] = useState<ProjectMember[]>([]);
  const [showMembers, setShowMembers] = useState(false);
  const [showClaims, setShowClaims] = useState(false);
  const [showMerges, setShowMerges] = useState(false);
  const [showRoles, setShowRoles] = useState(false);
  const [showSprints, setShowSprints] = useState(false);
  const [openingReview, setOpeningReview] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const currentIdRef = useRef<string | null>(null);
  const streamingRef = useRef(false);
  const lastServerSigRef = useRef("");
  const sessionsFetchSeqRef = useRef(0);
  const currentSetSeqRef = useRef(0);
  const patchInFlightRef = useRef(0);

  /** Pinta los mensajes del servidor si cambiaron (evita repintados inútiles). */
  const applyServerMessages = useCallback((messages: ChatMessage[]) => {
    const next = toItems(messages);
    const sig = JSON.stringify(next);
    if (sig === lastServerSigRef.current) return;
    lastServerSigRef.current = sig;
    // Los avisos de error de la UI no se persisten: mantenemos los visibles.
    setItems((prev) => {
      const errors = prev.filter((item) => item.kind === "error");
      return errors.length ? [...next, ...errors] : next;
    });
  }, []);

  const refreshSessions = useCallback(async () => {
    const seq = ++sessionsFetchSeqRef.current;
    const { sessions: list } = await api.sessions();
    setSessions(list);
    const cur = currentIdRef.current;
    // Solo limpiamos si el chat ya existía cuando arrancó esta petición: así una
    // respuesta vieja de fondo no borra una sesión recién creada.
    if (cur && seq > currentSetSeqRef.current && !list.some((s) => s.id === cur)) {
      // La sesión se borró o perdimos acceso al proyecto: no dejar un chat huérfano.
      currentIdRef.current = null;
      lastServerSigRef.current = "";
      setCurrent(null);
      setItems([]);
      setSharedRunning(false);
    }
  }, []);

  /** Relee la sesión abierta: mensajes nuevos de otro miembro y si hay un run activo. */
  const refreshCurrentSession = useCallback(
    async (id: string) => {
      try {
        const res = await api.getSession(id);
        if (currentIdRef.current !== id || streamingRef.current) return;
        applyServerMessages(res.messages);
        setSharedRunning(Boolean(res.running));
        // El modo plan/build es del chat compartido: si otro miembro lo cambia,
        // lo reflejamos (salvo que tengamos un PATCH propio en vuelo).
        if (patchInFlightRef.current === 0) {
          setMode((prev) => (prev === res.session.mode ? prev : res.session.mode));
        }
        setCurrent((prev) => {
          if (!prev || prev.id !== id) return prev;
          return sameSession(prev, res.session) ? prev : res.session;
        });
      } catch {
        // Sesión eliminada o sin acceso: el refresco de la lista lo resolverá.
      }
    },
    [applyServerMessages],
  );

  const refreshModels = useCallback(async () => {
    const [res, next] = await Promise.all([api.models(), api.info()]);
    setAllModels(res.models);
    setLocalModels(res.local);
    setRuntime(res.runtime);
    setHelper(res.helper);
    setHelperConfig(res.helperConfig);
    setLlamaUpdate(res.llamaUpdate ?? next.llamaUpdate ?? null);
    setLlamaInstall(res.llamaInstall ?? next.llamaInstall ?? null);
    setQueue(res.queue ?? next.queue ?? null);
    setInfo(next);
  }, []);

  const refreshMyAI = useCallback(async () => {
    const [res] = await Promise.all([api.myProviders(), refreshModels()]);
    setMyProviders(res.providers);
  }, [refreshModels]);

  const active = Boolean(auth?.user) || anon;
  const serverRole = auth?.user?.serverRole ?? null;
  // La configuración del servidor (workspace, autoApprove, modelos) es solo del owner.
  const canAdmin = anon || serverRole === "owner";
  // La gestión de modelos (principal y ayudante) es de owner/admin del servidor.
  const canManageModels = anon || serverRole === "owner" || serverRole === "admin";

  const loadProjects = useCallback(async (silent = false) => {
    try {
      const { projects: list } = await api.projects();
      setProjects(list);
      setProject((prev) => {
        if (prev && list.some((p) => p.id === prev.id)) return prev;
        return list[0] ?? null;
      });
    } catch (err) {
      if (!silent) setError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        setAuth(await api.me());
      } catch (err) {
        setError((err as Error).message);
      }
    })();
  }, []);

  // La cookie de sesión caducó o se invalidó en el servidor: volver al acceso.
  useEffect(() => {
    const onUnauthorized = () => {
      setAnon(false);
      setAuth((prev) => (prev?.user ? { ...prev, user: null } : prev));
      setConnectionLost(false);
      setError("Tu sesión ha caducado o se cerró en el servidor. Inicia sesión de nuevo.");
    };
    window.addEventListener("fragua:unauthorized", onUnauthorized);
    return () => window.removeEventListener("fragua:unauthorized", onUnauthorized);
  }, []);

  useEffect(() => {
    if (!active) return;
    void (async () => {
      try {
        const [i, m, s, prov] = await Promise.all([
          api.info(),
          api.models(),
          api.sessions(),
          api.myProviders(),
        ]);
        setInfo(i);
        setRuntime(i.runtime);
        setHelper(i.helper);
        setHelperConfig(i.helperConfig);
        setLlamaUpdate(m.llamaUpdate ?? i.llamaUpdate ?? null);
        setLlamaInstall(m.llamaInstall ?? i.llamaInstall ?? null);
        setQueue(m.queue ?? i.queue ?? null);
        setModel((prev) => prev || i.defaultModel);
        setAllModels(m.models);
        setLocalModels(m.local);
        setHelper(m.helper ?? i.helper);
        setHelperConfig(m.helperConfig ?? i.helperConfig);
        setSessions(s.sessions);
        setMyProviders(prov.providers);
        await loadProjects();
      } catch (err) {
        setError((err as Error).message);
      }
    })();
  }, [active, loadProjects]);

  useEffect(() => {
    if (!active) return;
    const source = new EventSource("/api/models/events");
    source.onopen = () => setConnectionLost(false);
    source.onerror = () => setConnectionLost(true);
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
      } else if (event.type === "helper_status") {
        setHelper(event.status);
        void refreshModels();
      } else if (event.type === "model") {
        setLocalModels((prev) => {
          const idx = prev.findIndex((m) => m.id === event.model.id);
          if (idx < 0) return [...prev, event.model];
          const next = [...prev];
          // Algunos campos (error, progress) se omiten al serializar `undefined`,
          // así que reemplazamos la tarjeta entera para que no queden obsoletos.
          next[idx] = event.model;
          return next;
        });
      } else if (event.type === "helper_log") {
        setHelperLogs((prev) => [...prev.slice(-199), event.line]);
      } else if (event.type === "llama_update") {
        setLlamaUpdate(event.update);
      } else if (event.type === "llama_install") {
        setLlamaInstall(event.install);
      } else if (event.type === "queue") {
        setQueue(event.queue);
      } else {
        setLogs((prev) => [...prev.slice(-199), event.line]);
      }
    };
    return () => source.close();
  }, [active, refreshModels]);

  // Uso de GPU para el dashboard mientras el panel de modelos está abierto.
  useEffect(() => {
    if (!active || !showModels) return;
    let cancelled = false;
    const tick = async () => {
      try {
        const res = await api.gpu();
        if (!cancelled) setGpuUsage(res.usage);
      } catch {
        if (!cancelled) setGpuUsage(null);
      }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), 4000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [active, showModels]);

  useEffect(() => {
    if (!project) {
      setMembers([]);
      return;
    }
    void (async () => {
      try {
        const res = await api.getProject(project.id);
        setMembers(res.members);
        setProject((prev) =>
          prev && prev.id === res.project.id ? { ...prev, role: res.role ?? undefined } : prev,
        );
      } catch (err) {
        setError((err as Error).message);
      }
    })();
  }, [project?.id]);

  useEffect(() => {
    currentIdRef.current = current?.id ?? null;
  }, [current?.id]);

  // Refresco de proyectos y sesiones: al añadir un miembro al proyecto o al
  // crear un chat nuevo, el resto lo ve sin recargar la página.
  useEffect(() => {
    if (!active) return;
    const tick = () => {
      if (document.visibilityState === "hidden") return;
      void refreshSessions().catch(() => undefined);
      void loadProjects(true);
    };
    const timer = window.setInterval(tick, 5000);
    const onVisibility = () => {
      if (document.visibilityState === "visible") tick();
    };
    window.addEventListener("focus", tick);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", tick);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [active, refreshSessions, loadProjects]);

  // Chat compartido en vivo: mientras no ejecutamos nosotros, releemos la
  // sesión abierta para ver mensajes/ejecuciones de otros miembros.
  useEffect(() => {
    if (!active || !current?.id || !current.projectId || streaming) return;
    const id = current.id;
    const timer = window.setInterval(() => {
      if (streamingRef.current || currentIdRef.current !== id) return;
      void refreshCurrentSession(id);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [active, current?.id, streaming, refreshCurrentSession]);

  /** Un modelo personal del dueño puede no existir para otro miembro. */
  const pickModelForSession = useCallback(
    (sessionModel: string) => {
      if (allModels.some((m) => m.ref === sessionModel)) return sessionModel;
      if (model && allModels.some((m) => m.ref === model)) return model;
      if (info?.defaultModel && allModels.some((m) => m.ref === info.defaultModel)) {
        return info.defaultModel;
      }
      return allModels[0]?.ref ?? sessionModel;
    },
    [allModels, model, info?.defaultModel],
  );

  const openSession = useCallback(async (id: string) => {
    const { session, messages, running } = await api.getSession(id);
    const initial = toItems(messages);
    currentIdRef.current = session.id;
    currentSetSeqRef.current = sessionsFetchSeqRef.current;
    lastServerSigRef.current = JSON.stringify(initial);
    setCurrent(session);
    setMode(session.mode);
    setModel(pickModelForSession(session.model));
    setItems(initial);
    setSharedRunning(Boolean(running) && !streamingRef.current);
    setAttachments([]);
    if (session.projectId) {
      setProject((prev) =>
        prev?.id === session.projectId
          ? prev
          : (projects.find((p) => p.id === session.projectId) ?? prev),
      );
    }
  }, [projects, pickModelForSession, applyServerMessages]);

  /** Crea la sesión actual si aún no existe (al enviar o al adjuntar). */
  const ensureSession = useCallback(async (): Promise<Session | null> => {
    if (current) return current;
    try {
      const res = await api.createSession(
        model || info?.defaultModel || "",
        mode,
        project?.id,
      );
      currentIdRef.current = res.session.id;
      currentSetSeqRef.current = sessionsFetchSeqRef.current;
      lastServerSigRef.current = "";
      setCurrent(res.session);
      setSessions((prev) => [res.session, ...prev]);
      setItems([]);
      setSharedRunning(false);
      return res.session;
    } catch (err) {
      setError((err as Error).message);
      return null;
    }
  }, [current, model, mode, info, project?.id]);

  const newSession = useCallback(async () => {
    const { session } = await api.createSession(
      model || info?.defaultModel || "",
      mode,
      project?.id,
    );
    currentIdRef.current = session.id;
    currentSetSeqRef.current = sessionsFetchSeqRef.current;
    lastServerSigRef.current = "";
    setSessions((prev) => [session, ...prev]);
    setCurrent(session);
    setItems([]);
    setSharedRunning(false);
    setAttachments([]);
    setError(null);
  }, [model, mode, info, project?.id]);

  const send = useCallback(async () => {
    const text = input.trim();
    const files = attachments;
    if ((!text && !files.length) || streaming || sharedRunning) return;
    setInput("");
    setError(null);

    const session = await ensureSession();
    if (!session) return;

    setItems((prev) => [
      ...prev.filter((item) => item.kind !== "error"),
      { kind: "user", text, ...(files.length ? { attachments: files } : {}) },
    ]);
    setAttachments([]);
    streamingRef.current = true;
    setStreaming(true);
    setSharedRunning(false);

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
          setItems((prev) => [
            ...prev,
            { kind: "error", message: classifyAgentError(event.message) },
          ]);
          break;
        case "attempt":
          setItems((prev) => [
            ...prev,
            {
              kind: "attempt",
              attempt: event.attempt,
              maxLocalAttempts: event.maxLocalAttempts,
              modelRef: event.modelRef,
              phase: event.phase,
            },
          ]);
          break;
        case "verify_start":
          setItems((prev) => [
            ...prev,
            {
              kind: "verify",
              attempt: event.attempt,
              checks: event.checks,
              status: "running",
            },
          ]);
          break;
        case "verify_end":
          setItems((prev) => {
            const idx = findLastIndex(
              prev,
              (item) => item.kind === "verify" && item.attempt === event.attempt,
            );
            if (idx < 0) {
              return [
                ...prev,
                {
                  kind: "verify",
                  attempt: event.attempt,
                  checks: [],
                  status: "done",
                  ok: event.ok,
                  skipped: event.skipped,
                  reason: event.reason,
                  output: event.output,
                },
              ];
            }
            const next = [...prev];
            const current = next[idx] as Extract<Item, { kind: "verify" }>;
            next[idx] = {
              ...current,
              status: "done",
              ok: event.ok,
              skipped: event.skipped,
              reason: event.reason,
              output: event.output,
            };
            return next;
          });
          break;
        case "escalation":
          setItems((prev) => [
            ...prev,
            {
              kind: "escalation",
              reason: event.reason,
              localAttempts: event.localAttempts,
              fromModel: event.fromModel,
              toModel: event.toModel,
              message: event.message,
            },
          ]);
          break;
        case "skill_saved":
          setItems((prev) => [
            ...prev,
            { kind: "skill", path: event.path, name: event.name },
          ]);
          break;
        case "queue":
          setQueue((prev) => applyRunQueue(prev, event));
          setItems((prev) => {
            const idx = findLastIndex(prev, (item) => item.kind === "queue");
            const nextItem: Extract<Item, { kind: "queue" }> = {
              kind: "queue",
              state: event.state,
              lane: event.lane,
              position: event.position,
              active: event.active,
              limit: event.limit,
              message: event.message,
            };
            if (idx < 0) return event.state === "left" ? prev : [...prev, nextItem];
            const next = [...prev];
            next[idx] = nextItem;
            return next;
          });
          break;
        case "done":
          break;
      }
    };

    try {
      await streamChat(
        session.id,
        {
          text,
          model: model || session.model,
          mode,
          ...(files.length
            ? { attachments: files.map((f) => ({ name: f.name, path: f.path })) }
            : {}),
        },
        onEvent,
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      streamingRef.current = false;
      setStreaming(false);
      setRunId(null);
      setApproval(null);
      void refreshSessions().catch(() => undefined);
      void refreshCurrentSession(session.id);
    }
  }, [
    input,
    attachments,
    streaming,
    sharedRunning,
    ensureSession,
    mode,
    model,
    refreshSessions,
    refreshCurrentSession,
  ]);

  const attachFiles = async (list: FileList | null) => {
    if (!list?.length || uploading || streaming) return;
    setError(null);
    setUploading(true);
    try {
      const session = await ensureSession();
      if (!session) return;
      const { attachments: uploaded } = await api.uploadAttachments(
        session.id,
        Array.from(list),
      );
      const vision = allModels.find((m) => m.ref === model)?.vision === true;
      const accepted: ChatAttachment[] = [];
      const rejected: string[] = [];
      for (const attachment of uploaded) {
        const needsVision =
          attachment.kind === "image" ||
          (attachment.kind === "pdf" && !attachment.preview?.trim());
        if (needsVision && !vision) {
          rejected.push(attachment.name);
          continue;
        }
        accepted.push(attachment);
      }
      if (rejected.length) {
        setError(
          `${rejected.join(", ")}: ese archivo necesita un modelo con visión. ` +
            `Elige el modelo VL en el selector (marcado «visión» en Mi IA).`,
        );
      }
      const merged = [...attachments, ...accepted];
      if (merged.length > 5) {
        setError("máximo 5 adjuntos por mensaje");
      }
      setAttachments(merged.slice(0, 5));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const removeAttachment = (target: ChatAttachment) => {
    setAttachments((prev) => prev.filter((a) => a.path !== target.path));
  };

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
    if (!current) return;
    patchInFlightRef.current++;
    try {
      const { session } = await api.patchSession(current.id, { mode: next });
      setCurrent(session);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      patchInFlightRef.current--;
    }
  };

  const changeModel = async (ref: string) => {
    setModel(ref);
    if (!current) return;
    patchInFlightRef.current++;
    try {
      const { session } = await api.patchSession(current.id, { model: ref });
      setCurrent(session);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      patchInFlightRef.current--;
    }
  };

  const deleteSession = async (id: string) => {
    try {
      await api.deleteSession(id);
    } catch (err) {
      setError((err as Error).message);
      return;
    }
    setSessions((prev) => prev.filter((s) => s.id !== id));
    if (current?.id === id) {
      currentIdRef.current = null;
      lastServerSigRef.current = "";
      setCurrent(null);
      setItems([]);
      setSharedRunning(false);
      setAttachments([]);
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

  const saveRuntimeConfig = async (patch: ConfigPatch) => {
    setPanelError(null);
    try {
      await api.patchConfig(patch);
      await refreshModels();
    } catch (err) {
      setPanelError((err as Error).message);
      throw err;
    }
  };

  const importModel = async (filePath: string, mmprojPath?: string) => {
    setPanelError(null);
    try {
      await api.importModel(filePath, mmprojPath);
      await refreshModels();
    } catch (err) {
      setPanelError((err as Error).message);
    }
  };

  const installBinary = async (backend: "auto" | "cuda" | "vulkan" | "cpu") => {
    setPanelError(null);
    try {
      await api.installBinary(backend);
      await refreshModels();
    } catch (err) {
      setPanelError((err as Error).message);
      void refreshModels().catch(() => undefined);
    }
  };

  const unloadModel = async () => {
    setPanelError(null);
    try {
      await api.unloadModel();
      await refreshModels();
    } catch (err) {
      setPanelError((err as Error).message);
    }
  };

  const stopService = async () => {
    setPanelError(null);
    try {
      await api.stopService();
      await refreshModels();
    } catch (err) {
      setPanelError((err as Error).message);
    }
  };

  const checkLlamaUpdate = async () => {
    setPanelError(null);
    try {
      const res = await api.checkLlamaUpdate();
      setLlamaUpdate(res.llamaUpdate);
    } catch (err) {
      setPanelError((err as Error).message);
      void refreshModels().catch(() => undefined);
    }
  };

  const loadModel = async (id: string) => {
    setPanelError(null);
    try {
      await api.loadModel(id);
      // El panel permanece abierto mostrando «Cargando …» mientras el runtime
      // arranca en segundo plano; al quedar listo se selecciona el modelo.
      const ref = `local/${id}`;
      const deadline = Date.now() + 90_000;
      let sawBusy = false;
      while (Date.now() < deadline) {
        const res = await api.models();
        setRuntime(res.runtime);
        setLocalModels(res.local);
        setAllModels(res.models);
        setLlamaInstall(res.llamaInstall ?? null);
        if (res.runtime.state === "loading") sawBusy = true;
        if (res.runtime.state === "error") {
          if (res.runtime.error) setPanelError(res.runtime.error);
          break;
        }
        if (res.runtime.state === "ready") {
          if (res.runtime.modelId === id) await changeModel(ref);
          break;
        }
        if (sawBusy && res.runtime.state === "idle") break;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    } catch (err) {
      setPanelError((err as Error).message);
      void refreshModels().catch(() => undefined);
    }
  };

  const saveHelperConfig = async (patch: HelperConfigPatch) => {
    setPanelError(null);
    try {
      const res = await api.setHelperConfig(patch);
      setHelperConfig(res.helperConfig);
      await refreshModels();
    } catch (err) {
      setPanelError((err as Error).message);
    }
  };

  const loadHelperModel = async (patch?: HelperConfigPatch) => {
    setPanelError(null);
    setHelperLogs([]);
    try {
      if (patch) {
        const saved = await api.setHelperConfig(patch);
        setHelperConfig(saved.helperConfig);
      }
      await api.loadHelper();
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline) {
        const res = await api.models();
        setRuntime(res.runtime);
        setLocalModels(res.local);
        setAllModels(res.models);
        setHelper(res.helper);
        setHelperConfig(res.helperConfig);
        if (res.helper.state === "error") {
          if (res.helper.error) setPanelError(res.helper.error);
          break;
        }
        if (res.helper.state === "ready") break;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    } catch (err) {
      setPanelError((err as Error).message);
    }
  };

  const unloadHelperModel = async () => {
    setPanelError(null);
    try {
      await api.unloadHelper();
      await refreshModels();
    } catch (err) {
      setPanelError((err as Error).message);
    }
  };

  const analyzeHardware = async () => {
    setAnalyzing(true);
    setPanelError(null);
    try {
      setHardware(await api.hardware());
    } catch (err) {
      setPanelError((err as Error).message);
    } finally {
      setAnalyzing(false);
    }
  };

  const createProject = async () => {
    const value = window.prompt("Nombre del proyecto");
    if (!value?.trim()) return;
    try {
      const { project: created } = await api.createProject(value.trim());
      const withRole: Project = { ...created, role: "owner" };
      setProjects((prev) => [withRole, ...prev]);
      setProject(withRole);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const addMember = async (email: string, role: ProjectRole) => {
    if (!project) return;
    const { members: next } = await api.addMember(project.id, email, role);
    setMembers(next);
  };

  const removeMember = async (userId: string) => {
    if (!project) return;
    const { members: next } = await api.removeMember(project.id, userId);
    setMembers(next);
  };

  const updateMemberProfile = async (
    userId: string,
    patch: { specialties?: string[]; capabilities?: string[] },
  ) => {
    if (!project) return;
    const { members: next } = await api.updateMember(project.id, userId, patch);
    setMembers(next);
  };

  /** Abre la revisión (merge request) de la tarea actual y muestra la cola. */
  const openCurrentReview = async () => {
    if (!project || !current?.branch || openingReview) return;
    setOpeningReview(true);
    setError(null);
    try {
      await api.openMerge(project.id, current.id);
      setSessions((prev) =>
        prev.map((s) => (s.id === current.id ? { ...s, status: "review" } : s)),
      );
      setCurrent((prev) =>
        prev && prev.id === current.id ? { ...prev, status: "review" } : prev,
      );
      setShowMerges(true);
      void refreshSessions();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setOpeningReview(false);
    }
  };

  const logout = async () => {
    await api.logout().catch(() => undefined);
    setAuth({ user: null, bootstrap: false });
    setAnon(false);
    setProjects([]);
    setProject(null);
    setMembers([]);
    currentIdRef.current = null;
    lastServerSigRef.current = "";
    setCurrent(null);
    setItems([]);
    setSessions([]);
    setAttachments([]);
    setSharedRunning(false);
  };

  if (!auth) {
    return <div className="boot">Cargando…</div>;
  }

  if (!active) {
    return (
      <AuthScreen
        bootstrap={auth.bootstrap}
        invite={new URLSearchParams(window.location.search).get("invite")}
        sessionNotice={error}
        onAuthed={(user) => {
          setAuth({ ...auth, user });
          setAnon(false);
          setError(null);
        }}
        onContinueLocal={() => {
          setAnon(true);
          setError(null);
        }}
      />
    );
  }

  const providers = groupByProvider(allModels);

  return (
    <div className="app">
      <Sidebar
        sessions={sessions}
        currentId={current?.id}
        currentUserId={auth.user?.id ?? null}
        workspace={info?.workspace ?? ""}
        autoApprove={info?.autoApprove ?? false}
        canAdmin={canAdmin}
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
            {current?.branch && (
              <span className="pill small" title={current.worktreePath ?? ""}>
                {current.branch}
              </span>
            )}
            {current?.projectId && (
              <span
                className="pill small"
                title="Chat compartido con los miembros del proyecto"
              >
                compartido
              </span>
            )}
            {runtime?.state === "ready" && (
              <span className="pill ok small">GPU: {runtime.modelId}</span>
            )}
            {runtime?.state === "loading" && (
              <span className="pill warn small">GPU: cargando…</span>
            )}
            {helper?.state === "ready" && (
              <span className="pill ok small">RAM: {helper.modelId}</span>
            )}
            {helper?.state === "loading" && (
              <span className="pill warn small">RAM: cargando…</span>
            )}
            {llamaInstall &&
              ["resolving", "downloading", "extracting", "restarting"].includes(
                llamaInstall.phase,
              ) && (
                <span className="pill warn small">
                  llama.cpp:{" "}
                  {llamaInstall.phase === "downloading" &&
                  llamaInstall.progress !== undefined
                    ? `${Math.round(llamaInstall.progress * 100)} %`
                    : "actualizando…"}
                </span>
              )}
          </div>

          <div className="controls">
            {auth.user ? (
              <div className="proj-bar">
                <select
                  className="select compact"
                  value={project?.id ?? ""}
                  onChange={(e) =>
                    setProject(projects.find((p) => p.id === e.target.value) ?? null)
                  }
                  title="Proyecto"
                >
                  {projects.length === 0 && <option value="">(sin proyecto)</option>}
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
                <button className="btn small" onClick={() => void createProject()}>
                  + Proyecto
                </button>
                {project && (
                  <>
                    <button
                      className="btn small ghost"
                      onClick={() => setShowMembers(true)}
                    >
                      Miembros
                    </button>
                    <button
                      className="btn small ghost"
                      onClick={() => setShowRoles(true)}
                      title="Manifiesto, especialidades, perfiles de agente, orquestador y alcance"
                    >
                      Equipo IA
                    </button>
                    <button
                      className="btn small ghost"
                      onClick={() => setShowClaims(true)}
                      title="Quién edita qué: claims activos y TTL"
                    >
                      Claims
                    </button>
                    <button
                      className="btn small ghost"
                      onClick={() => setShowMerges(true)}
                      title="Merge queue: MRs, diff, aprobaciones, checks y conflictos"
                    >
                      Merges
                    </button>
                    <button
                      className="btn small ghost"
                      onClick={() => setShowSprints(true)}
                      title="Sprints, tag, backup y publicación en GitHub/mirror"
                    >
                      Sprints
                    </button>
                    {current &&
                      current.projectId === project.id &&
                      current.branch &&
                      current.status !== "merged" && (
                        <button
                          className="btn small"
                          disabled={openingReview}
                          onClick={() => void openCurrentReview()}
                          title="Abrir un merge request para esta tarea (snapshot + diff)"
                        >
                          {openingReview ? "Abriendo…" : "Abrir revisión"}
                        </button>
                      )}
                  </>
                )}
                <button
                  className="btn small ghost"
                  onClick={() => void logout()}
                  title="Cerrar sesión"
                >
                  {auth.user.name} · Salir
                </button>
              </div>
            ) : (
              <span className="pill">modo local</span>
            )}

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
                      {m.vision ? " · visión" : ""}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>

            <button
              className="btn small ghost"
              onClick={() => setShowModels(true)}
              title="Modelos locales: cargar, descargar o importar"
            >
              ⚙ Modelos
            </button>

            {auth.user && (
              <button
                className="btn small ghost"
                onClick={() => {
                  void refreshMyAI();
                  setShowMyAI(true);
                }}
                title="Añade tu propio modelo (en tu PC o en la nube)"
              >
                🧠 Mi IA
              </button>
            )}
          </div>
        </header>

        {connectionLost && (
          <div className="error-banner">
            Servidor de Fragua no disponible: se perdió la conexión con el servidor. Reintentando…
            <button className="btn small" onClick={() => window.location.reload()}>
              Recargar
            </button>
          </div>
        )}

        {allModels.length === 0 && (
          <div className="notice">
            Sin modelos disponibles: añade una API key en{" "}
            <code>%APPDATA%\fragua\config.json</code> o carga un modelo local en{" "}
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
          {sharedRunning && !streaming && (
            <div className="muted small pad">
              Hay una ejecución en curso en este chat compartido; espera a que termine
              para enviar.
            </div>
          )}
          {attachments.length > 0 && (
            <div className="attach-list">
              {attachments.map((attachment) => (
                <span className="attach-chip" key={attachment.path} title={attachment.path}>
                  {attachment.kind === "image" ? "🖼" : "📎"} {attachment.name}
                  {attachment.kind === "pdf" && attachment.pages
                    ? ` · ${attachment.pages} pág.`
                    : attachment.kind === "image"
                      ? " · imagen"
                      : ""}
                  <button
                    className="icon-btn"
                    title="Quitar adjunto"
                    onClick={() => removeAttachment(attachment)}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}

          <div className="composer-row">
            <input
              ref={fileRef}
              type="file"
              multiple
              hidden
              onChange={(e) => void attachFiles(e.target.files)}
            />
            <button
              className="icon-btn attach-btn"
              title="Adjuntar archivo (CSV, JSON, texto, código…)"
              onClick={() => fileRef.current?.click()}
              disabled={streaming || uploading}
            >
              {uploading ? "…" : "📎"}
            </button>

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
              <button
                className="btn primary"
                disabled={
                  (!input.trim() && !attachments.length) || uploading || sharedRunning
                }
                onClick={() => void send()}
              >
                Enviar
              </button>
            )}
          </div>
        </footer>
      </main>

      <ModelsPanel
        open={showModels}
        onClose={() => setShowModels(false)}
        models={localModels}
        runtime={runtime}
        helper={helper}
        helperConfig={helperConfig}
        helperLogs={helperLogs}
        llamaUpdate={llamaUpdate}
        llamaInstall={llamaInstall}
        gpuUsage={gpuUsage}
        queue={queue}
        localConfig={info?.local ?? null}
        verifyConfig={info?.verify ?? null}
        escalationConfig={info?.escalation ?? null}
        concurrency={info?.concurrency ?? null}
        onSaveConfig={saveRuntimeConfig}
        binary={info?.binary ?? null}
        logs={logs}
        error={panelError}
        onDismissError={() => setPanelError(null)}
        hardware={hardware}
        analyzing={analyzing}
        canManage={canManageModels}
        onAnalyze={() => void analyzeHardware()}
        onCheckUpdate={() => void checkLlamaUpdate()}
        onDownload={(id) => {
          setPanelError(null);
          setLocalModels((prev) =>
            prev.map((m) =>
              m.id === id
                ? { ...m, downloading: true, progress: 0, error: undefined }
                : m,
            ),
          );
          void api
            .downloadModel(id)
            .then(() => refreshModels())
            .catch((err) => {
              setPanelError((err as Error).message);
              void refreshModels();
            });
        }}
        onCancel={(id) => {
          void api
            .cancelModel(id)
            .then(() => refreshModels())
            .catch((err) => setPanelError((err as Error).message));
        }}
        onLoad={(id) => void loadModel(id)}
        onUnload={() => void unloadModel()}
        onStopAll={() => void stopService()}
        onSaveHelperConfig={(patch) => void saveHelperConfig(patch)}
        onLoadHelper={(patch) => void loadHelperModel(patch)}
        onUnloadHelper={() => void unloadHelperModel()}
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
        onImport={(path, mmprojPath) => void importModel(path, mmprojPath)}
        onInstall={(backend) => void installBinary(backend)}
      />

      {project && (
        <>
          <MembersPanel
            open={showMembers}
            projectName={project.name}
            role={project.role ?? null}
            members={members}
            onClose={() => setShowMembers(false)}
            onAdd={addMember}
            onRemove={removeMember}
            onUpdateProfile={updateMemberProfile}
            serverRole={serverRole}
          />
          <RolesPanel
            open={showRoles}
            projectId={project.id}
            projectName={project.name}
            role={project.role ?? null}
            serverRole={serverRole}
            currentTaskId={
              current && current.projectId === project.id ? current.id : null
            }
            currentTaskTitle={
              current && current.projectId === project.id ? current.title : null
            }
            currentUserId={auth.user?.id ?? null}
            onClose={() => setShowRoles(false)}
            onCreated={() => void refreshSessions()}
          />
          <ClaimsPanel
            open={showClaims}
            projectId={project.id}
            projectName={project.name}
            role={project.role ?? null}
            serverRole={serverRole}
            members={members}
            currentUserId={auth.user?.id ?? null}
            onClose={() => setShowClaims(false)}
          />
          <MergeQueuePanel
            open={showMerges}
            projectId={project.id}
            projectName={project.name}
            role={project.role ?? null}
            serverRole={serverRole}
            capabilities={
              members.find((m) => m.user.id === auth.user?.id)?.capabilities ?? []
            }
            currentUserId={auth.user?.id ?? null}
            onClose={() => setShowMerges(false)}
            onChanged={() => {
              void refreshSessions();
              if (current) {
                void api
                  .getSession(current.id)
                  .then((res) => {
                    setCurrent((prev) =>
                      prev && prev.id === res.session.id ? res.session : prev,
                    );
                  })
                  .catch(() => undefined);
              }
            }}
          />
          <SprintPanel
            open={showSprints}
            projectId={project.id}
            projectName={project.name}
            role={project.role ?? null}
            serverRole={serverRole}
            onClose={() => setShowSprints(false)}
            onChanged={() => {
              void refreshSessions();
              if (current) {
                void api
                  .getSession(current.id)
                  .then((res) => {
                    setCurrent((prev) =>
                      prev && prev.id === res.session.id ? res.session : prev,
                    );
                  })
                  .catch(() => undefined);
              }
            }}
          />
        </>
      )}

      <MyAIPanel
        open={showMyAI}
        onClose={() => setShowMyAI(false)}
        providers={myProviders}
        onRefresh={refreshMyAI}
      />
    </div>
  );
}

function sameSession(a: Session, b: Session): boolean {
  return (
    a.title === b.title &&
    a.model === b.model &&
    a.mode === b.mode &&
    a.status === b.status &&
    a.updated === b.updated &&
    a.projectId === b.projectId &&
    a.worktreePath === b.worktreePath
  );
}

function findLastIndex<T>(items: T[], predicate: (item: T) => boolean): number {
  for (let i = items.length - 1; i >= 0; i--) {
    if (predicate(items[i] as T)) return i;
  }
  return -1;
}

/** Refleja el estado de cola del run en el snapshot global si aún no llegó por SSE. */
function applyRunQueue(
  prev: QueueSnapshot | null,
  event: Extract<AgentEvent, { type: "queue" }>,
): QueueSnapshot | null {
  if (!prev) return prev;
  const lane = prev.lanes[event.lane];
  if (!lane) return prev;
  return {
    ...prev,
    lanes: {
      ...prev.lanes,
      [event.lane]: {
        ...lane,
        active: event.active,
        limit: event.limit,
        queued: event.state === "queued" ? Math.max(lane.queued, event.position) : lane.queued,
      },
    },
    at: new Date().toISOString(),
  };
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
    const key = model.local
      ? "Local (GPU)"
      : model.scope === "mine"
        ? "Mi IA"
        : model.provider === "helper"
          ? "Ayudante (RAM)"
          : model.provider;
    (groups[key] ??= []).push(model);
  }
  return groups;
}

function toItems(messages: ChatMessage[]): Item[] {
  const items: Item[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      items.push({
        kind: "user",
        text: message.text,
        ...(message.attachments?.length ? { attachments: message.attachments } : {}),
      });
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
