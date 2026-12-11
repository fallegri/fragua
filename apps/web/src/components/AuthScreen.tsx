import { useState } from "react";
import { api } from "../api.js";
import type { User } from "../types.js";

export function AuthScreen({
  bootstrap,
  onAuthed,
  onContinueLocal,
}: {
  bootstrap: boolean;
  onAuthed: (user: User) => void;
  onContinueLocal: () => void;
}) {
  const [mode, setMode] = useState<"login" | "register">(
    bootstrap ? "register" : "login",
  );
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
          ? await api.register(email, name, password)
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

        {error && <div className="error-text small">{error}</div>}

        <button className="btn primary" type="submit" disabled={loading}>
          {loading
            ? "Procesando…"
            : mode === "register"
              ? "Crear cuenta"
              : "Entrar"}
        </button>

        <div className="row gap wrap">
          {!bootstrap && (
            <button
              className="btn ghost"
              type="button"
              onClick={() => {
                setError(null);
                setMode(mode === "login" ? "register" : "login");
              }}
            >
              {mode === "login" ? "Crear cuenta" : "Ya tengo cuenta"}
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
