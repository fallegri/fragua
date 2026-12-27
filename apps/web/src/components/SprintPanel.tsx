import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api.js";
import type {
  ProjectRole,
  ServerRole,
  SprintStatusView,
  SprintView,
} from "../types.js";

const REFRESH_MS = 5000;

const STAGE_LABEL: Record<string, string> = {
  main: "main",
  tag: "tag",
  sprint: "sprint",
};

export function SprintPanel({
  open,
  projectId,
  projectName,
  role,
  serverRole,
  onClose,
  onChanged,
}: {
  open: boolean;
  projectId: string;
  projectName: string;
  role: ProjectRole | null;
  serverRole: ServerRole | null;
  onClose: () => void;
  onChanged?: () => void;
}) {
  const [status, setStatus] = useState<SprintStatusView | null>(null);
  const [name, setName] = useState("");
  const [remote, setRemote] = useState("");
  const [remoteTouched, setRemoteTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const remoteTouchedRef = useRef(false);

  const canAdmin =
    role === "owner" ||
    role === "admin" ||
    serverRole === "owner" ||
    serverRole === "admin";

  const refresh = useCallback(async () => {
    if (!open || !projectId) return;
    try {
      const next = await api.sprints(projectId);
      setStatus(next);
      if (!remoteTouchedRef.current) setRemote(next.remoteUrl ?? "");
    } catch (err) {
      setError((err as Error).message);
    }
  }, [open, projectId]);

  useEffect(() => {
    if (!open || !projectId) return;
    setError(null);
    setNotice(null);
    setName("");
    setRemoteTouched(false);
    remoteTouchedRef.current = false;
    void refresh();
    const timer = setInterval(() => void refresh(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [open, projectId, refresh]);

  if (!open) return null;

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fn();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
      await refresh();
    }
  };

  const start = () =>
    run(async () => {
      const res = await api.startSprint(projectId, name);
      setName("");
      setNotice(
        `Sprint ${res.sprint.tag} abierto en la rama «${res.sprint.branch}». Las tareas nuevas parten de esa rama.`,
      );
      onChanged?.();
    });

  const close = () =>
    run(async () => {
      if (
        !window.confirm(
          `¿Cerrar el sprint activo? Se generará .github/CODEOWNERS, se hará merge a la rama principal, se creará el tag y un backup.`,
        )
      ) {
        return;
      }
      const res = await api.closeSprint(projectId);
      const short = res.sprint.mergeCommit ? res.sprint.mergeCommit.slice(0, 8) : "—";
      setNotice(
        `Sprint ${res.sprint.tag} cerrado: merge ${short} en «${res.sprint.targetBranch}», backup en ${res.backupPath}`,
      );
      onChanged?.();
    });

  const saveRemote = () =>
    run(async () => {
      const res = await api.setRemote(projectId, remote.trim() || null);
      remoteTouchedRef.current = false;
      setRemoteTouched(false);
      setRemote(res.remoteUrl ?? "");
      setNotice(res.remoteUrl ? "Remoto guardado." : "Remoto eliminado.");
    });

  const push = (sprint: SprintView) =>
    run(async () => {
      const res = await api.pushSprint(projectId, sprint.id);
      if (res.ok) {
        setNotice(
          `Sprint ${res.sprint.tag} publicado${res.skipped.length ? ` (etapas ya completadas: ${res.skipped.join(", ")})` : ""}.`,
        );
      } else {
        setNotice(null);
        setError(
          `Fallo al publicar la etapa «${res.failedStage ?? "?"}»: ${res.error ?? "error desconocido"}`,
        );
      }
      onChanged?.();
    });

  const active = status?.active ?? null;
  const sprints = status?.sprints ?? [];

  return (
    <div className="overlay" onClick={onClose}>
      <div className="drawer merge-drawer" onClick={(e) => e.stopPropagation()}>
        <header className="drawer-head">
          <h2>Sprints · {projectName}</h2>
          <div className="row gap">
            <button
              className="btn small ghost"
              disabled={busy}
              onClick={() => void refresh()}
            >
              Refrescar
            </button>
            <button className="icon-btn" onClick={onClose}>
              ×
            </button>
          </div>
        </header>

        <p className="muted small">
          Un sprint agrupa las tareas en su rama (<code>sprint</code>). Al cerrarlo se
          consolida en la rama principal con <code>--no-ff</code>, tag{" "}
          <code>sprint-NN</code>, <code>.github/CODEOWNERS</code> derivado del
          manifiesto y un backup bundle. Publicar en GitHub o un mirror es opcional y
          reanudable por etapas.
        </p>

        {notice && <div className="pill ok small">{notice}</div>}
        {error && <div className="error-text small">{error}</div>}

        {status && (
          <div className="row gap wrap small muted">
            <span className="pill small">principal: {status.branches.defaultBranch}</span>
            <span className="pill small">sprint: {status.branches.sprintBranch}</span>
            <span className="pill small ok">
              tareas parten de: {status.branches.taskBaseBranch}
            </span>
          </div>
        )}

        <div className="merge-section">
          <span className="section-label">Sprint activo</span>
          {active ? (
            <div className="merge-card selected">
              <div className="model-name">
                <span>
                  {active.tag} · {active.name}
                </span>
                <span className="pill small ok">activo</span>
              </div>
              <div className="merge-meta">
                <span>rama {active.branch}</span>
                <span>destino {active.targetBranch}</span>
                <span>abierto por {active.startedByName ?? active.startedBy}</span>
                <span>{new Date(active.startedAt).toLocaleString()}</span>
              </div>
              {canAdmin && (
                <div className="row gap">
                  <button
                    className="btn small primary"
                    disabled={busy}
                    onClick={() => void close()}
                  >
                    Cerrar sprint y consolidar
                  </button>
                </div>
              )}
            </div>
          ) : (
            <p className="muted small">
              No hay sprint activo: las tareas parten de la rama principal.
            </p>
          )}
          {canAdmin && !active && (
            <div className="row gap">
              <input
                className="input"
                placeholder="Nombre del sprint (p. ej. F2.5 Sprint y GitHub)"
                value={name}
                onChange={(e) => setName(e.target.value)}
                disabled={busy}
              />
              <button
                className="btn small primary"
                disabled={busy}
                onClick={() => void start()}
              >
                Abrir sprint
              </button>
            </div>
          )}
        </div>

        <div className="merge-section">
          <span className="section-label">Remoto (GitHub / mirror)</span>
          {canAdmin ? (
            <>
              <div className="row gap">
                <input
                  className="input mono"
                  placeholder="https://github.com/org/repo.git o ruta local"
                  value={remote}
                  onChange={(e) => {
                    remoteTouchedRef.current = true;
                    setRemoteTouched(true);
                    setRemote(e.target.value);
                  }}
                  disabled={busy}
                />
                <button
                  className="btn small"
                  disabled={busy || (!remoteTouched && remote === (status?.remoteUrl ?? ""))}
                  onClick={() => void saveRemote()}
                >
                  Guardar remoto
                </button>
              </div>
              <p className="muted small">
                Sin credenciales en la URL: el token se lee solo en el servidor
                (<code>FRAGUA_GITHUB_TOKEN</code> / <code>GITHUB_TOKEN</code>) y nunca se
                muestra ni se audita.
              </p>
            </>
          ) : (
            <p className="muted small mono">{status?.remoteUrl ?? "(sin remoto)"}</p>
          )}
        </div>

        <div className="merge-section">
          <span className="section-label">Historial de sprints</span>
          {sprints.length === 0 ? (
            <p className="muted small">Aún no se ha abierto ningún sprint.</p>
          ) : (
            <div className="model-list">
              {sprints.map((s) => (
                <div key={s.id} className="merge-card">
                  <div className="model-name">
                    <span>
                      {s.tag} · {s.name}
                    </span>
                    <span className={`pill small ${s.status === "active" ? "ok" : ""}`}>
                      {s.status === "active" ? "activo" : "cerrado"}
                    </span>
                  </div>
                  <div className="merge-meta">
                    <span>rama {s.branch}</span>
                    <span>
                      abierto por {s.startedByName ?? s.startedBy} ·{" "}
                      {new Date(s.startedAt).toLocaleString()}
                    </span>
                    {s.closedAt && (
                      <span>
                        cerrado por {s.closedByName ?? s.closedBy ?? "?"} ·{" "}
                        {new Date(s.closedAt).toLocaleString()}
                      </span>
                    )}
                    {s.mergeCommit && (
                      <span className="mono">merge {s.mergeCommit.slice(0, 8)}</span>
                    )}
                    {s.codeownersCommit && (
                      <span className="mono">CODEOWNERS {s.codeownersCommit.slice(0, 8)}</span>
                    )}
                    {s.backupPath && <span className="mono">backup {s.backupPath}</span>}
                  </div>
                  {s.status === "closed" && (
                    <>
                      <div className="row gap wrap">
                        {s.pushStages.map((st) => (
                          <span
                            key={st.stage}
                            className={`pill small ${
                              st.status === "ok" ? "ok" : st.status === "error" ? "bad" : ""
                            }`}
                            title={st.error ?? st.ref}
                          >
                            {STAGE_LABEL[st.stage] ?? st.stage}: {st.status}
                          </span>
                        ))}
                        {canAdmin && (
                          <button
                            className="btn small"
                            disabled={busy || !status?.remoteUrl}
                            onClick={() => void push(s)}
                            title={
                              status?.remoteUrl
                                ? "Publicar o reanudar las etapas pendientes en el remoto"
                                : "Configura primero un remoto"
                            }
                          >
                            {s.pushStages.every((st) => st.status === "ok")
                              ? "Re-publicar"
                              : "Publicar / reanudar push"}
                          </button>
                        )}
                      </div>
                      {s.pushStages
                        .filter((st) => st.status === "error" && st.error)
                        .map((st) => (
                          <div key={`${st.stage}-err`} className="error-text small">
                            {st.stage}: {st.error}
                          </div>
                        ))}
                    </>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
