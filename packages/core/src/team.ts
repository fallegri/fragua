import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { homeDir } from "./config.js";
import { configureSqlite } from "./sqlite.js";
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
  /** Remoto opcional de GitHub (o mirror git local) para publicar sprints. */
  remoteUrl: string | null;
  created: string;
}

export interface ProjectWithRole extends Project {
  role: ProjectRole;
}

export interface ProjectMembership {
  projectId: string;
  userId: string;
  role: ProjectRole;
  /** Etiquetas de especialidad (no otorgan permisos por sí solas). */
  specialties: string[];
  /** Capacidades de aprobación (`approve:merge`, `approve:schema`, ...). */
  capabilities: string[];
}

export interface MemberView {
  user: TeamUser;
  role: ProjectRole;
  specialties: string[];
  capabilities: string[];
}

export interface MemberProfilePatch {
  role?: ProjectRole;
  specialties?: string[];
  capabilities?: string[];
}

/** Petición de ampliación temporal del writeSet de una tarea (F2.4). */
export interface ScopeExpansion {
  id: string;
  projectId: string;
  sessionId: string;
  requestedBy: string;
  paths: string[];
  reason: string;
  /** Dominios del manifiesto que cubren las rutas pedidas. */
  requiredDomains: string[];
  status: "pending" | "approved" | "rejected";
  created: string;
  decidedBy: string | null;
  decidedAt: string | null;
  expiresAt: string | null;
}

export type SprintStatus = "active" | "closed";

/** Etapas del push a GitHub/mirror al publicar un sprint cerrado (F2.5). */
export type SprintPushStageName = "main" | "tag" | "sprint";

export interface SprintPushStageState {
  status: "pending" | "ok" | "error";
  at: string | null;
  error: string | null;
}

/** Sprint del proyecto: agrupa tareas en una rama y se consolida con tag. */
export interface Sprint {
  id: string;
  projectId: string;
  number: number;
  name: string;
  branch: string;
  targetBranch: string;
  tag: string;
  status: SprintStatus;
  startedBy: string;
  startedAt: string;
  closedBy: string | null;
  closedAt: string | null;
  mergeCommit: string | null;
  backupPath: string | null;
  codeownersCommit: string | null;
  /** JSON con el estado de cada etapa del push (`main`, `tag`, `sprint`). */
  pushStatus: string;
}

export type SprintPatch = Partial<
  Pick<
    Sprint,
    | "status"
    | "closedBy"
    | "closedAt"
    | "mergeCommit"
    | "backupPath"
    | "codeownersCommit"
    | "pushStatus"
  >
>;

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

export type ClaimMode = "exclusive" | "shared";

/** Claim de escritura sobre una ruta normalizada (F2.2). */
export interface FileClaim {
  projectId: string;
  pathKey: string;
  ownerKind: "human" | "agent";
  userId: string;
  sessionId: string;
  mode: ClaimMode;
  reason: string | null;
  acquired: string;
  renewed: string;
  expires: string;
}

export interface AcquireClaimInput {
  projectId: string;
  pathKey: string;
  ownerKind?: "human" | "agent";
  userId: string;
  sessionId: string;
  mode?: ClaimMode;
  reason?: string | null;
  ttlMs?: number;
}

export interface AuditEntry {
  id: number;
  at: string;
  projectId: string | null;
  userId: string | null;
  sessionId: string | null;
  action: string;
  detail: string;
}

/** Fila de `llm_routing_events` (F5): auditoría del Circuit Breaker. */
export interface LlmRoutingEvent {
  id: string;
  projectId: string | null;
  sessionId: string | null;
  userId: string | null;
  taskId: string | null;
  phase: "design" | "code" | "ocr" | "speech";
  localAttempts: number;
  escalated: boolean;
  escalationReason: "lint_error" | "type_error" | "test_failure" | "none";
  modelUsed: string;
  tokensIn: number;
  tokensOut: number;
  createdAt: string;
}

export interface LlmRoutingEventInput {
  projectId?: string | null;
  sessionId?: string | null;
  userId?: string | null;
  taskId?: string | null;
  phase?: "design" | "code" | "ocr" | "speech";
  localAttempts: number;
  escalated: boolean;
  escalationReason: "lint_error" | "type_error" | "test_failure" | "none";
  modelUsed: string;
  tokensIn?: number;
  tokensOut?: number;
}

export interface LlmRoutingStats {
  total: number;
  escalated: number;
  escalationRate: number;
  byReason: Record<string, number>;
}

/** Estado de un merge request en la cola (F2.3). */
export type MergeStatus =
  | "open"
  | "queued"
  | "checking"
  | "merged"
  | "conflict"
  | "rejected";

export type MergeDecision = "approve" | "reject";

export interface MergeRequest {
  id: string;
  projectId: string;
  sessionId: string;
  authorId: string;
  sourceBranch: string;
  targetBranch: string;
  status: MergeStatus;
  /** JSON con el diff stat (archivos, altas, bajas). */
  diffStat: string | null;
  /** JSON con la lista de archivos en conflicto. */
  conflictFiles: string | null;
  /** Salida agregada de los checks del merge. */
  checkOutput: string | null;
  lastError: string | null;
  queuedAt: string | null;
  created: string;
  updated: string;
  mergedAt: string | null;
}

export interface MergeApproval {
  mergeId: string;
  userId: string;
  decision: MergeDecision;
  created: string;
  updated: string;
}

export type MergeRequestPatch = Partial<
  Pick<
    MergeRequest,
    | "status"
    | "diffStat"
    | "conflictFiles"
    | "checkOutput"
    | "lastError"
    | "queuedAt"
    | "mergedAt"
  >
>;

/**
 * Normaliza una ruta de claim: minúsculas, `/`, sin `./` ni `/` inicial.
 * En Windows es obligatorio para que `Src\Auth.ts` y `src/auth.ts` colisionen.
 */
export function normalizeClaimKey(p: string): string {
  return p
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+/g, "/")
    .toLowerCase();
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
    configureSqlite(this.db);
    this.db.exec(`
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
        remote_url     TEXT,
        created   TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS members (
        project_id        TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role              TEXT NOT NULL,
        specialties       TEXT NOT NULL DEFAULT '[]',
        capabilities      TEXT NOT NULL DEFAULT '[]',
        created           TEXT NOT NULL,
        PRIMARY KEY (project_id, user_id)
      );

      CREATE INDEX IF NOT EXISTS idx_members_user ON members(user_id);

      CREATE TABLE IF NOT EXISTS scope_expansions (
        id               TEXT PRIMARY KEY,
        project_id       TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        session_id       TEXT NOT NULL,
        requested_by     TEXT NOT NULL,
        paths            TEXT NOT NULL,
        reason           TEXT NOT NULL,
        required_domains TEXT NOT NULL DEFAULT '[]',
        status           TEXT NOT NULL DEFAULT 'pending',
        created          TEXT NOT NULL,
        decided_by       TEXT,
        decided_at       TEXT,
        expires_at       TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_expansions_session
        ON scope_expansions(session_id, status, expires_at);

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

      CREATE TABLE IF NOT EXISTS file_claims (
        project_id TEXT NOT NULL,
        path_key   TEXT NOT NULL,
        owner_kind TEXT NOT NULL DEFAULT 'human',
        user_id    TEXT NOT NULL,
        session_id TEXT NOT NULL,
        mode       TEXT NOT NULL DEFAULT 'exclusive',
        reason     TEXT,
        acquired   TEXT NOT NULL,
        renewed    TEXT NOT NULL,
        expires    TEXT NOT NULL,
        PRIMARY KEY (project_id, path_key)
      );
      CREATE INDEX IF NOT EXISTS idx_claims_session ON file_claims(session_id);
      CREATE INDEX IF NOT EXISTS idx_claims_project ON file_claims(project_id);

      CREATE TABLE IF NOT EXISTS audit_log (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        at         TEXT NOT NULL,
        project_id TEXT,
        user_id    TEXT,
        session_id TEXT,
        action     TEXT NOT NULL,
        detail     TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_project ON audit_log(project_id, id);

      CREATE TABLE IF NOT EXISTS merge_requests (
        id             TEXT PRIMARY KEY,
        project_id     TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        session_id     TEXT NOT NULL,
        author_id      TEXT NOT NULL,
        source_branch  TEXT NOT NULL,
        target_branch  TEXT NOT NULL,
        status         TEXT NOT NULL DEFAULT 'open',
        diff_stat      TEXT,
        conflict_files TEXT,
        check_output   TEXT,
        last_error     TEXT,
        queued_at      TEXT,
        created        TEXT NOT NULL,
        updated        TEXT NOT NULL,
        merged_at      TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_merges_project
        ON merge_requests(project_id, status, queued_at);
      CREATE INDEX IF NOT EXISTS idx_merges_session ON merge_requests(session_id);

      CREATE TABLE IF NOT EXISTS merge_approvals (
        merge_id  TEXT NOT NULL REFERENCES merge_requests(id) ON DELETE CASCADE,
        user_id   TEXT NOT NULL,
        decision  TEXT NOT NULL,
        created   TEXT NOT NULL,
        updated   TEXT NOT NULL,
        PRIMARY KEY (merge_id, user_id)
      );

      CREATE TABLE IF NOT EXISTS sprints (
        id                 TEXT PRIMARY KEY,
        project_id         TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        number             INTEGER NOT NULL,
        name               TEXT NOT NULL,
        branch             TEXT NOT NULL,
        target_branch      TEXT NOT NULL,
        tag                TEXT NOT NULL,
        status             TEXT NOT NULL DEFAULT 'active',
        started_by         TEXT NOT NULL,
        started_at         TEXT NOT NULL,
        closed_by          TEXT,
        closed_at          TEXT,
        merge_commit       TEXT,
        backup_path        TEXT,
        codeowners_commit  TEXT,
        push_status        TEXT NOT NULL DEFAULT '{}',
        UNIQUE (project_id, number)
      );
      CREATE INDEX IF NOT EXISTS idx_sprints_project ON sprints(project_id, number);

      CREATE TABLE IF NOT EXISTS llm_routing_events (
        id                TEXT PRIMARY KEY,
        project_id        TEXT,
        session_id        TEXT,
        user_id           TEXT,
        task_id           TEXT,
        phase             TEXT NOT NULL DEFAULT 'code',
        local_attempts    INTEGER NOT NULL DEFAULT 0,
        escalated         INTEGER NOT NULL DEFAULT 0,
        escalation_reason TEXT NOT NULL DEFAULT 'none',
        model_used        TEXT NOT NULL DEFAULT '',
        tokens_in         INTEGER NOT NULL DEFAULT 0,
        tokens_out        INTEGER NOT NULL DEFAULT 0,
        created_at        TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_routing_session
        ON llm_routing_events(session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_routing_project
        ON llm_routing_events(project_id, created_at);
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
    if (!projectColumns.has("remote_url")) {
      this.db.exec("ALTER TABLE projects ADD COLUMN remote_url TEXT");
    }
    const memberColumns = new Set(
      (
        this.db.prepare("PRAGMA table_info(members)").all() as unknown as Array<{
          name: string;
        }>
      ).map((c) => c.name),
    );
    if (!memberColumns.has("specialties")) {
      this.db.exec("ALTER TABLE members ADD COLUMN specialties TEXT NOT NULL DEFAULT '[]'");
    }
    if (!memberColumns.has("capabilities")) {
      this.db.exec("ALTER TABLE members ADD COLUMN capabilities TEXT NOT NULL DEFAULT '[]'");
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
      remoteUrl: null,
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
                p.remote_url AS remoteUrl, p.created, m.role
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
                remote_url AS remoteUrl, created
           FROM projects WHERE id = ?`,
      )
      .get(id) as Project | undefined;
  }

  // --- Miembros ------------------------------------------------------------

  private parseStringList(raw: string | null | undefined): string[] {
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((v): v is string => typeof v === "string");
    } catch {
      return [];
    }
  }

  getMembership(projectId: string, userId: string): ProjectMembership | undefined {
    const row = this.db
      .prepare(
        `SELECT project_id AS projectId, user_id AS userId, role, specialties, capabilities
           FROM members WHERE project_id = ? AND user_id = ?`,
      )
      .get(projectId, userId) as
      | {
          projectId: string;
          userId: string;
          role: ProjectRole;
          specialties: string | null;
          capabilities: string | null;
        }
      | undefined;
    if (!row) return undefined;
    return {
      projectId: row.projectId,
      userId: row.userId,
      role: row.role,
      specialties: this.parseStringList(row.specialties),
      capabilities: this.parseStringList(row.capabilities),
    };
  }

  listMembers(projectId: string): MemberView[] {
    const rows = this.db
      .prepare(
        `SELECT u.id, u.email, u.name, u.created, u.server_role AS serverRole,
                m.role, m.specialties, m.capabilities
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
      specialties: string | null;
      capabilities: string | null;
    }>;
    return rows.map((r) => ({
      user: { id: r.id, email: r.email, name: r.name, created: r.created, serverRole: r.serverRole },
      role: r.role,
      specialties: this.parseStringList(r.specialties),
      capabilities: this.parseStringList(r.capabilities),
    }));
  }

  addMember(
    projectId: string,
    userId: string,
    role: ProjectRole,
    profile?: { specialties?: string[]; capabilities?: string[] },
  ): void {
    const now = new Date().toISOString();
    const existing = this.db
      .prepare(
        "SELECT specialties, capabilities FROM members WHERE project_id = ? AND user_id = ?",
      )
      .get(projectId, userId) as
      | { specialties: string | null; capabilities: string | null }
      | undefined;
    const specialties =
      profile?.specialties !== undefined
        ? profile.specialties
        : this.parseStringList(existing?.specialties);
    const capabilities =
      profile?.capabilities !== undefined
        ? profile.capabilities
        : this.parseStringList(existing?.capabilities);
    this.db
      .prepare(
        `INSERT INTO members (project_id, user_id, role, specialties, capabilities, created)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id, user_id) DO UPDATE SET
           role = excluded.role,
           specialties = excluded.specialties,
           capabilities = excluded.capabilities`,
      )
      .run(
        projectId,
        userId,
        role,
        JSON.stringify(specialties),
        JSON.stringify(capabilities),
        now,
      );
  }

  /** Actualiza rol y/o perfil (especialidades/capacidades) de un miembro. */
  updateMemberProfile(
    projectId: string,
    userId: string,
    patch: MemberProfilePatch,
  ): MemberView | undefined {
    const current = this.getMembership(projectId, userId);
    if (!current) return undefined;
    const role = patch.role ?? current.role;
    const specialties = patch.specialties ?? current.specialties;
    const capabilities = patch.capabilities ?? current.capabilities;
    this.db
      .prepare(
        `UPDATE members SET role = ?, specialties = ?, capabilities = ?
          WHERE project_id = ? AND user_id = ?`,
      )
      .run(
        role,
        JSON.stringify(specialties),
        JSON.stringify(capabilities),
        projectId,
        userId,
      );
    return this.listMembers(projectId).find((m) => m.user.id === userId);
  }

  removeMember(projectId: string, userId: string): void {
    this.db
      .prepare("DELETE FROM members WHERE project_id = ? AND user_id = ?")
      .run(projectId, userId);
  }

  // --- Ampliaciones de alcance (F2.4) --------------------------------------

  createScopeExpansion(input: {
    projectId: string;
    sessionId: string;
    requestedBy: string;
    paths: string[];
    reason: string;
    requiredDomains: string[];
  }): ScopeExpansion {
    const expansion: ScopeExpansion = {
      id: newId("exp"),
      projectId: input.projectId,
      sessionId: input.sessionId,
      requestedBy: input.requestedBy,
      paths: input.paths,
      reason: input.reason,
      requiredDomains: input.requiredDomains,
      status: "pending",
      created: new Date().toISOString(),
      decidedBy: null,
      decidedAt: null,
      expiresAt: null,
    };
    this.db
      .prepare(
        `INSERT INTO scope_expansions (
           id, project_id, session_id, requested_by, paths, reason,
           required_domains, status, created, decided_by, decided_at, expires_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL, NULL, NULL)`,
      )
      .run(
        expansion.id,
        expansion.projectId,
        expansion.sessionId,
        expansion.requestedBy,
        JSON.stringify(expansion.paths),
        expansion.reason,
        JSON.stringify(expansion.requiredDomains),
        expansion.created,
      );
    return expansion;
  }

  private rowToExpansion(row: {
    id: string;
    project_id: string;
    session_id: string;
    requested_by: string;
    paths: string;
    reason: string;
    required_domains: string;
    status: string;
    created: string;
    decided_by: string | null;
    decided_at: string | null;
    expires_at: string | null;
  }): ScopeExpansion {
    return {
      id: row.id,
      projectId: row.project_id,
      sessionId: row.session_id,
      requestedBy: row.requested_by,
      paths: this.parseStringList(row.paths),
      reason: row.reason,
      requiredDomains: this.parseStringList(row.required_domains),
      status: row.status as ScopeExpansion["status"],
      created: row.created,
      decidedBy: row.decided_by,
      decidedAt: row.decided_at,
      expiresAt: row.expires_at,
    };
  }

  getScopeExpansion(id: string): ScopeExpansion | undefined {
    const row = this.db
      .prepare(
        `SELECT id, project_id, session_id, requested_by, paths, reason,
                required_domains, status, created, decided_by, decided_at, expires_at
           FROM scope_expansions WHERE id = ?`,
      )
      .get(id) as
      | {
          id: string;
          project_id: string;
          session_id: string;
          requested_by: string;
          paths: string;
          reason: string;
          required_domains: string;
          status: string;
          created: string;
          decided_by: string | null;
          decided_at: string | null;
          expires_at: string | null;
        }
      | undefined;
    return row ? this.rowToExpansion(row) : undefined;
  }

  listScopeExpansions(sessionId: string): ScopeExpansion[] {
    const rows = this.db
      .prepare(
        `SELECT id, project_id, session_id, requested_by, paths, reason,
                required_domains, status, created, decided_by, decided_at, expires_at
           FROM scope_expansions WHERE session_id = ? ORDER BY created DESC, id DESC`,
      )
      .all(sessionId) as unknown as Array<{
      id: string;
      project_id: string;
      session_id: string;
      requested_by: string;
      paths: string;
      reason: string;
      required_domains: string;
      status: string;
      created: string;
      decided_by: string | null;
      decided_at: string | null;
      expires_at: string | null;
    }>;
    return rows.map((row) => this.rowToExpansion(row));
  }

  decideScopeExpansion(
    id: string,
    decision: "approved" | "rejected",
    decidedBy: string,
    expiresAt: string | null,
  ): ScopeExpansion {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE scope_expansions
            SET status = ?, decided_by = ?, decided_at = ?, expires_at = ?
          WHERE id = ?`,
      )
      .run(decision, decidedBy, now, expiresAt, id);
    return this.getScopeExpansion(id)!;
  }

  /** Rutas de ampliaciones aprobadas y aún vigentes para una tarea. */
  activeScopeExpansionPaths(sessionId: string, now = new Date()): string[] {
    const nowIso = now.toISOString();
    const rows = this.db
      .prepare(
        `SELECT paths FROM scope_expansions
          WHERE session_id = ? AND status = 'approved' AND expires_at IS NOT NULL AND expires_at > ?`,
      )
      .all(sessionId, nowIso) as unknown as Array<{ paths: string }>;
    const out: string[] = [];
    for (const row of rows) {
      for (const p of this.parseStringList(row.paths)) {
        if (!out.includes(p)) out.push(p);
      }
    }
    return out;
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

  // --- Claims de archivos (F2.2) -------------------------------------------

  private deleteExpiredClaims(projectId?: string): void {
    const now = new Date().toISOString();
    if (projectId) {
      this.db
        .prepare("DELETE FROM file_claims WHERE project_id = ? AND expires <= ?")
        .run(projectId, now);
    } else {
      this.db.prepare("DELETE FROM file_claims WHERE expires <= ?").run(now);
    }
  }

  /**
   * Intenta adquirir (o renovar si ya es del mismo dueño) un claim de archivo.
   * Si está ocupado por otra tarea devuelve el titular para el backoff/aviso.
   */
  tryAcquireClaim(
    input: AcquireClaimInput,
  ): { ok: true; claim: FileClaim } | { ok: false; holder: FileClaim } {
    const now = new Date();
    const nowIso = now.toISOString();
    const expires = new Date(now.getTime() + (input.ttlMs ?? 30 * 60_000)).toISOString();
    const key = normalizeClaimKey(input.pathKey);
    this.db
      .prepare("DELETE FROM file_claims WHERE project_id = ? AND path_key = ? AND expires <= ?")
      .run(input.projectId, key, nowIso);

    const existing = this.db
      .prepare(
        `SELECT project_id AS projectId, path_key AS pathKey, owner_kind AS ownerKind,
                user_id AS userId, session_id AS sessionId, mode, reason,
                acquired, renewed, expires
           FROM file_claims WHERE project_id = ? AND path_key = ?`,
      )
      .get(input.projectId, key) as FileClaim | undefined;

    if (existing) {
      if (existing.sessionId === input.sessionId) {
        const reason = input.reason ?? existing.reason;
        this.db
          .prepare(
            `UPDATE file_claims
                SET renewed = ?, expires = ?, mode = ?, reason = ?
              WHERE project_id = ? AND path_key = ? AND session_id = ?`,
          )
          .run(
            nowIso,
            expires,
            input.mode ?? existing.mode,
            reason,
            input.projectId,
            key,
            input.sessionId,
          );
        return {
          ok: true,
          claim: { ...existing, renewed: nowIso, expires, mode: input.mode ?? existing.mode, reason },
        };
      }
      return { ok: false, holder: existing };
    }

    const claim: FileClaim = {
      projectId: input.projectId,
      pathKey: key,
      ownerKind: input.ownerKind ?? "human",
      userId: input.userId,
      sessionId: input.sessionId,
      mode: input.mode ?? "exclusive",
      reason: input.reason ?? null,
      acquired: nowIso,
      renewed: nowIso,
      expires,
    };
    this.db
      .prepare(
        `INSERT INTO file_claims (
           project_id, path_key, owner_kind, user_id, session_id, mode, reason,
           acquired, renewed, expires
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        claim.projectId,
        claim.pathKey,
        claim.ownerKind,
        claim.userId,
        claim.sessionId,
        claim.mode,
        claim.reason,
        claim.acquired,
        claim.renewed,
        claim.expires,
      );
    return { ok: true, claim };
  }

  getClaim(projectId: string, pathKey: string): FileClaim | undefined {
    this.deleteExpiredClaims(projectId);
    return this.db
      .prepare(
        `SELECT project_id AS projectId, path_key AS pathKey, owner_kind AS ownerKind,
                user_id AS userId, session_id AS sessionId, mode, reason,
                acquired, renewed, expires
           FROM file_claims WHERE project_id = ? AND path_key = ?`,
      )
      .get(projectId, normalizeClaimKey(pathKey)) as FileClaim | undefined;
  }

  listClaims(projectId: string): FileClaim[] {
    this.deleteExpiredClaims(projectId);
    return this.db
      .prepare(
        `SELECT project_id AS projectId, path_key AS pathKey, owner_kind AS ownerKind,
                user_id AS userId, session_id AS sessionId, mode, reason,
                acquired, renewed, expires
           FROM file_claims WHERE project_id = ? ORDER BY path_key`,
      )
      .all(projectId) as unknown as FileClaim[];
  }

  /** Renueva los claims vivos de una sesión (heartbeat del run). */
  renewClaimsForSession(sessionId: string, ttlMs = 30 * 60_000): number {
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const expires = new Date(now + ttlMs).toISOString();
    const result = this.db
      .prepare(
        "UPDATE file_claims SET renewed = ?, expires = ? WHERE session_id = ? AND expires > ?",
      )
      .run(nowIso, expires, sessionId, nowIso);
    return Number(result.changes);
  }

  releaseClaim(projectId: string, pathKey: string, sessionId: string): boolean {
    const result = this.db
      .prepare(
        "DELETE FROM file_claims WHERE project_id = ? AND path_key = ? AND session_id = ?",
      )
      .run(projectId, normalizeClaimKey(pathKey), sessionId);
    return Number(result.changes) > 0;
  }

  releaseClaimsForSession(sessionId: string): number {
    const result = this.db
      .prepare("DELETE FROM file_claims WHERE session_id = ?")
      .run(sessionId);
    return Number(result.changes);
  }

  /** Break-glass: elimina un claim aunque sea de otro titular (con auditoría aparte). */
  breakClaim(projectId: string, pathKey: string): FileClaim | undefined {
    const holder = this.getClaim(projectId, pathKey);
    if (!holder) return undefined;
    this.db
      .prepare("DELETE FROM file_claims WHERE project_id = ? AND path_key = ?")
      .run(projectId, holder.pathKey);
    return holder;
  }

  // --- Merge requests (F2.3) --------------------------------------------

  private readonly mergeColumns = `id, project_id AS projectId, session_id AS sessionId,
    author_id AS authorId, source_branch AS sourceBranch, target_branch AS targetBranch,
    status, diff_stat AS diffStat, conflict_files AS conflictFiles,
    check_output AS checkOutput, last_error AS lastError, queued_at AS queuedAt,
    created, updated, merged_at AS mergedAt`;

  createMergeRequest(input: {
    projectId: string;
    sessionId: string;
    authorId: string;
    sourceBranch: string;
    targetBranch: string;
    diffStat?: string | null;
  }): MergeRequest {
    const now = new Date().toISOString();
    const merge: MergeRequest = {
      id: newId("mr"),
      projectId: input.projectId,
      sessionId: input.sessionId,
      authorId: input.authorId,
      sourceBranch: input.sourceBranch,
      targetBranch: input.targetBranch,
      status: "open",
      diffStat: input.diffStat ?? null,
      conflictFiles: null,
      checkOutput: null,
      lastError: null,
      queuedAt: null,
      created: now,
      updated: now,
      mergedAt: null,
    };
    this.db
      .prepare(
        `INSERT INTO merge_requests (
           id, project_id, session_id, author_id, source_branch, target_branch,
           status, diff_stat, conflict_files, check_output, last_error,
           queued_at, created, updated, merged_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        merge.id,
        merge.projectId,
        merge.sessionId,
        merge.authorId,
        merge.sourceBranch,
        merge.targetBranch,
        merge.status,
        merge.diffStat,
        merge.conflictFiles,
        merge.checkOutput,
        merge.lastError,
        merge.queuedAt,
        merge.created,
        merge.updated,
        merge.mergedAt,
      );
    return merge;
  }

  getMergeRequest(id: string): MergeRequest | undefined {
    return this.db
      .prepare(`SELECT ${this.mergeColumns} FROM merge_requests WHERE id = ?`)
      .get(id) as MergeRequest | undefined;
  }

  listMergeRequests(projectId: string): MergeRequest[] {
    return this.db
      .prepare(
        `SELECT ${this.mergeColumns} FROM merge_requests
          WHERE project_id = ? ORDER BY created DESC, id DESC`,
      )
      .all(projectId) as unknown as MergeRequest[];
  }

  listMergeRequestsForSession(sessionId: string): MergeRequest[] {
    return this.db
      .prepare(
        `SELECT ${this.mergeColumns} FROM merge_requests
          WHERE session_id = ? ORDER BY created DESC, id DESC`,
      )
      .all(sessionId) as unknown as MergeRequest[];
  }

  nextQueuedMerge(projectId: string): MergeRequest | undefined {
    return this.db
      .prepare(
        `SELECT ${this.mergeColumns} FROM merge_requests
          WHERE project_id = ? AND status = 'queued'
          ORDER BY COALESCE(queued_at, created) ASC, id ASC
          LIMIT 1`,
      )
      .get(projectId) as MergeRequest | undefined;
  }

  updateMergeRequest(id: string, patch: MergeRequestPatch): MergeRequest {
    const current = this.getMergeRequest(id);
    if (!current) throw new Error(`Merge request no encontrado: ${id}`);
    const next: MergeRequest = {
      ...current,
      ...patch,
      updated: new Date().toISOString(),
    };
    this.db
      .prepare(
        `UPDATE merge_requests
            SET status = ?, diff_stat = ?, conflict_files = ?, check_output = ?,
                last_error = ?, queued_at = ?, updated = ?, merged_at = ?
          WHERE id = ?`,
      )
      .run(
        next.status,
        next.diffStat,
        next.conflictFiles,
        next.checkOutput,
        next.lastError,
        next.queuedAt,
        next.updated,
        next.mergedAt,
        id,
      );
    return next;
  }

  listMergeApprovals(mergeId: string): MergeApproval[] {
    return this.db
      .prepare(
        `SELECT merge_id AS mergeId, user_id AS userId, decision,
                created, updated
           FROM merge_approvals WHERE merge_id = ? ORDER BY updated DESC, user_id`,
      )
      .all(mergeId) as unknown as MergeApproval[];
  }

  setMergeApproval(mergeId: string, userId: string, decision: MergeDecision): MergeApproval {
    const now = new Date().toISOString();
    const existing = this.db
      .prepare(
        "SELECT created FROM merge_approvals WHERE merge_id = ? AND user_id = ?",
      )
      .get(mergeId, userId) as { created: string } | undefined;
    const approval: MergeApproval = {
      mergeId,
      userId,
      decision,
      created: existing?.created ?? now,
      updated: now,
    };
    this.db
      .prepare(
        `INSERT INTO merge_approvals (merge_id, user_id, decision, created, updated)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(merge_id, user_id)
         DO UPDATE SET decision = excluded.decision, updated = excluded.updated`,
      )
      .run(mergeId, userId, decision, approval.created, approval.updated);
    return approval;
  }

  hasCheckingMergeForSession(sessionId: string): boolean {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM merge_requests WHERE session_id = ? AND status = 'checking'",
      )
      .get(sessionId) as { n: number };
    return Number(row.n) > 0;
  }

  /** Descarta merges pendientes de una tarea (open/queued/conflict) al borrarla. */
  rejectPendingMergesForSession(sessionId: string, reason: string): number {
    const now = new Date().toISOString();
    const result = this.db
      .prepare(
        `UPDATE merge_requests
            SET status = 'rejected', last_error = ?, queued_at = NULL, updated = ?
          WHERE session_id = ? AND status IN ('open', 'queued', 'conflict')`,
      )
      .run(reason, now, sessionId);
    return Number(result.changes);
  }

  // --- Remoto y sprints (F2.5) ---------------------------------------------

  setProjectRemote(projectId: string, remoteUrl: string | null): void {
    this.db
      .prepare("UPDATE projects SET remote_url = ? WHERE id = ?")
      .run(remoteUrl, projectId);
  }

  private readonly sprintColumns = `id, project_id AS projectId, number, name, branch,
    target_branch AS targetBranch, tag, status, started_by AS startedBy, started_at AS startedAt,
    closed_by AS closedBy, closed_at AS closedAt, merge_commit AS mergeCommit,
    backup_path AS backupPath, codeowners_commit AS codeownersCommit,
    push_status AS pushStatus`;

  createSprint(input: {
    projectId: string;
    number: number;
    name: string;
    branch: string;
    targetBranch: string;
    tag: string;
    startedBy: string;
  }): Sprint {
    const sprint: Sprint = {
      id: newId("spr"),
      projectId: input.projectId,
      number: input.number,
      name: input.name,
      branch: input.branch,
      targetBranch: input.targetBranch,
      tag: input.tag,
      status: "active",
      startedBy: input.startedBy,
      startedAt: new Date().toISOString(),
      closedBy: null,
      closedAt: null,
      mergeCommit: null,
      backupPath: null,
      codeownersCommit: null,
      pushStatus: "{}",
    };
    this.db
      .prepare(
        `INSERT INTO sprints (
           id, project_id, number, name, branch, target_branch, tag, status,
           started_by, started_at, closed_by, closed_at, merge_commit,
           backup_path, codeowners_commit, push_status
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, '{}')`,
      )
      .run(
        sprint.id,
        sprint.projectId,
        sprint.number,
        sprint.name,
        sprint.branch,
        sprint.targetBranch,
        sprint.tag,
        sprint.status,
        sprint.startedBy,
        sprint.startedAt,
      );
    return sprint;
  }

  getSprint(id: string): Sprint | undefined {
    return this.db
      .prepare(`SELECT ${this.sprintColumns} FROM sprints WHERE id = ?`)
      .get(id) as Sprint | undefined;
  }

  getActiveSprint(projectId: string): Sprint | undefined {
    return this.db
      .prepare(
        `SELECT ${this.sprintColumns} FROM sprints
          WHERE project_id = ? AND status = 'active'
          ORDER BY number DESC LIMIT 1`,
      )
      .get(projectId) as Sprint | undefined;
  }

  listSprints(projectId: string): Sprint[] {
    return this.db
      .prepare(
        `SELECT ${this.sprintColumns} FROM sprints
          WHERE project_id = ? ORDER BY number DESC, id DESC`,
      )
      .all(projectId) as unknown as Sprint[];
  }

  updateSprint(id: string, patch: SprintPatch): Sprint {
    const current = this.getSprint(id);
    if (!current) throw new Error(`Sprint no encontrado: ${id}`);
    const next: Sprint = { ...current, ...patch };
    this.db
      .prepare(
        `UPDATE sprints
            SET status = ?, closed_by = ?, closed_at = ?, merge_commit = ?,
                backup_path = ?, codeowners_commit = ?, push_status = ?
          WHERE id = ?`,
      )
      .run(
        next.status,
        next.closedBy,
        next.closedAt,
        next.mergeCommit,
        next.backupPath,
        next.codeownersCommit,
        next.pushStatus,
        id,
      );
    return next;
  }

  // --- Auditoría -----------------------------------------------------------

  audit(input: {
    projectId?: string | null;
    userId?: string | null;
    sessionId?: string | null;
    action: string;
    detail: unknown;
  }): void {
    const detail =
      typeof input.detail === "string" ? input.detail : JSON.stringify(input.detail ?? {});
    this.db
      .prepare(
        "INSERT INTO audit_log (at, project_id, user_id, session_id, action, detail) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        new Date().toISOString(),
        input.projectId ?? null,
        input.userId ?? null,
        input.sessionId ?? null,
        input.action,
        detail,
      );
  }

  listAudit(projectId: string | null, limit = 200): AuditEntry[] {
    const capped = Math.min(1000, Math.max(1, limit));
    if (projectId) {
      return this.db
        .prepare(
          `SELECT id, at, project_id AS projectId, user_id AS userId,
                  session_id AS sessionId, action, detail
             FROM audit_log WHERE project_id = ? ORDER BY id DESC LIMIT ?`,
        )
        .all(projectId, capped) as unknown as AuditEntry[];
    }
    return this.db
      .prepare(
        `SELECT id, at, project_id AS projectId, user_id AS userId,
                session_id AS sessionId, action, detail
           FROM audit_log ORDER BY id DESC LIMIT ?`,
      )
      .all(capped) as unknown as AuditEntry[];
  }

  // --- Circuit Breaker: eventos de enrutamiento (F5) -----------------------

  recordRoutingEvent(input: LlmRoutingEventInput): LlmRoutingEvent {
    const id = `rte_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
    const createdAt = new Date().toISOString();
    const phase = input.phase ?? "code";
    const localAttempts = Math.max(0, Math.floor(input.localAttempts || 0));
    const escalated = input.escalated ? 1 : 0;
    const reason = input.escalationReason ?? "none";
    const tokensIn = Math.max(0, Math.floor(input.tokensIn ?? 0));
    const tokensOut = Math.max(0, Math.floor(input.tokensOut ?? 0));
    this.db
      .prepare(
        `INSERT INTO llm_routing_events
          (id, project_id, session_id, user_id, task_id, phase, local_attempts,
           escalated, escalation_reason, model_used, tokens_in, tokens_out, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.projectId ?? null,
        input.sessionId ?? null,
        input.userId ?? null,
        input.taskId ?? null,
        phase,
        localAttempts,
        escalated,
        reason,
        input.modelUsed ?? "",
        tokensIn,
        tokensOut,
        createdAt,
      );
    return {
      id,
      projectId: input.projectId ?? null,
      sessionId: input.sessionId ?? null,
      userId: input.userId ?? null,
      taskId: input.taskId ?? null,
      phase,
      localAttempts,
      escalated: escalated === 1,
      escalationReason: reason,
      modelUsed: input.modelUsed ?? "",
      tokensIn,
      tokensOut,
      createdAt,
    };
  }

  listRoutingEvents(filter: {
    projectId?: string | null;
    sessionId?: string | null;
    limit?: number;
  } = {}): LlmRoutingEvent[] {
    const limit = Math.min(1000, Math.max(1, Math.floor(filter.limit ?? 200)));
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.projectId) {
      where.push("project_id = ?");
      params.push(filter.projectId);
    }
    if (filter.sessionId) {
      where.push("session_id = ?");
      params.push(filter.sessionId);
    }
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT id, project_id AS projectId, session_id AS sessionId,
                user_id AS userId, task_id AS taskId, phase,
                local_attempts AS localAttempts, escalated,
                escalation_reason AS escalationReason, model_used AS modelUsed,
                tokens_in AS tokensIn, tokens_out AS tokensOut,
                created_at AS createdAt
           FROM llm_routing_events ${clause}
          ORDER BY created_at DESC, rowid DESC
          LIMIT ?`,
      )
      .all(...params, limit) as unknown as Array<Omit<LlmRoutingEvent, "escalated"> & {
      escalated: number;
    }>;
    return rows.map((row) => ({ ...row, escalated: Number(row.escalated) === 1 }));
  }

  routingStats(filter: { projectId?: string | null; sessionId?: string | null } = {}): LlmRoutingStats {
    const events = this.listRoutingEvents({ ...filter, limit: 1000 });
    const byReason: Record<string, number> = {};
    let escalated = 0;
    for (const event of events) {
      if (event.escalated) escalated++;
      byReason[event.escalationReason] = (byReason[event.escalationReason] ?? 0) + 1;
    }
    return {
      total: events.length,
      escalated,
      escalationRate: events.length ? escalated / events.length : 0,
      byReason,
    };
  }

  close(): void {
    this.db.close();
  }
}
