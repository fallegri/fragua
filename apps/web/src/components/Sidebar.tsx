import type { Session } from "../types.js";

export function Sidebar({
  sessions,
  currentId,
  currentUserId,
  workspace,
  autoApprove,
  canAdmin,
  onNew,
  onSelect,
  onDelete,
  onOpenModels,
  onEditWorkspace,
  onToggleAutoApprove,
}: {
  sessions: Session[];
  currentId?: string;
  currentUserId: string | null;
  workspace: string;
  autoApprove: boolean;
  canAdmin: boolean;
  onNew: () => void;
  onSelect: (id: string) => void;
  onDelete: (id: string) => void;
  onOpenModels: () => void;
  onEditWorkspace: () => void;
  onToggleAutoApprove: () => void;
}) {
  return (
    <aside className="sidebar">
      <div className="brand">
        <span className="logo">⌘</span>
        <span>fragua</span>
        <span className="tag">local-first</span>
      </div>

      <button className="btn primary new-session" onClick={onNew}>
        + Nueva sesión
      </button>

      <div className="section-label">Sesiones</div>
      <div className="sessions">
        {sessions.length === 0 && <div className="muted small pad">Sin sesiones</div>}
        {sessions.map((s) => (
          <div
            key={s.id}
            className={`session ${s.id === currentId ? "active" : ""}`}
            onClick={() => onSelect(s.id)}
          >
            <div className="session-main">
              <span className="session-title">{s.title}</span>
              <span
                className="session-meta"
                title={s.projectId ? "Chat compartido del proyecto" : undefined}
              >
                {s.mode} · {s.model.split("/").pop()}
                {s.projectId ? " · compartido" : ""}
              </span>
            </div>
            {(currentUserId ? s.ownerId === currentUserId : !s.ownerId) && (
              <button
                className="icon-btn"
                title="Eliminar"
                onClick={(e) => {
                  e.stopPropagation();
                  onDelete(s.id);
                }}
              >
                ×
              </button>
            )}
          </div>
        ))}
      </div>

      <div className="sidebar-footer">
        {canAdmin ? (
          <>
            <button className="btn ghost wide" onClick={onOpenModels}>
              ⚙ Modelos locales
            </button>
            <button className="workspace" onClick={onEditWorkspace} title="Cambiar workspace">
              <span className="dot-live" /> {workspace || "sin workspace"}
            </button>
            <label className="toggle">
              <input type="checkbox" checked={autoApprove} onChange={onToggleAutoApprove} />
              <span>Aprobar todo automáticamente</span>
            </label>
          </>
        ) : (
          <>
            <div className="workspace" title="Workspace del servidor">
              <span className="dot-live" /> {workspace || "sin workspace"}
            </div>
            <p className="muted small pad">La configuración la gestiona el owner.</p>
          </>
        )}
      </div>
    </aside>
  );
}
