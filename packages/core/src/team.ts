import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { homeDir } from "./config.js";
import { defaultBranch, initProjectRepo } from "./worktree.js";

export type ProjectRole = "owner" | "admin" | "member";

/** Rol global del servidor. No depende del proyecto. */
export type ServerRole = "owner" | "admin" | "member";

export interface TeamUser {
  id: string;
  email: string;
  name: string;
  serverRole: ServerRole;
  created: string;
}

export interface TeamUserRecord extends TeamUser {
  passwordHash: string;
}

export interface Project {
  id: string;
  name: string;
  ownerId: string;
  /** Directorio real del proyecto (repositorio git propio). */
  workspacePath: string;
  /** Rama base del proyecto (por defecto `main`). */
  defaultBranch: string;
  /** Rama donde se integran las tareas del sprint (F2.5). */
  sprintBranch: string;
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
  serverRole?: ServerRole;
}

/** Invitación para crear una cuenta. Sin email, sirve para cualquiera. */
export interface Invite {
  token: string;
  email: string | null;
  role: ServerRole;
  createdBy: string;
  created: string;
  expires: string;
  usedBy: string | null;
  usedAt: string | null;
}

export interface CreateInviteInput {
  createdBy: string;
  email?: string | null;
  role?: ServerRole;
  ttlMs?: number;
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
        server_role   TEXT NOT NULL DEFAULT 'member',
        created       TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS projects (
        id        TEXT PRIMARY KEY,
        name      TEXT NOT NULL,
        owner_id  TEXT NOT NULL REFERENCES users(id),
        workspace_path TEXT,
        default_branch TEXT NOT NULL DEFAULT 'main',
        sprint_branch  TEXT NOT NULL DEFAULT 'sprint',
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

      CREATE TABLE IF NOT EXISTS invites (
        token      TEXT PRIMARY KEY,
        email      TEXT,
        role       TEXT NOT NULL DEFAULT 'member',
        created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created    TEXT NOT NULL,
        expires    TEXT NOT NULL,
        used_by    TEXT REFERENCES users(id) ON DELETE SET NULL,
        used_at    TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_invites_created ON invites(created);
    `);

    // Migración: DBs creadas antes de token_version.
    const columns = this.db.prepare("PRAGMA table_info(users)").all() as unknown as Array<{
      name: string;
    }>;
    if (!columns.some((c) => c.name === "token_version")) {
      this.db.exec("ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0");
    }
    if (!columns.some((c) => c.name === "server_role")) {
      this.db.exec("ALTER TABLE users ADD COLUMN server_role TEXT NOT NULL DEFAULT 'member'");
    }
    const projectColumns = new Set(
      (
        this.db.prepare("PRAGMA table_info(projects)").all() as unknown as Array<{
          name: string;
        }>
      ).map((c) => c.name),
    );
    if (!projectColumns.has("workspace_path")) {
      this.db.exec("ALTER TABLE projects ADD COLUMN workspace_path TEXT");
    }
    if (!projectColumns.has("default_branch")) {
      this.db.exec(
        "ALTER TABLE projects ADD COLUMN default_branch TEXT NOT NULL DEFAULT 'main'",
      );
    }
    if (!projectColumns.has("sprint_branch")) {
      this.db.exec(
        "ALTER TABLE projects ADD COLUMN sprint_branch TEXT NOT NULL DEFAULT 'sprint'",
      );
    }

    // Migración: proyectos anteriores a F2.1 sin repositorio propio. Se les
    // asigna `%APPDATA%/fragua/projects/<id>` y se inicializa el repo git.
    const legacyProjects = this.db
      .prepare("SELECT id FROM projects WHERE workspace_path IS NULL OR workspace_path = ''")
      .all() as unknown as Array<{ id: string }>;
    for (const row of legacyProjects) {
      const workspacePath = path.join(homeDir(), "projects", row.id);
      try {
        initProjectRepo(workspacePath);
      } catch {
        // Si git no está disponible, la ruta queda asignada y las tareas
        // avisarán al intentar crear el worktree.
      }
      this.db
        .prepare("UPDATE projects SET workspace_path = ? WHERE id = ?")
        .run(workspacePath, row.id);
    }

    // Migración: en instalaciones anteriores el primer usuario pasa a owner.
    const owners = this.db
      .prepare("SELECT COUNT(*) AS n FROM users WHERE server_role = 'owner'")
      .get() as { n: number };
    if (Number(owners.n) === 0) {
      const oldest = this.db
        .prepare("SELECT id FROM users ORDER BY created LIMIT 1")
        .get() as { id: string } | undefined;
      if (oldest) {
        this.db
          .prepare("UPDATE users SET server_role = 'owner' WHERE id = ?")
          .run(oldest.id);
      }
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
      serverRole: input.serverRole ?? "member",
      created: new Date().toISOString(),
    };
    this.db
      .prepare(
        "INSERT INTO users (id, email, name, password_hash, server_role, created) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        user.id,
        user.email,
        user.name,
        input.passwordHash,
        user.serverRole ?? "member",
        user.created,
      );
    return user;
  }

  getUser(id: string): TeamUser | undefined {
    const row = this.db
      .prepare(
        "SELECT id, email, name, server_role AS serverRole, created FROM users WHERE id = ?",
      )
      .get(id) as TeamUser | undefined;
    return row;
  }

  getUserByEmail(email: string): TeamUserRecord | undefined {
    const row = this.db
      .prepare(
        "SELECT id, email, name, server_role AS serverRole, created, password_hash AS passwordHash FROM users WHERE email = ?",
      )
      .get(normalizeEmail(email)) as TeamUserRecord | undefined;
    return row;
  }

  listUsers(): TeamUser[] {
    return this.db
      .prepare(
        "SELECT id, email, name, server_role AS serverRole, created FROM users ORDER BY created",
      )
      .all() as unknown as TeamUser[];
  }

  deleteUser(id: string): void {
    this.db.prepare("DELETE FROM users WHERE id = ?").run(id);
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

  createProject(name: string, ownerId: string, workspacePath?: string): Project {
    const id = newId("prj");
    const resolvedWorkspace = path.resolve(
      workspacePath?.trim() || path.join(homeDir(), "projects", id),
    );
    if (!initProjectRepo(resolvedWorkspace)) {
      throw new Error(
        `No se pudo inicializar el repositorio git del proyecto en ${resolvedWorkspace} (¿está instalado git?)`,
      );
    }
    const project: Project = {
      id,
      name: name.trim(),
      ownerId,
      workspacePath: resolvedWorkspace,
      defaultBranch: defaultBranch(resolvedWorkspace),
      sprintBranch: "sprint",
      created: new Date().toISOString(),
    };
    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          "INSERT INTO projects (id, name, owner_id, workspace_path, default_branch, sprint_branch, created) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          project.id,
          project.name,
          project.ownerId,
          project.workspacePath,
          project.defaultBranch,
          project.sprintBranch,
          project.created,
        );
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
        `SELECT p.id, p.name, p.owner_id AS ownerId, p.workspace_path AS workspacePath,
                p.default_branch AS defaultBranch, p.sprint_branch AS sprintBranch,
                p.created, m.role
           FROM projects p
           JOIN members m ON m.project_id = p.id
          WHERE m.user_id = ?
          ORDER BY p.created DESC`,
      )
      .all(userId) as unknown as ProjectWithRole[];
  }

  getProject(id: string): Project | undefined {
    return this.db
      .prepare(
        `SELECT id, name, owner_id AS ownerId, workspace_path AS workspacePath,
                default_branch AS defaultBranch, sprint_branch AS sprintBranch,
                created
           FROM projects WHERE id = ?`,
      )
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
        `SELECT u.id, u.email, u.name, u.created, u.server_role AS serverRole, m.role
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
      serverRole: ServerRole;
      role: ProjectRole;
    }>;
    return rows.map((r) => ({
      user: { id: r.id, email: r.email, name: r.name, created: r.created, serverRole: r.serverRole },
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

  // --- Invitaciones --------------------------------------------------------

  createInvite(input: CreateInviteInput): Invite {
    const created = new Date();
    const invite: Invite = {
      token: randomBytes(24).toString("base64url"),
      email: input.email ? normalizeEmail(input.email) : null,
      role: input.role === "admin" ? "admin" : "member",
      createdBy: input.createdBy,
      created: created.toISOString(),
      expires: new Date(created.getTime() + (input.ttlMs ?? 7 * 24 * 60 * 60_000)).toISOString(),
      usedBy: null,
      usedAt: null,
    };
    this.db
      .prepare(
        "INSERT INTO invites (token, email, role, created_by, created, expires, used_by, used_at) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)",
      )
      .run(
        invite.token,
        invite.email,
        invite.role,
        invite.createdBy,
        invite.created,
        invite.expires,
      );
    return invite;
  }

  getInvite(token: string): Invite | undefined {
    const row = this.db
      .prepare(
        `SELECT token, email, role, created_by AS createdBy, created, expires,
                used_by AS usedBy, used_at AS usedAt
           FROM invites WHERE token = ?`,
      )
      .get(token) as Invite | undefined;
    return row;
  }

  listInvites(): Invite[] {
    return this.db
      .prepare(
        `SELECT token, email, role, created_by AS createdBy, created, expires,
                used_by AS usedBy, used_at AS usedAt
           FROM invites ORDER BY created DESC LIMIT 50`,
      )
      .all() as unknown as Invite[];
  }

  /** Marca la invitación como usada. Devuelve `false` si ya estaba usada. */
  consumeInvite(token: string, userId: string): boolean {
    const result = this.db
      .prepare(
        "UPDATE invites SET used_by = ?, used_at = ? WHERE token = ? AND used_by IS NULL",
      )
      .run(userId, new Date().toISOString(), token);
    return Number(result.changes) > 0;
  }

  revokeInvite(token: string): boolean {
    const result = this.db.prepare("DELETE FROM invites WHERE token = ?").run(token);
    return Number(result.changes) > 0;
  }

  close(): void {
    this.db.close();
  }
}
