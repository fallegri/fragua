import { useCallback, useEffect, useState } from "react";
import { api } from "../api.js";
import type {
  MergeDiffResult,
  MergeRequest,
  MergeStatus,
  ProjectRole,
  ServerRole,
  Session,
} from "../types.js";

const REFRESH_MS = 3000;

const STATUS_LABEL: Record<MergeStatus, string> = {
  open: "abierto",
  queued: "en cola",
  checking: "comprobando",
  merged: "mergeado",
  conflict: "conflicto",
  rejected: "rechazado",
};

function statusClass(status: MergeStatus): string {
  if (status === "merged") return "ok";
  if (status === "rejected") return "bad";
  if (status === "queued" || status === "checking" || status === "conflict") return "warn";
  return "";
}

type MergeActionKind = "approve" | "reject" | "queue" | "cancel";

const ACTION_LABEL: Record<MergeActionKind, string> = {
  approve: "Aprobado",
  reject: "Rechazado",
  queue: "Encolado",
  cancel: "Cancelado",
};

export function MergeQueuePanel({
  open,
  projectId,
  projectName,
  role,
  serverRole,
  capabilities = [],
  currentUserId,
  onClose,
  onChanged,
}: {
  open: boolean;
  projectId: string;
  projectName: string;
  role: ProjectRole | null;
  serverRole: ServerRole | null;
  capabilities?: string[];
  currentUserId: string | null;
  onClose: () => void;
  onChanged?: () => void;
}) {
  const [merges, setMerges] = useState<MergeRequest[]>([]);
  const [tasks, setTasks] = useState<Session[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [diff, setDiff] = useState<MergeDiffResult | null>(null);
  const [newTaskId, setNewTaskId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const canAdmin =
    role === "owner" || role === "admin" || serverRole === "owner" || serverRole === "admin";
  const canQueue = canAdmin || capabilities.includes("approve:merge");

  const refresh = useCallback(async () => {
    if (!projectId) return;
    try {
      const [m, t] = await Promise.all([api.merges(projectId), api.tasks(projectId)]);
      setMerges(m.merges);
      setTasks(t.tasks);
      setSelectedId((prev) => {
        if (prev && m.merges.some((mr) => mr.id === prev)) return prev;
        const active = m.merges.find((mr) => mr.status !== "merged") ?? m.merges[0];
        return active?.id ?? null;
      });
    } catch (err) {
      setError((err as Error).message);
    }
  }, [projectId]);

  useEffect(() => {
    if (!open || !projectId) return;
    setError(null);
    setNotice(null);
    setSelectedId(null);
    setDiff(null);
    setNewTaskId("");
    void refresh();
    const timer = setInterval(() => void refresh(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [open, projectId, refresh]);

  const selected = merges.find((mr) => mr.id === selectedId) ?? null;
  const selectedUpdated = selected?.updated ?? "";

  useEffect(() => {
    if (!open || !projectId || !selectedId) {
      setDiff(null);
      return;
    }
    let alive = true;
    void api
      .mergeDiff(projectId, selectedId)
      .then((res) => {
        if (alive) setDiff(res);
      })
      .catch(() => {
        if (alive) setDiff(null);
      });
    return () => {
      alive = false;
    };
  }, [open, projectId, selectedId, selectedUpdated]);

  if (!open) return null;

  // Tareas con rama que todavía no tienen un MR (los rechazados/cancelados se
  // reutilizan desde su tarjeta: no se abre un MR nuevo para la misma tarea).
  const sessionsWithMerge = new Set(merges.map((mr) => mr.sessionId));
  const eligible = tasks.filter(
    (t) =>
      Boolean(t.branch) &&
      t.status !== "merged" &&
      t.status !== "discarded" &&
      !sessionsWithMerge.has(t.id),
  );
  const chosenTask = eligible.find((t) => t.id === newTaskId) ?? null;

  const action = async (mr: MergeRequest, kind: MergeActionKind) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const fn =
        kind === "approve"
          ? api.approveMerge
          : kind === "reject"
            ? api.rejectMerge
            : kind === "queue"
              ? api.queueMerge
              : api.cancelMerge;
      const { merge } = await fn(projectId, mr.id);
      setMerges((prev) => prev.map((x) => (x.id === merge.id ? merge : x)));
      setSelectedId(merge.id);
      setNotice(`${ACTION_LABEL[kind]}: ${merge.id} (${merge.title ?? merge.sessionId})`);
      onChanged?.();
      await refresh();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const openReview = async () => {
    if (!chosenTask) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const { merge } = await api.openMerge(projectId, chosenTask.id);
      setMerges((prev) => [merge, ...prev.filter((x) => x.id !== merge.id)]);
      setSelectedId(merge.id);
      setNewTaskId("");
      setNotice(
        `Revisión abierta: ${merge.id} · ${merge.diffStat?.fileCount ?? 0} archivo(s) ` +
          `(+${merge.diffStat?.additions ?? 0} −${merge.diffStat?.deletions ?? 0})`,
      );
      onChanged?.();
      await refresh();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="overlay" onClick={onClose}>
      <div className="drawer merge-drawer" onClick={(e) => e.stopPropagation()}>
        <header className="drawer-head">
          <h2>Merge queue · {projectName}</h2>
          <div className="row gap">
            <button className="btn small ghost" disabled={busy} onClick={() => void refresh()}>
              Refrescar
            </button>
            <button className="icon-btn" onClick={onClose}>
              ×
            </button>
          </div>
        </header>

        <p className="muted small">
          Un solo merge a la vez por proyecto (token ring). Cada MR necesita aprobación de alguien
          distinto del autor (four eyes); las rutas sensibles del manifiesto exigen además la
          capacidad <code>approve:*</code> correspondiente. Puede encolarlo un owner/admin o
          alguien con <code>approve:merge</code>. Los checks salen de{" "}
          <code>fragua.project.json</code> o de <code>package.json</code>.
        </p>

        {notice && <div className="pill ok small">{notice}</div>}
        {error && <div className="error-text small">{error}</div>}

        <div className="merge-section">
          <span className="section-label">Nueva revisión</span>
          <div className="row gap wrap">
            <select
              className="select"
              value={chosenTask?.id ?? ""}
              onChange={(e) => setNewTaskId(e.target.value)}
              disabled={busy || eligible.length === 0}
              title="Tarea con rama propia pendiente de revisión"
            >
              {eligible.length === 0 && <option value="">(sin tareas con rama pendientes)</option>}
              {eligible.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.title} · {t.branch}
                </option>
              ))}
            </select>
            <button
              className="btn small primary"
              disabled={busy || !chosenTask}
              onClick={() => void openReview()}
            >
              Abrir revisión
            </button>
          </div>
          <p className="muted small">
            Abrir revisión hace un snapshot (commit) de los cambios del worktree de la tarea y
            calcula el diff contra la rama base del proyecto.
          </p>
        </div>

        {merges.length === 0 ? (
          <p className="muted small">No hay merge requests en este proyecto.</p>
        ) : (
          <div className="model-list">
            {merges.map((mr) => {
              const isAuthor = Boolean(currentUserId) && mr.authorId === currentUserId;
              const mine = mr.approvals.find((a) => a.userId === currentUserId);
              const hasReject = mr.approvals.some((a) => a.decision === "reject");
              const stat = mr.diffStat;
              const frozen = mr.status === "merged" || mr.status === "checking";
              return (
                <div
                  key={mr.id}
                  className={`merge-card${selectedId === mr.id ? " selected" : ""}`}
                  onClick={() => setSelectedId(mr.id)}
                >
                  <div className="model-name">
                    <span>{mr.title ?? mr.sessionId}</span>
                    <span className={`pill small ${statusClass(mr.status)}`}>
                      {STATUS_LABEL[mr.status] ?? mr.status}
                    </span>
                    {isAuthor && <span className="pill small">tu MR</span>}
                    <code className="muted small">{mr.id}</code>
                  </div>

                  <div className="merge-meta">
                    <span>autor: {mr.authorName ?? mr.authorId}</span>
                    <span className="mono">
                      {mr.sourceBranch} → {mr.targetBranch}
                    </span>
                    {stat && (
                      <span>
                        {stat.fileCount} archivo(s) · +{stat.additions} −{stat.deletions}
                      </span>
                    )}
                    <span>creado {new Date(mr.created).toLocaleString()}</span>
                  </div>

                  <div className="merge-meta">
                    {mr.approvals.length === 0 ? (
                      <span>sin aprobaciones (four eyes: alguien distinto del autor)</span>
                    ) : (
                      mr.approvals.map((a) => (
                        <span
                          key={a.userId}
                          className={a.decision === "approve" ? "merge-add" : "merge-del"}
                        >
                          {a.userName ?? a.userId}{" "}
                          {a.decision === "approve" ? "aprobó" : "rechazó"}
                        </span>
                      ))
                    )}
                  </div>

                  {(mr.requiredApprovals ?? []).length > 0 && (
                    <div className="merge-meta">
                      {(mr.requiredApprovals ?? []).map((req) => (
                        <span
                          key={req.capability}
                          className={req.satisfiedBy.length > 0 ? "merge-add" : "pill small warn"}
                          title={req.files.join(", ")}
                        >
                          {req.capability}:{" "}
                          {req.satisfiedBy.length > 0
                            ? `aprobado (${req.satisfiedBy.length})`
                            : "falta aprobación"}
                        </span>
                      ))}
                    </div>
                  )}

                  {mr.lastError && <div className="error-text small">{mr.lastError}</div>}

                  {mr.conflictFiles.length > 0 && (
                    <div className="small merge-conflicts">
                      <strong>Archivos en conflicto:</strong>{" "}
                      {mr.conflictFiles.map((file) => (
                        <code key={file} className="pill bad small">
                          {file}
                        </code>
                      ))}
                      <div className="muted">
                        Resuélvelos en el worktree de la tarea (quita los marcadores) y vuelve a
                        encolar.
                      </div>
                    </div>
                  )}

                  {mr.mergedAt && (
                    <div className="muted small">
                      integrado {new Date(mr.mergedAt).toLocaleString()}
                    </div>
                  )}

                  {mr.checkOutput && (
                    <details onClick={(e) => e.stopPropagation()}>
                      <summary className="small">Salida de checks</summary>
                      <pre className="merge-pre">{mr.checkOutput}</pre>
                    </details>
                  )}

                  <div
                    className="row gap wrap"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {!frozen && !isAuthor && (
                      <>
                        <button
                          className="btn small"
                          disabled={busy || mine?.decision === "approve"}
                          onClick={() => void action(mr, "approve")}
                          title="Four eyes: alguien distinto del autor"
                        >
                          Aprobar
                        </button>
                        <button
                          className="btn small danger"
                          disabled={busy || mine?.decision === "reject"}
                          onClick={() => void action(mr, "reject")}
                        >
                          Rechazar
                        </button>
                      </>
                    )}
                    {!frozen && isAuthor && (
                      <span className="muted small">
                        El autor no puede aprobar su propio MR.
                      </span>
                    )}
                    {canQueue &&
                      !frozen &&
                      mr.status !== "queued" && (
                        <button
                          className="btn small primary"
                          disabled={busy || hasReject}
                          title={
                            hasReject
                              ? "Hay un rechazo activo: pide al revisor que cambie su decisión"
                              : "Encolar el merge (un merge a la vez por proyecto)"
                          }
                          onClick={() => void action(mr, "queue")}
                        >
                          {mr.status === "open"
                            ? "Encolar merge"
                            : mr.status === "conflict"
                              ? "Re-encolar tras resolver"
                              : "Re-encolar"}
                        </button>
                      )}
                    {(isAuthor || canAdmin) &&
                      (mr.status === "open" ||
                        mr.status === "queued" ||
                        mr.status === "conflict") && (
                        <button
                          className="btn small danger"
                          disabled={busy}
                          onClick={() => void action(mr, "cancel")}
                        >
                          Cancelar MR
                        </button>
                      )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {selected && (
          <section className="merge-diff-wrap">
            <div className="row">
              <span className="section-label">Diff · {selected.id}</span>
              <span className="muted small">
                {selected.diffStat
                  ? `${selected.diffStat.fileCount} archivo(s) · +${selected.diffStat.additions} −${selected.diffStat.deletions}`
                  : ""}
              </span>
            </div>
            {diff && diff.merge.id === selected.id ? (
              <>
                <div className="merge-files">
                  {diff.files.map((f) => (
                    <div key={f.path} className="mono">
                      <span>{f.path}</span>{" "}
                      <span className="merge-add">+{f.additions}</span>{" "}
                      <span className="merge-del">−{f.deletions}</span>
                    </div>
                  ))}
                </div>
                <pre className="merge-pre">{diff.diff || "(sin cambios)"}</pre>
                {diff.truncated && <span className="muted small">diff truncado</span>}
              </>
            ) : selected.status === "merged" ? (
              <p className="muted small">
                La rama ya fue integrada y eliminada: el diff completo ya no está disponible.
                El commit de merge está en <code>{selected.targetBranch}</code>.
              </p>
            ) : (
              <p className="muted small">Cargando diff…</p>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
