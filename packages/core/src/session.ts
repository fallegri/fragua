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
  }

  create(input: { model: string; mode: Mode; title?: string }): Session {
    const now = new Date().toISOString();
    const session: Session = {
      id: `ses_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
      title: input.title?.trim() || "Nueva sesión",
      model: input.model,
      mode: input.mode,
      created: now,
      updated: now,
    };
    this.db
      .prepare(
        "INSERT INTO sessions (id, title, model, mode, created, updated) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(session.id, session.title, session.model, session.mode, now, now);
    return session;
  }

  list(): Session[] {
    return this.db
      .prepare("SELECT * FROM sessions ORDER BY updated DESC")
      .all() as unknown as Session[];
  }

  get(id: string): Session | undefined {
    return this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as
      | Session
      | undefined;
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
