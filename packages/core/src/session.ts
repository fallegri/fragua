import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ChatMessage, Mode } from "./types.js";

export interface Session {
  id: string;
  title: string;
  model: string;
  mode: Mode;
  /** Usuario dueño de la sesión. `null` = creada en modo local sin cuentas. */
  ownerId: string | null;
  created: string;
  updated: string;
}

export class SessionStore {
  private db: DatabaseSync;

  constructor(file: string) {
    mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        model TEXT NOT NULL,
        mode TEXT NOT NULL,
        created TEXT NOT NULL,
        updated TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        payload TEXT NOT NULL,
        created TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, seq);
    `);

    // Migración: las sesiones anteriores a las cuentas no tienen dueño.
    const columns = this.db.prepare("PRAGMA table_info(sessions)").all() as {
      name: string;
    }[];
    if (!columns.some((column) => column.name === "owner_id")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN owner_id TEXT");
    }
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_sessions_owner ON sessions(owner_id, updated)",
    );
  }

  create(input: {
    model: string;
    mode: Mode;
    title?: string;
    ownerId?: string | null;
  }): Session {
    const now = new Date().toISOString();
    const session: Session = {
      id: `ses_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
      title: input.title?.trim() || "Nueva sesión",
      model: input.model,
      mode: input.mode,
      ownerId: input.ownerId ?? null,
      created: now,
      updated: now,
    };
    this.db
      .prepare(
        "INSERT INTO sessions (id, title, model, mode, owner_id, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        session.id,
        session.title,
        session.model,
        session.mode,
        session.ownerId,
        now,
        now,
      );
    return session;
  }

  /** Sesiones del usuario. Con `ownerId = null` devuelve las de modo local. */
  list(ownerId: string | null = null): Session[] {
    const rows =
      ownerId === null
        ? this.db
            .prepare(
              "SELECT id, title, model, mode, owner_id AS ownerId, created, updated FROM sessions WHERE owner_id IS NULL ORDER BY updated DESC",
            )
            .all()
        : this.db
            .prepare(
              "SELECT id, title, model, mode, owner_id AS ownerId, created, updated FROM sessions WHERE owner_id = ? ORDER BY updated DESC",
            )
            .all(ownerId);
    return rows as unknown as Session[];
  }

  get(id: string): Session | undefined {
    return this.db
      .prepare(
        "SELECT id, title, model, mode, owner_id AS ownerId, created, updated FROM sessions WHERE id = ?",
      )
      .get(id) as Session | undefined;
  }

  /**
   * Las sesiones creadas antes del primer registro pasan a ser del owner: son
   * las conversaciones que ya existían en este equipo y no deben quedar
   * huérfanas ni visibles para todo el mundo.
   */
  adoptOrphans(ownerId: string): number {
    const result = this.db
      .prepare("UPDATE sessions SET owner_id = ? WHERE owner_id IS NULL")
      .run(ownerId);
    return Number(result.changes);
  }

  update(id: string, patch: Partial<Pick<Session, "title" | "model" | "mode">>): void {
    const current = this.get(id);
    if (!current) throw new Error(`Sesión no encontrada: ${id}`);
    const next = { ...current, ...patch, updated: new Date().toISOString() };
    this.db
      .prepare("UPDATE sessions SET title = ?, model = ?, mode = ?, updated = ? WHERE id = ?")
      .run(next.title, next.model, next.mode, next.updated, id);
  }

  append(sessionId: string, message: ChatMessage): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM messages WHERE session_id = ?")
      .get(sessionId) as { seq: number };
    const seq = Number(row.seq) + 1;
    const now = new Date().toISOString();
    this.db
      .prepare(
        "INSERT INTO messages (session_id, seq, payload, created) VALUES (?, ?, ?, ?)",
      )
      .run(sessionId, seq, JSON.stringify(message), now);
    this.db.prepare("UPDATE sessions SET updated = ? WHERE id = ?").run(now, sessionId);
    return seq;
  }

  messages(sessionId: string): ChatMessage[] {
    const rows = this.db
      .prepare("SELECT payload FROM messages WHERE session_id = ? ORDER BY seq")
      .all(sessionId) as { payload: string }[];
    return rows.map((r) => JSON.parse(r.payload) as ChatMessage);
  }

  delete(id: string): void {
    this.db.prepare("DELETE FROM messages WHERE session_id = ?").run(id);
    this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
  }

  close(): void {
    this.db.close();
  }
}
