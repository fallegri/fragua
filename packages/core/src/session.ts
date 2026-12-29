import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { configureSqlite } from "./sqlite.js";
import type { ChatMessage, Mode } from "./types.js";

export type SessionStatus = "open" | "running" | "review" | "merged" | "discarded";

export interface Session {
  id: string;
  title: string;
  model: string;
  mode: Mode;
  /** Usuario dueño de la sesión. `null` = creada en modo local sin cuentas. */
  ownerId: string | null;
  /** Proyecto al que pertenece la tarea (F2.1). `null` si es una sesión suelta. */
  projectId: string | null;
  /** Worktree git propio de la tarea, si pertenece a un proyecto. */
  worktreePath: string | null;
  branch: string | null;
  baseBranch: string | null;
  /** Quién ejecuta: usuario humano o agente. */
  actorId: string | null;
  actorKind: "human" | "agent";
  /** Alcance serializado (`writeSet`/`readSet`/`denySet`/tools). F2.2 lo aplica. */
  scopeJson: string | null;
  status: SessionStatus;
  created: string;
  updated: string;
}

export function newSessionId(): string {
  return `ses_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

const COLUMNS = `id, title, model, mode, owner_id AS ownerId, project_id AS projectId,
  worktree_path AS worktreePath, branch, base_branch AS baseBranch,
  actor_id AS actorId, actor_kind AS actorKind, scope_json AS scopeJson,
  status, created, updated`;

export class SessionStore {
  private db: DatabaseSync;

  constructor(file: string) {
    mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    configureSqlite(this.db, { foreignKeys: false });
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        model TEXT NOT NULL,
        mode TEXT NOT NULL,
        owner_id TEXT,
        project_id TEXT,
        worktree_path TEXT,
        branch TEXT,
        base_branch TEXT,
        actor_id TEXT,
        actor_kind TEXT DEFAULT 'human',
        scope_json TEXT,
        status TEXT NOT NULL DEFAULT 'open',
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

    // Migración: columnas añadidas en F2.1 (y dueño de F1).
    const columns = new Set(
      (
        this.db.prepare("PRAGMA table_info(sessions)").all() as {
          name: string;
        }[]
      ).map((column) => column.name),
    );
    const added: [string, string][] = [
      ["owner_id", "TEXT"],
      ["project_id", "TEXT"],
      ["worktree_path", "TEXT"],
      ["branch", "TEXT"],
      ["base_branch", "TEXT"],
      ["actor_id", "TEXT"],
      ["actor_kind", "TEXT DEFAULT 'human'"],
      ["scope_json", "TEXT"],
      ["status", "TEXT NOT NULL DEFAULT 'open'"],
    ];
    for (const [name, definition] of added) {
      if (!columns.has(name)) {
        this.db.exec(`ALTER TABLE sessions ADD COLUMN ${name} ${definition}`);
      }
    }
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_sessions_owner ON sessions(owner_id, updated)",
    );
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id, updated)",
    );
  }

  create(input: {
    id?: string;
    model: string;
    mode: Mode;
    title?: string;
    ownerId?: string | null;
    projectId?: string | null;
    worktreePath?: string | null;
    branch?: string | null;
    baseBranch?: string | null;
    actorId?: string | null;
    actorKind?: "human" | "agent";
    scopeJson?: string | null;
    status?: SessionStatus;
  }): Session {
    const now = new Date().toISOString();
    const session: Session = {
      id: input.id ?? newSessionId(),
      title: input.title?.trim() || "Nueva sesión",
      model: input.model,
      mode: input.mode,
      ownerId: input.ownerId ?? null,
      projectId: input.projectId ?? null,
      worktreePath: input.worktreePath ?? null,
      branch: input.branch ?? null,
      baseBranch: input.baseBranch ?? null,
      actorId: input.actorId ?? null,
      actorKind: input.actorKind ?? "human",
      scopeJson: input.scopeJson ?? null,
      status: input.status ?? "open",
      created: now,
      updated: now,
    };
    this.db
      .prepare(
        `INSERT INTO sessions (
          id, title, model, mode, owner_id, project_id, worktree_path, branch,
          base_branch, actor_id, actor_kind, scope_json, status, created, updated
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        session.id,
        session.title,
        session.model,
        session.mode,
        session.ownerId,
        session.projectId,
        session.worktreePath,
        session.branch,
        session.baseBranch,
        session.actorId,
        session.actorKind,
        session.scopeJson,
        session.status,
        now,
        now,
      );
    return session;
  }

  /**
   * Sesiones del usuario. Con `ownerId = null` devuelve las de modo local.
   * Si se pasan `projectIds`, incluye también las tareas de esos proyectos.
   */
  list(ownerId: string | null = null, projectIds: string[] = []): Session[] {
    if (ownerId === null) {
      return this.db
        .prepare(
          `SELECT ${COLUMNS} FROM sessions WHERE owner_id IS NULL ORDER BY updated DESC`,
        )
        .all() as unknown as Session[];
    }
    if (projectIds.length) {
      const placeholders = projectIds.map(() => "?").join(", ");
      return this.db
        .prepare(
          `SELECT ${COLUMNS} FROM sessions
            WHERE owner_id = ? OR project_id IN (${placeholders})
            ORDER BY updated DESC`,
        )
        .all(ownerId, ...projectIds) as unknown as Session[];
    }
    return this.db
      .prepare(`SELECT ${COLUMNS} FROM sessions WHERE owner_id = ? ORDER BY updated DESC`)
      .all(ownerId) as unknown as Session[];
  }

  listByProject(projectId: string): Session[] {
    return this.db
      .prepare(
        `SELECT ${COLUMNS} FROM sessions WHERE project_id = ? ORDER BY updated DESC`,
      )
      .all(projectId) as unknown as Session[];
  }

  get(id: string): Session | undefined {
    return this.db
      .prepare(`SELECT ${COLUMNS} FROM sessions WHERE id = ?`)
      .get(id) as unknown as Session | undefined;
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

  update(
    id: string,
    patch: Partial<Pick<Session, "title" | "model" | "mode" | "status">>,
  ): void {
    const current = this.get(id);
    if (!current) throw new Error(`Sesión no encontrada: ${id}`);
    const next = { ...current, ...patch, updated: new Date().toISOString() };
    this.db
      .prepare(
        "UPDATE sessions SET title = ?, model = ?, mode = ?, status = ?, updated = ? WHERE id = ?",
      )
      .run(next.title, next.model, next.mode, next.status, next.updated, id);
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
