import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type ProjectRole = "owner" | "admin" | "member";

export interface TeamUser {
  id: string;
  email: string;
  name: string;
  created: string;
}

export interface TeamUserRecord extends TeamUser {
  passwordHash: string;
}

export interface Project {
  id: string;
  name: string;
  ownerId: string;
  created: string;
}

export interface ProjectWithRole extends Project {
  role: ProjectRole;
}

export interface ProjectMembership {
  projectId: string;
  userId: string;
  role: ProjectRole;
}

export interface MemberView {
  user: TeamUser;
  role: ProjectRole;
}

export interface CreateUserInput {
  email: string;
  name: string;
  passwordHash: string;
}

function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Persistencia de usuarios, proyectos y miembros (SQLite).
 *
 * Independiente de `SessionStore`: usa su propio archivo `team.db`. Un usuario
 * existe a nivel global; los roles se asignan por proyecto.
 */
export class TeamStore {
  private db: DatabaseSync;

  constructor(file: string) {
    mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS users (
        id            TEXT PRIMARY KEY,
        email         TEXT NOT NULL UNIQUE,
        name          TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        token_version INTEGER NOT NULL DEFAULT 0,
        created       TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS projects (
        id        TEXT PRIMARY KEY,
        name      TEXT NOT NULL,
        owner_id  TEXT NOT NULL REFERENCES users(id),
        created   TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS members (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role       TEXT NOT NULL,
        created    TEXT NOT NULL,
        PRIMARY KEY (project_id, user_id)
      );

      CREATE INDEX IF NOT EXISTS idx_members_user ON members(user_id);
    `);

    // Migración: DBs creadas antes de token_version.
    const columns = this.db.prepare("PRAGMA table_info(users)").all() as unknown as Array<{
      name: string;
    }>;
    if (!columns.some((c) => c.name === "token_version")) {
      this.db.exec("ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0");
    }
  }

  // --- Usuarios ------------------------------------------------------------

  hasUsers(): boolean {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number };
    return Number(row.n) > 0;
  }

  countUsers(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number };
    return Number(row.n);
  }

  createUser(input: CreateUserInput): TeamUser {
    const email = normalizeEmail(input.email);
    const user: TeamUser = {
      id: newId("usr"),
      email,
      name: input.name.trim() || email.split("@")[0] || "usuario",
      created: new Date().toISOString(),
    };
    this.db
      .prepare(
        "INSERT INTO users (id, email, name, password_hash, created) VALUES (?, ?, ?, ?, ?)",
      )
      .run(user.id, user.email, user.name, input.passwordHash, user.created);
    return user;
  }

  getUser(id: string): TeamUser | undefined {
    const row = this.db
      .prepare("SELECT id, email, name, created FROM users WHERE id = ?")
      .get(id) as TeamUser | undefined;
    return row;
  }

  getUserByEmail(email: string): TeamUserRecord | undefined {
    const row = this.db
      .prepare(
        "SELECT id, email, name, created, password_hash AS passwordHash FROM users WHERE email = ?",
      )
      .get(normalizeEmail(email)) as TeamUserRecord | undefined;
    return row;
  }

  listUsers(): TeamUser[] {
    return this.db
      .prepare("SELECT id, email, name, created FROM users ORDER BY created")
      .all() as unknown as TeamUser[];
  }

  tokenVersion(userId: string): number {
    const row = this.db
      .prepare("SELECT token_version AS v FROM users WHERE id = ?")
      .get(userId) as { v: number } | undefined;
    return Number(row?.v ?? 0);
  }

  /** Invalida todas las sesiones del usuario. */
  bumpTokenVersion(userId: string): number {
    this.db
      .prepare("UPDATE users SET token_version = token_version + 1 WHERE id = ?")
      .run(userId);
    return this.tokenVersion(userId);
  }

  // --- Proyectos -----------------------------------------------------------

  createProject(name: string, ownerId: string): Project {
    const project: Project = {
      id: newId("prj"),
      name: name.trim(),
      ownerId,
      created: new Date().toISOString(),
    };
    this.db.exec("BEGIN");
    try {
      this.db
        .prepare("INSERT INTO projects (id, name, owner_id, created) VALUES (?, ?, ?, ?)")
        .run(project.id, project.name, project.ownerId, project.created);
      this.db
        .prepare(
          "INSERT INTO members (project_id, user_id, role, created) VALUES (?, ?, ?, ?)",
        )
        .run(project.id, ownerId, "owner", project.created);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return project;
  }

  listProjectsForUser(userId: string): ProjectWithRole[] {
    return this.db
      .prepare(
        `SELECT p.id, p.name, p.owner_id AS ownerId, p.created, m.role
           FROM projects p
           JOIN members m ON m.project_id = p.id
          WHERE m.user_id = ?
          ORDER BY p.created DESC`,
      )
      .all(userId) as unknown as ProjectWithRole[];
  }

  getProject(id: string): Project | undefined {
    return this.db
      .prepare("SELECT id, name, owner_id AS ownerId, created FROM projects WHERE id = ?")
      .get(id) as Project | undefined;
  }

  // --- Miembros ------------------------------------------------------------

  getMembership(projectId: string, userId: string): ProjectMembership | undefined {
    return this.db
      .prepare(
        "SELECT project_id AS projectId, user_id AS userId, role FROM members WHERE project_id = ? AND user_id = ?",
      )
      .get(projectId, userId) as ProjectMembership | undefined;
  }

  listMembers(projectId: string): MemberView[] {
    const rows = this.db
      .prepare(
        `SELECT u.id, u.email, u.name, u.created, m.role
           FROM members m
           JOIN users u ON u.id = m.user_id
          WHERE m.project_id = ?
          ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, u.name`,
      )
      .all(projectId) as unknown as Array<{
      id: string;
      email: string;
      name: string;
      created: string;
      role: ProjectRole;
    }>;
    return rows.map((r) => ({
      user: { id: r.id, email: r.email, name: r.name, created: r.created },
      role: r.role,
    }));
  }

  addMember(projectId: string, userId: string, role: ProjectRole): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO members (project_id, user_id, role, created)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(project_id, user_id) DO UPDATE SET role = excluded.role`,
      )
      .run(projectId, userId, role, now);
  }

  removeMember(projectId: string, userId: string): void {
    this.db
      .prepare("DELETE FROM members WHERE project_id = ? AND user_id = ?")
      .run(projectId, userId);
  }

  close(): void {
    this.db.close();
  }
}
