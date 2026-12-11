import { useState } from "react";
import type { ProjectMember, ProjectRole } from "../types.js";

export function MembersPanel({
  open,
  projectName,
  role,
  members,
  onClose,
  onAdd,
  onRemove,
}: {
  open: boolean;
  projectName: string;
  role: ProjectRole | null;
  members: ProjectMember[];
  onClose: () => void;
  onAdd: (email: string, role: ProjectRole) => Promise<void>;
  onRemove: (userId: string) => Promise<void>;
}) {
  const [email, setEmail] = useState("");
  const [newRole, setNewRole] = useState<ProjectRole>("member");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) return null;

  const canManage = role === "owner" || role === "admin";

  const add = async () => {
    if (!email.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onAdd(email.trim(), newRole);
      setEmail("");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (userId: string) => {
    setBusy(true);
    setError(null);
    try {
      await onRemove(userId);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="overlay" onClick={onClose}>
      <div className="drawer" onClick={(e) => e.stopPropagation()}>
        <header className="drawer-head">
          <h2>Miembros · {projectName}</h2>
          <button className="icon-btn" onClick={onClose}>
            ×
          </button>
        </header>

        <div className="model-list">
          {members.map((m) => (
            <div key={m.user.id} className="model-card">
              <div className="model-info">
                <div className="model-name">
                  <span>{m.user.name}</span>
                  <span className={`pill ${m.role === "owner" ? "ok" : ""}`}>
                    {m.role}
                  </span>
                </div>
                <div className="muted small">{m.user.email}</div>
              </div>
              <div className="model-actions">
                {canManage && m.role !== "owner" && (
                  <button
                    className="btn small danger"
                    disabled={busy}
                    onClick={() => void remove(m.user.id)}
                  >
                    Quitar
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>

        {canManage ? (
          <div className="custom">
            <div className="section-label">Invitar usuario</div>
            <div className="row gap wrap">
              <input
                className="input"
                placeholder="email@equipo.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void add();
                }}
              />
              <select
                className="select"
                value={newRole}
                onChange={(e) => setNewRole(e.target.value as ProjectRole)}
              >
                <option value="member">member</option>
                <option value="admin">admin</option>
              </select>
              <button className="btn" disabled={busy || !email.trim()} onClick={() => void add()}>
                Añadir
              </button>
            </div>
            <p className="muted small">
              El usuario debe tener cuenta. Si no, pídele que se registre primero.
            </p>
          </div>
        ) : (
          <p className="muted small">Solo owner/admin pueden gestionar miembros.</p>
        )}

        {error && <div className="error-text small">{error}</div>}
      </div>
    </div>
  );
}
