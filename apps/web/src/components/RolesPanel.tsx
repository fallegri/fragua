import { useCallback, useEffect, useState } from "react";
import { api } from "../api.js";
import type {
  AgentProfile,
  OrchestrationPlanItem,
  ProjectManifest,
  ProjectRole,
  ServerRole,
  TaskScopeInfo,
} from "../types.js";

interface PlanRow {
  title: string;
  specialty: string;
  paths: string;
}

function splitPaths(raw: string): string[] {
  return raw
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function RolesPanel({
  open,
  projectId,
  projectName,
  role,
  serverRole,
  currentTaskId,
  currentTaskTitle,
  currentUserId,
  onClose,
  onCreated,
}: {
  open: boolean;
  projectId: string;
  projectName: string;
  role: ProjectRole | null;
  serverRole: ServerRole | null;
  currentTaskId: string | null;
  currentTaskTitle: string | null;
  currentUserId: string | null;
  onClose: () => void;
  onCreated?: () => void;
}) {
  const canAdmin =
    role === "owner" || role === "admin" || serverRole === "owner" || serverRole === "admin";

  const [manifest, setManifest] = useState<ProjectManifest | null>(null);
  const [manifestText, setManifestText] = useState("");
  const [manifestExists, setManifestExists] = useState(false);
  const [profiles, setProfiles] = useState<AgentProfile[]>([]);
  const [domains, setDomains] = useState<Record<string, { write: string[] }>>({});
  const [rows, setRows] = useState<PlanRow[]>([]);
  const [planTitle, setPlanTitle] = useState("");
  const [plan, setPlan] = useState<OrchestrationPlanItem[] | null>(null);
  const [scopeInfo, setScopeInfo] = useState<TaskScopeInfo | null>(null);
  const [expandPaths, setExpandPaths] = useState("");
  const [expandReason, setExpandReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refreshManifest = useCallback(async () => {
    if (!projectId) return;
    const res = await api.getManifest(projectId);
    setManifest(res.manifest);
    setManifestText(JSON.stringify(res.manifest, null, 2));
    setManifestExists(res.exists);
    if (res.error) setError(res.error);
  }, [projectId]);

  const refreshProfiles = useCallback(async () => {
    if (!projectId) return;
    const res = await api.profiles(projectId);
    setProfiles(res.profiles);
    setDomains(res.domains);
    setRows((prev) =>
      prev.length > 0
        ? prev
        : res.profiles.length > 0
          ? [{ title: "", specialty: res.profiles[0]!.specialty, paths: "" }]
          : [],
    );
  }, [projectId]);

  const refreshScope = useCallback(async () => {
    if (!currentTaskId) {
      setScopeInfo(null);
      return;
    }
    try {
      setScopeInfo(await api.taskScope(currentTaskId));
    } catch {
      setScopeInfo(null);
    }
  }, [currentTaskId]);

  useEffect(() => {
    if (!open || !projectId) return;
    setError(null);
    setNotice(null);
    setPlan(null);
    setManifestExists(false);
    setExpandPaths("");
    setExpandReason("");
    void Promise.all([refreshManifest(), refreshProfiles(), refreshScope()]).catch((err) =>
      setError((err as Error).message),
    );
  }, [open, projectId, currentTaskId, refreshManifest, refreshProfiles, refreshScope]);

  if (!open) return null;

  const saveManifest = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const parsed = JSON.parse(manifestText) as ProjectManifest;
      const { manifest: saved } = await api.putManifest(projectId, parsed);
      setManifest(saved);
      setManifestText(JSON.stringify(saved, null, 2));
      setManifestExists(true);
      setNotice("Manifiesto guardado y commiteado en la rama principal");
      await refreshProfiles();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const updateRow = (index: number, patch: Partial<PlanRow>) => {
    setRows((prev) => prev.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };

  const runOrchestrate = async () => {
    const tasks = rows
      .filter((r) => r.title.trim() && r.specialty.trim())
      .map((r) => ({
        title: r.title.trim(),
        specialty: r.specialty.trim(),
        ...(splitPaths(r.paths).length ? { paths: splitPaths(r.paths) } : {}),
      }));
    if (!tasks.length) {
      setError("Añade al menos una tarea con título y especialidad");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.orchestrate(projectId, {
        ...(planTitle.trim() ? { title: planTitle.trim() } : {}),
        tasks,
      });
      setPlan(res.plan);
      setNotice(`Plan creado: ${res.tasks.length} tarea(s) en paralelo con alcances disjuntos`);
      setRows([{ title: "", specialty: profiles[0]?.specialty ?? "", paths: "" }]);
      onCreated?.();
    } catch (err) {
      setError((err as Error).message);
      setPlan(null);
    } finally {
      setBusy(false);
    }
  };

  const requestExpansion = async () => {
    if (!currentTaskId) return;
    const paths = splitPaths(expandPaths);
    if (!paths.length) {
      setError("Indica una o más rutas/globs a ampliar");
      return;
    }
    if (!expandReason.trim()) {
      setError("El motivo de la ampliación es obligatorio");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.requestScopeExpansion(currentTaskId, paths, expandReason.trim());
      setExpandPaths("");
      setExpandReason("");
      setNotice("Ampliación solicitada: pendiente de aprobación por otro miembro");
      await refreshScope();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const decideExpansion = async (expansionId: string, decision: "approve" | "reject") => {
    if (!currentTaskId) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      if (decision === "approve") {
        await api.approveScopeExpansion(currentTaskId, expansionId);
        setNotice("Ampliación aprobada y activa hasta su caducidad");
      } else {
        await api.rejectScopeExpansion(currentTaskId, expansionId);
        setNotice("Ampliación rechazada");
      }
      await refreshScope();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const domainNames = Object.keys(domains);
  const specialtyOptions = domainNames.length
    ? domainNames
    : [...new Set(profiles.map((p) => p.specialty))];
  const currentScope = scopeInfo?.scope;
  const canRequestExpansion =
    Boolean(currentTaskId) && Boolean(currentUserId) && currentUserId === scopeInfo?.actorId;

  return (
    <div className="overlay" onClick={onClose}>
      <div className="drawer merge-drawer" onClick={(e) => e.stopPropagation()}>
        <header className="drawer-head">
          <h2>Especialidades y orquestador · {projectName}</h2>
          <div className="row gap">
            <button
              className="btn small ghost"
              disabled={busy}
              onClick={() => {
                void Promise.all([refreshManifest(), refreshProfiles(), refreshScope()]).catch(
                  (err) => setError((err as Error).message),
                );
              }}
            >
              Refrescar
            </button>
            <button className="icon-btn" onClick={onClose}>
              ×
            </button>
          </div>
        </header>

        <p className="muted small">
          El manifiesto <code>fragua.project.json</code> define dominios (writeSet por
          especialidad), zonas sensibles y denySet. Solo owner/admin pueden editarlo. El
          orquestador crea tareas con alcances disjuntos derivados del manifiesto.
        </p>

        {notice && <div className="pill ok small">{notice}</div>}
        {error && <div className="error-text small">{error}</div>}

        <div className="merge-section">
          <span className="section-label">
            Manifiesto {manifestExists ? "" : "(sin archivo: valores por defecto)"}
          </span>
          {canAdmin ? (
            <>
              <textarea
                className="input mono"
                rows={12}
                value={manifestText}
                onChange={(e) => setManifestText(e.target.value)}
                spellCheck={false}
              />
              <div className="row gap">
                <button
                  className="btn small primary"
                  disabled={busy}
                  onClick={() => void saveManifest()}
                >
                  Guardar manifiesto
                </button>
              </div>
            </>
          ) : (
            <pre className="merge-pre">{JSON.stringify(manifest, null, 2)}</pre>
          )}
        </div>

        <div className="merge-section">
          <span className="section-label">Perfiles de agente</span>
          {profiles.length === 0 ? (
            <p className="muted small">
              El manifiesto no define dominios: añade <code>domains</code> para derivar perfiles.
            </p>
          ) : (
            <div className="model-list">
              {profiles.map((p) => (
                <div key={p.id} className="model-card">
                  <div className="model-info">
                    <div className="model-name">
                      <span>{p.specialty}</span>
                      {p.domains.map((d) => (
                        <span key={d} className="pill small ok">
                          {d}
                        </span>
                      ))}
                    </div>
                    <div className="muted small mono">write: {p.write.join(", ") || "—"}</div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="merge-section">
          <span className="section-label">Orquestar plan multiagente</span>
          <input
            className="input"
            placeholder="título del plan (opcional)"
            value={planTitle}
            onChange={(e) => setPlanTitle(e.target.value)}
          />
          {rows.map((row, i) => (
            <div key={i} className="row gap wrap">
              <input
                className="input"
                placeholder="título de la tarea"
                value={row.title}
                onChange={(e) => updateRow(i, { title: e.target.value })}
              />
              <select
                className="select"
                value={row.specialty}
                onChange={(e) => updateRow(i, { specialty: e.target.value })}
              >
                {specialtyOptions.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
              <input
                className="input"
                placeholder="rutas/globs opcionales (ej. src/api/**)"
                value={row.paths}
                onChange={(e) => updateRow(i, { paths: e.target.value })}
              />
              <button
                className="btn small ghost"
                disabled={busy || rows.length <= 1}
                onClick={() => setRows((prev) => prev.filter((_, idx) => idx !== i))}
              >
                Quitar
              </button>
            </div>
          ))}
          <div className="row gap wrap">
            <button
              className="btn small ghost"
              disabled={busy}
              onClick={() =>
                setRows((prev) => [
                  ...prev,
                  { title: "", specialty: specialtyOptions[0] ?? "", paths: "" },
                ])
              }
            >
              + Tarea
            </button>
            <button
              className="btn small primary"
              disabled={busy || rows.length === 0 || !rows.some((r) => r.title.trim())}
              onClick={() => void runOrchestrate()}
            >
              Crear plan y tareas
            </button>
          </div>
          {plan && (
            <div className="model-list">
              {plan.map((item, i) => (
                <div key={i} className="model-card">
                  <div className="model-info">
                    <div className="model-name">
                      <span>{item.title}</span>
                      <span className="pill small">{item.specialty}</span>
                      {item.domains.map((d) => (
                        <span key={d} className="pill small ok">
                          {d}
                        </span>
                      ))}
                    </div>
                    <div className="muted small mono">write: {item.write.join(", ")}</div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="merge-section">
          <span className="section-label">
            Alcance de la tarea actual
            {currentTaskTitle ? ` · ${currentTaskTitle}` : ""}
          </span>
          {!currentTaskId ? (
            <p className="muted small">
              Abre o crea una tarea de este proyecto para ver y ampliar su alcance.
            </p>
          ) : !currentScope ? (
            <p className="muted small">Cargando alcance…</p>
          ) : (
            <>
              <div className="merge-meta">
                <span>write: {currentScope.write.join(", ") || "—"}</span>
                <span>deny: {currentScope.deny.join(", ") || "—"}</span>
                <span>tools: {currentScope.tools.join(", ") || "—"}</span>
              </div>
              {scopeInfo && scopeInfo.expansions.length > 0 && (
                <div className="model-list">
                  {scopeInfo.expansions.map((exp) => {
                    const isRequester = exp.requestedBy === currentUserId;
                    const pending = exp.status === "pending";
                    return (
                      <div key={exp.id} className="model-card">
                        <div className="model-info">
                          <div className="model-name">
                            <span className="mono small">{exp.paths.join(", ")}</span>
                            <span
                              className={`pill small ${
                                exp.status === "approved"
                                  ? "ok"
                                  : exp.status === "rejected"
                                    ? "bad"
                                    : "warn"
                              }`}
                            >
                              {exp.status === "approved"
                                ? "aprobada"
                                : exp.status === "rejected"
                                  ? "rechazada"
                                  : "pendiente"}
                            </span>
                          </div>
                          <div className="muted small">{exp.reason}</div>
                          {exp.expiresAt && (
                            <div className="muted small">
                              caduca {new Date(exp.expiresAt).toLocaleString()}
                            </div>
                          )}
                        </div>
                        {pending && !isRequester && (
                          <div className="model-actions row gap">
                            <button
                              className="btn small"
                              disabled={busy}
                              onClick={() => void decideExpansion(exp.id, "approve")}
                            >
                              Aprobar
                            </button>
                            <button
                              className="btn small danger"
                              disabled={busy}
                              onClick={() => void decideExpansion(exp.id, "reject")}
                            >
                              Rechazar
                            </button>
                          </div>
                        )}
                        {pending && isRequester && (
                          <span className="muted small">pendiente de otro miembro</span>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
              {canRequestExpansion ? (
                <div className="custom">
                  <div className="section-label">Pedir ampliación de alcance</div>
                  <div className="row gap wrap">
                    <input
                      className="input"
                      placeholder="rutas/globs (ej. src/shared/**, db/migrations/001.sql)"
                      value={expandPaths}
                      onChange={(e) => setExpandPaths(e.target.value)}
                    />
                    <input
                      className="input"
                      placeholder="motivo"
                      value={expandReason}
                      onChange={(e) => setExpandReason(e.target.value)}
                    />
                    <button
                      className="btn small"
                      disabled={busy}
                      onClick={() => void requestExpansion()}
                    >
                      Solicitar
                    </button>
                  </div>
                </div>
              ) : (
                <p className="muted small">
                  Solo el autor de la tarea puede pedir ampliaciones; otro miembro con
                  especialidad que cubra las rutas (o owner/admin) las aprueba.
                </p>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
