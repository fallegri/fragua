import { useCallback, useEffect, useState } from "react";
import { api } from "../api.js";
import type {
  AuditEntry,
  FileClaim,
  ProjectMember,
  ProjectRole,
  ServerRole,
} from "../types.js";

const REFRESH_MS = 5000;

export function ClaimsPanel({
  open,
  projectId,
  projectName,
  role,
  serverRole,
  members,
  currentUserId,
  onClose,
}: {
  open: boolean;
  projectId: string;
  projectName: string;
  role: ProjectRole | null;
  serverRole: ServerRole | null;
  members: ProjectMember[];
  currentUserId: string | null;
  onClose: () => void;
}) {
  const [claims, setClaims] = useState<FileClaim[]>([]);
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const canAdmin = role === "owner" || role === "admin" || serverRole === "owner" || serverRole === "admin";

  const refresh = useCallback(async () => {
    if (!open || !projectId) return;
    try {
      const res = await api.claims(projectId);
      setClaims(res.claims);
      if (canAdmin) {
        const log = await api.audit(projectId, 30);
        setAudit(log.entries);
      } else {
        setAudit([]);
      }
    } catch (err) {
      setError((err as Error).message);
    }
  }, [open, projectId, canAdmin]);

  useEffect(() => {
    if (!open || !projectId) return;
    setError(null);
    setNotice(null);
    void refresh();
    const timer = setInterval(() => void refresh(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [open, projectId, refresh]);

  if (!open) return null;

  const memberOf = (userId: string) => members.find((m) => m.user.id === userId);

  const release = async (claim: FileClaim) => {
    const own = claim.userId === currentUserId;
    let reason: string | undefined;
    if (!own) {
      if (!canAdmin) return;
      const value = window.prompt(
        `Motivo para romper el claim de «${claim.pathKey}» (break-glass, queda auditado):`,
      );
      if (!value?.trim()) {
        setError("motivo obligatorio para romper un claim ajeno");
        return;
      }
      reason = value.trim();
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.releaseClaim(projectId, claim.pathKey, reason);
      setNotice(
        own
          ? `Claim liberado: ${claim.pathKey}`
          : `Claim roto (auditado): ${claim.pathKey}`,
      );
      await refresh();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const requestHandoff = async (claim: FileClaim) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.requestClaim(projectId, claim.pathKey);
      setNotice(`Relevo solicitado para ${claim.pathKey} (auditado)`);
      await refresh();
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
          <h2>Claims · {projectName}</h2>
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
          Quién edita qué en este proyecto. Los claims caducan por TTL si no se renuevan; solo
          un admin puede romper uno ajeno con motivo.
        </p>

        {claims.length === 0 && (
          <p className="muted small">No hay claims activos. Se reservan al escribir archivos.</p>
        )}

        <div className="model-list">
          {claims.map((claim) => {
            const holder = memberOf(claim.userId);
            const own = claim.userId === currentUserId;
            const expiresIn = Math.max(
              0,
              Math.round((new Date(claim.expires).getTime() - Date.now()) / 60000),
            );
            return (
              <div key={`${claim.pathKey}:${claim.sessionId}`} className="model-card">
                <div className="model-info">
                  <div className="model-name">
                    <code>{claim.pathKey}</code>
                    {claim.reason === "hotspot" && (
                      <span className="pill warn small">hotspot</span>
                    )}
                    {claim.ownerKind === "agent" && (
                      <span className="pill small">agente</span>
                    )}
                  </div>
                  <div className="muted small">
                    {holder ? `${holder.user.name} (${holder.role})` : claim.userId} · tarea{" "}
                    {claim.sessionId} · caduca en ~{expiresIn} min
                  </div>
                  <div className="muted small">
                    desde {new Date(claim.acquired).toLocaleTimeString()} · renovado{" "}
                    {new Date(claim.renewed).toLocaleTimeString()}
                  </div>
                </div>
                <div className="model-actions row gap">
                  {!own && (
                    <button
                      className="btn small ghost"
                      disabled={busy}
                      onClick={() => void requestHandoff(claim)}
                      title="Pide al titular que libere el claim (queda auditado)"
                    >
                      Pedir relevo
                    </button>
                  )}
                  {(own || canAdmin) && (
                    <button
                      className="btn small danger"
                      disabled={busy}
                      onClick={() => void release(claim)}
                    >
                      {own ? "Liberar" : "Romper"}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {canAdmin && audit.length > 0 && (
          <details>
            <summary className="section-label">Auditoría reciente ({audit.length})</summary>
            <div className="model-list">
              {audit.map((entry) => (
                <div key={entry.id} className="model-card">
                  <div className="model-info">
                    <div className="model-name">
                      <span>{entry.action}</span>
                      <span className="pill small">{new Date(entry.at).toLocaleTimeString()}</span>
                    </div>
                    <div className="muted small">
                      {entry.detail.length > 200 ? `${entry.detail.slice(0, 200)}…` : entry.detail}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </details>
        )}

        {notice && <div className="pill ok small">{notice}</div>}
        {error && <div className="error-text small">{error}</div>}
      </div>
    </div>
  );
}
