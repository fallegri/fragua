import { useState } from "react";
import { api } from "../api.js";
import type { User } from "../types.js";

export function AuthScreen({
  bootstrap,
  invite,
  sessionNotice,
  onAuthed,
  onContinueLocal,
}: {
  bootstrap: boolean;
  invite?: string | null;
  /** Aviso externo (p. ej. sesión caducada o servidor caído al arrancar). */
  sessionNotice?: string | null;
  onAuthed: (user: User) => void;
  onContinueLocal: () => void;
}) {
  const [mode, setMode] = useState<"login" | "register">(
    bootstrap || invite ? "register" : "login",
  );
  const [inviteCode, setInviteCode] = useState(invite ?? "");
  const [showInvite, setShowInvite] = useState(false);
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading) return;
    setLoading(true);
    setError(null);
    try {
      const { user } =
        mode === "register"
          ? await api.register(
              email,
              name,
              password,
              bootstrap ? undefined : inviteCode.trim(),
            )
          : await api.login(email, password);
      onAuthed(user);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="auth-screen">
      <form className="auth-card" onSubmit={submit}>
        <h1>fragua</h1>
        <p className="muted small">
          {bootstrap
            ? "Crea la cuenta del owner del equipo. Después podrás invitar a más usuarios."
            : mode === "register"
              ? "Completa la invitación para crear tu cuenta."
              : "Inicia sesión para continuar."}
        </p>

        {mode === "register" && (
          <input
            className="input"
            placeholder="Nombre"
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoComplete="name"
          />
        )}
        <input
          className="input"
          type="email"
          placeholder="Email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          autoComplete="email"
          required
        />
        <input
          className="input"
          type="password"
          placeholder={mode === "register" ? "Contraseña (mín. 8)" : "Contraseña"}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoComplete={mode === "register" ? "new-password" : "current-password"}
          required
        />

        {mode === "register" && !bootstrap && (
          <input
            className="input"
            placeholder="Código de invitación"
            value={inviteCode}
            onChange={(e) => setInviteCode(e.target.value)}
            autoComplete="off"
            required
          />
        )}

        {(error || sessionNotice) && (
          <div className="error-text small">{error ?? sessionNotice}</div>
        )}

        <button className="btn primary" type="submit" disabled={loading}>
          {loading
            ? "Procesando…"
            : mode === "register"
              ? "Crear cuenta"
              : "Entrar"}
        </button>

        <div className="row gap wrap">
          {!bootstrap && mode === "login" && !showInvite && (
            <button
              className="btn ghost"
              type="button"
              onClick={() => setShowInvite(true)}
            >
              Tengo una invitación
            </button>
          )}
          {!bootstrap && mode === "login" && showInvite && (
            <input
              className="input"
              placeholder="Pega el código de invitación"
              value={inviteCode}
              onChange={(e) => setInviteCode(e.target.value)}
              autoComplete="off"
            />
          )}
          {!bootstrap && mode === "login" && showInvite && (
            <button
              className="btn"
              type="button"
              disabled={!inviteCode.trim()}
              onClick={() => {
                setError(null);
                setMode("register");
              }}
            >
              Continuar
            </button>
          )}
          {!bootstrap && mode === "register" && (
            <button
              className="btn ghost"
              type="button"
              onClick={() => {
                setError(null);
                setMode("login");
              }}
            >
              Volver a iniciar sesión
            </button>
          )}
          {bootstrap && (
            <button className="btn ghost" type="button" onClick={onContinueLocal}>
              Continuar en modo local
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
