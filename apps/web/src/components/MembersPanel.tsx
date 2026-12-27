import { useEffect, useState } from "react";
import { api } from "../api.js";
import type { Invite, ProjectMember, ProjectRole, ServerRole } from "../types.js";

export function MembersPanel({
  open,
  projectName,
  role,
  serverRole,
  members,
  onClose,
  onAdd,
  onRemove,
  onUpdateProfile,
}: {
  open: boolean;
  projectName: string;
  role: ProjectRole | null;
  serverRole: ServerRole | null;
  members: ProjectMember[];
  onClose: () => void;
  onAdd: (email: string, role: ProjectRole) => Promise<void>;
  onRemove: (userId: string) => Promise<void>;
  onUpdateProfile: (
    userId: string,
    patch: { specialties?: string[]; capabilities?: string[] },
  ) => Promise<void>;
}) {
  const [email, setEmail] = useState("");
  const [newRole, setNewRole] = useState<ProjectRole>("member");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editSpecialties, setEditSpecialties] = useState("");
  const [editCapabilities, setEditCapabilities] = useState("");

  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<ServerRole>("member");
  const [invites, setInvites] = useState<Invite[]>([]);
  const [inviteLink, setInviteLink] = useState<string | null>(null);
  const [inviteBusy, setInviteBusy] = useState(false);

  const canManage = role === "owner" || role === "admin";
  const canInvite = serverRole === "owner" || serverRole === "admin";

  useEffect(() => {
    if (!open || !canInvite) return;
    void api
      .invites()
      .then(({ invites: list }) => setInvites(list))
      .catch(() => undefined);
  }, [open, canInvite]);

  if (!open) return null;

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

  const splitList = (raw: string) =>
    raw
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);

  const startEdit = (m: ProjectMember) => {
    setEditingId(m.user.id);
    setEditSpecialties(m.specialties.join(", "));
    setEditCapabilities(m.capabilities.join(", "));
    setError(null);
  };

  const saveProfile = async (userId: string) => {
    setBusy(true);
    setError(null);
    try {
      await onUpdateProfile(userId, {
        specialties: splitList(editSpecialties),
        capabilities: splitList(editCapabilities),
      });
      setEditingId(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const refreshInvites = async () => {
    const { invites: list } = await api.invites();
    setInvites(list);
  };

  const createInvite = async () => {
    if (inviteBusy) return;
    setInviteBusy(true);
    setError(null);
    try {
      const { invite } = await api.createInvite(inviteEmail.trim(), inviteRole);
      setInviteLink(`${window.location.origin}/?invite=${encodeURIComponent(invite.token)}`);
      setInviteEmail("");
      await refreshInvites();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setInviteBusy(false);
    }
  };

  const revokeInvite = async (token: string) => {
    setInviteBusy(true);
    setError(null);
    try {
      await api.revokeInvite(token);
      setInviteLink((current) => (current?.includes(token) ? null : current));
      await refreshInvites();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setInviteBusy(false);
    }
  };

  const copy = (text: string) => {
    void navigator.clipboard?.writeText(text);
  };

  const active = invites.filter(
    (invite) => !invite.usedBy && new Date(invite.expires).getTime() > Date.now(),
  );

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
                  {m.user.serverRole !== "member" && (
                    <span className="pill small">servidor: {m.user.serverRole}</span>
                  )}
                </div>
                <div className="muted small">{m.user.email}</div>
                {(m.specialties.length > 0 || m.capabilities.length > 0) && (
                  <div className="row gap wrap" style={{ marginTop: 4 }}>
                    {m.specialties.map((s) => (
                      <span key={`sp-${s}`} className="pill small" title="Especialidad">
                        {s}
                      </span>
                    ))}
                    {m.capabilities.map((c) => (
                      <span key={`cap-${c}`} className="pill small ok" title="Capacidad de aprobación">
                        {c}
                      </span>
                    ))}
                  </div>
                )}
                {editingId === m.user.id && (
                  <div className="row gap wrap" style={{ marginTop: 6 }}>
                    <input
                      className="input"
                      placeholder="especialidades (ej. backend, dba)"
                      value={editSpecialties}
                      onChange={(e) => setEditSpecialties(e.target.value)}
                    />
                    <input
                      className="input"
                      placeholder="capacidades (ej. approve:merge)"
                      value={editCapabilities}
                      onChange={(e) => setEditCapabilities(e.target.value)}
                    />
                    <button
                      className="btn small primary"
                      disabled={busy}
                      onClick={() => void saveProfile(m.user.id)}
                    >
                      Guardar
                    </button>
                    <button
                      className="btn small ghost"
                      disabled={busy}
                      onClick={() => setEditingId(null)}
                    >
                      Cancelar
                    </button>
                  </div>
                )}
              </div>
              <div className="model-actions">
                {canManage && editingId !== m.user.id && (
                  <button
                    className="btn small ghost"
                    disabled={busy}
                    onClick={() => startEdit(m)}
                    title="Editar especialidades y capacidades de aprobación"
                  >
                    Perfil
                  </button>
                )}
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
            <div className="section-label">Añadir al proyecto</div>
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
              El usuario debe tener cuenta. Si no, genera una invitación al servidor.
            </p>
          </div>
        ) : (
          <p className="muted small">Solo owner/admin pueden gestionar miembros.</p>
        )}

        {canInvite && (
          <div className="custom">
            <div className="section-label">Invitación al servidor</div>
            <div className="row gap wrap">
              <input
                className="input"
                placeholder="email (opcional)"
                value={inviteEmail}
                onChange={(e) => setInviteEmail(e.target.value)}
              />
              <select
                className="select"
                value={inviteRole}
                onChange={(e) => setInviteRole(e.target.value as ServerRole)}
              >
                <option value="member">member</option>
                <option value="admin">admin</option>
              </select>
              <button className="btn" disabled={inviteBusy} onClick={() => void createInvite()}>
                Generar enlace
              </button>
            </div>
            <p className="muted small">
              El registro está cerrado. Comparte el enlace con la persona invitada.
            </p>

            {inviteLink && (
              <div className="row gap wrap">
                <input className="input" readOnly value={inviteLink} />
                <button className="btn small" onClick={() => copy(inviteLink)}>
                  Copiar
                </button>
              </div>
            )}

            {active.length > 0 && (
              <div className="model-list">
                {active.map((invite) => (
                  <div key={invite.token} className="model-card">
                    <div className="model-info">
                      <div className="model-name">
                        <span>{invite.email ?? "cualquier email"}</span>
                        <span className="pill small">{invite.role}</span>
                      </div>
                      <div className="muted small">
                        caduca {new Date(invite.expires).toLocaleDateString()}
                      </div>
                    </div>
                    <div className="model-actions">
                      <button
                        className="btn small ghost"
                        onClick={() =>
                          copy(
                            `${window.location.origin}/?invite=${encodeURIComponent(invite.token)}`,
                          )
                        }
                      >
                        Copiar
                      </button>
                      <button
                        className="btn small danger"
                        disabled={inviteBusy}
                        onClick={() => void revokeInvite(invite.token)}
                      >
                        Revocar
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {error && <div className="error-text small">{error}</div>}
      </div>
    </div>
  );
}
