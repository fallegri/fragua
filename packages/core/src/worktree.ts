import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Ejecuta git sin shell (evita inyección y problemas de comillas en Windows). */
function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export interface GitExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | null;
}

/** Ejecuta git capturando salida y código de salida (no lanza en error). */
export function gitExec(
  cwd: string,
  args: string[],
  opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): GitExecResult {
  try {
    const stdout = execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: opts.timeoutMs ?? 60_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...opts.env },
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
    });
    return { ok: true, stdout, stderr: "", code: 0 };
  } catch (err) {
    const e = err as {
      stdout?: string | Buffer;
      stderr?: string | Buffer;
      status?: number | null;
      message?: string;
    };
    return {
      ok: false,
      stdout: String(e.stdout ?? ""),
      stderr: String(e.stderr ?? e.message ?? ""),
      code: typeof e.status === "number" ? e.status : null,
    };
  }
}

const GIT_IDENTITY = ["-c", "user.name=Fragua", "-c", "user.email=fragua@local"];

/**
 * Añade `.fragua/` a `.git/info/exclude` del repo para que los worktrees
 * internos (tareas y merges temporales) nunca ensucien el checkout principal.
 */
export function ensureFraguaExcluded(workspacePath: string): void {
  try {
    const dir = gitExec(workspacePath, ["rev-parse", "--absolute-git-dir"]);
    if (!dir.ok) return;
    const gitDir = dir.stdout.trim();
    if (!gitDir) return;
    const infoDir = path.join(gitDir, "info");
    mkdirSync(infoDir, { recursive: true });
    const exclude = path.join(infoDir, "exclude");
    const current = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
    if (/^\s*\.fragua\/?\s*$/m.test(current)) return;
    const next = `${current}${current && !current.endsWith("\n") ? "\n" : ""}.fragua/\n`;
    writeFileSync(exclude, next, "utf8");
  } catch {
    // best effort: si git no está disponible, las operaciones fallarán con su error
  }
}

export function branchExists(repo: string, branch: string): boolean {
  return gitExec(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).ok;
}

export function currentBranchAt(repo: string): string {
  const res = gitExec(repo, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  return res.ok ? res.stdout.trim() : "";
}

export function dirtyFiles(repo: string): string[] {
  const res = gitExec(repo, ["status", "--porcelain"]);
  if (!res.ok) return [];
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .map((line) => line.slice(3).trim())
    .filter(Boolean);
}

export function unmergedFiles(repo: string): string[] {
  const res = gitExec(repo, ["diff", "--name-only", "--diff-filter=U"]);
  if (!res.ok) return [];
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function mergeInProgress(repo: string): boolean {
  return gitExec(repo, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).ok;
}

const CONFLICT_MARKER = /^(<{7}|={7}|>{7})(?: |$)/m;

/**
 * Archivos aún sin resolver en un merge en curso: siguen en el índice como
 * unmerged y su contenido conserva marcadores de conflicto. Si el autor ya
 * quitó los marcadores (aunque no haya hecho `git add`), se dan por resueltos.
 */
export function unresolvedConflictFiles(worktreePath: string): string[] {
  return unmergedFiles(worktreePath).filter((file) => {
    try {
      return CONFLICT_MARKER.test(readFileSync(path.join(worktreePath, file), "utf8"));
    } catch {
      return false; // borrado o fusión de binarios sin texto
    }
  });
}

export interface CommitAllResult {
  committed: boolean;
  hash?: string;
  unmerged: string[];
}

/**
 * Snapshot de todos los cambios del worktree en su rama (o concluye un merge
 * en curso si los conflictos ya no tienen marcadores). No incluye `MERGE_HEAD`
 * como cambio: si hay merge en curso, crea el commit de merge aunque el árbol
 * quede igual que la base.
 */
export function commitAllInWorktree(opts: {
  worktreePath: string;
  message: string;
  authorName?: string;
  authorEmail?: string;
}): CommitAllResult {
  const unmerged = unresolvedConflictFiles(opts.worktreePath);
  if (unmerged.length) return { committed: false, unmerged };

  const add = gitExec(opts.worktreePath, ["add", "-A"]);
  if (!add.ok) {
    throw new Error(`git add falló: ${(add.stderr || add.stdout).trim() || "error"}`);
  }
  const hasStaged = gitExec(opts.worktreePath, ["diff", "--cached", "--quiet"]).code !== 0;
  const merging = mergeInProgress(opts.worktreePath);
  if (!hasStaged && !merging) return { committed: false, unmerged: [] };

  const name = opts.authorName || "Fragua";
  const email = opts.authorEmail || "fragua@local";
  const commit = gitExec(opts.worktreePath, [
    "-c",
    `user.name=${name}`,
    "-c",
    `user.email=${email}`,
    "commit",
    "--no-verify",
    "-m",
    opts.message,
  ]);
  if (!commit.ok) {
    throw new Error(`git commit falló: ${(commit.stderr || commit.stdout).trim() || "error"}`);
  }
  const head = gitExec(opts.worktreePath, ["rev-parse", "HEAD"]);
  return { committed: true, ...(head.ok ? { hash: head.stdout.trim() } : {}), unmerged: [] };
}

/** Crea el commit de merge en un worktree que ya tiene el merge staged. */
export function commitMergeInWorktree(worktreePath: string, message: string): GitExecResult {
  return gitExec(worktreePath, [
    ...GIT_IDENTITY,
    "commit",
    "--no-verify",
    "-m",
    message,
  ]);
}

export interface GitDiffFile {
  path: string;
  additions: number;
  deletions: number;
}

export interface GitDiffStat {
  files: GitDiffFile[];
  fileCount: number;
  additions: number;
  deletions: number;
}

/** Diff stat entre `base` y `head` (desde el merge-base). */
export function diffNumStat(repo: string, base: string, head: string): GitDiffStat {
  const res = gitExec(repo, ["diff", "--numstat", "--no-renames", `${base}...${head}`]);
  if (!res.ok) {
    throw new Error(`git diff falló: ${(res.stderr || res.stdout).trim() || "error"}`);
  }
  const files: GitDiffFile[] = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const additions = parts[0] === "-" ? 0 : Number(parts[0]) || 0;
    const deletions = parts[1] === "-" ? 0 : Number(parts[1]) || 0;
    files.push({ path: parts.slice(2).join("\t"), additions, deletions });
  }
  return {
    files,
    fileCount: files.length,
    additions: files.reduce((n, f) => n + f.additions, 0),
    deletions: files.reduce((n, f) => n + f.deletions, 0),
  };
}

/** Diff unificado en texto, acotado para no reventar la UI. */
export function diffText(
  repo: string,
  base: string,
  head: string,
  maxBytes = 200_000,
): { diff: string; truncated: boolean } {
  const res = gitExec(repo, [
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-renames",
    `${base}...${head}`,
  ]);
  if (!res.ok) {
    throw new Error(`git diff falló: ${(res.stderr || res.stdout).trim() || "error"}`);
  }
  const full = res.stdout;
  if (full.length <= maxBytes) return { diff: full, truncated: false };
  return { diff: `${full.slice(0, maxBytes)}\n… (diff truncado)\n`, truncated: true };
}

/** Crea un worktree temporal en HEAD detached apuntando a `ref`. */
export function createDetachedWorktree(repo: string, worktreePath: string, ref: string): void {
  mkdirSync(path.dirname(worktreePath), { recursive: true });
  const res = gitExec(repo, ["worktree", "add", "--detach", worktreePath, ref]);
  if (!res.ok) {
    throw new Error(
      `no se pudo crear el worktree temporal de merge: ${(res.stderr || res.stdout).trim() || "error"}`,
    );
  }
}

/** Crea un worktree temporal que hace checkout de una rama existente (sin cambiarla). */
export function createBranchWorktree(
  repo: string,
  worktreePath: string,
  branch: string,
): void {
  mkdirSync(path.dirname(worktreePath), { recursive: true });
  const res = gitExec(repo, ["worktree", "add", worktreePath, branch]);
  if (!res.ok) {
    throw new Error(
      `no se pudo crear el worktree temporal de la rama «${branch}»: ${(res.stderr || res.stdout).trim() || "error"}`,
    );
  }
}

/** Fuerza una rama local a apuntar a `ref` (debe existir y no estar activa). */
export function setBranchRef(repo: string, branch: string, ref: string): GitExecResult {
  return gitExec(repo, ["branch", "-f", branch, ref]);
}

/** Mueve una rama local al commit indicado sin hacer checkout (p. ej. sprint). */
export function updateBranchRef(repo: string, branch: string, commit: string): GitExecResult {
  return gitExec(repo, ["update-ref", `refs/heads/${branch}`, commit]);
}

export function revParse(repo: string, ref: string): string {
  const res = gitExec(repo, ["rev-parse", "--verify", ref]);
  return res.ok ? res.stdout.trim() : "";
}

export function tagExists(repo: string, tag: string): boolean {
  return gitExec(repo, ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}`]).ok;
}

/** Crea un tag anotado con la identidad de Fragua. */
export function createTag(
  repo: string,
  tag: string,
  ref: string,
  message: string,
): GitExecResult {
  return gitExec(repo, [...GIT_IDENTITY, "tag", "-a", tag, "-m", message, ref]);
}

/** Empaqueta todas las refs del repo en un bundle de backup. */
export function createBundle(repo: string, file: string): GitExecResult {
  return gitExec(repo, ["bundle", "create", file, "--all"], { timeoutMs: 120_000 });
}

/** Elimina un worktree (a la fuerza) y poda registros huérfanos. */
export function removeWorktree(repo: string, worktreePath: string): void {
  gitExec(repo, ["worktree", "remove", "--force", worktreePath]);
  gitExec(repo, ["worktree", "prune"]);
}

/**
 * Merge `--no-ff` de `branch` sobre el repo/worktree indicado. Si `noCommit`,
 * deja el merge staged (y `MERGE_HEAD` presente) para correr checks antes de
 * confirmar; si hay conflicto, NO aborta (el llamante decide).
 */
export function mergeBranchInto(opts: {
  repo: string;
  branch: string;
  message: string;
  noCommit?: boolean;
}): GitExecResult {
  return gitExec(
    opts.repo,
    [
      ...GIT_IDENTITY,
      "merge",
      "--no-ff",
      "--no-edit",
      ...(opts.noCommit ? ["--no-commit"] : []),
      "-m",
      opts.message,
      opts.branch,
    ],
    { timeoutMs: 120_000 },
  );
}

/** Mueve la rama activa del repo principal al commit de merge (checkout limpio). */
export function resetHard(repo: string, ref: string): GitExecResult {
  return gitExec(repo, ["reset", "--hard", ref], { timeoutMs: 120_000 });
}

/** Aborta un merge en curso (deja el worktree como estaba antes del merge). */
export function abortMerge(repo: string): GitExecResult {
  return gitExec(repo, ["merge", "--abort"], { timeoutMs: 120_000 });
}

/**
 * Garantiza que `workspacePath` sea un repositorio git con rama `main` y al
 * menos un commit (necesario para crear worktrees). Idempotente.
 */
export function initProjectRepo(workspacePath: string): boolean {
  mkdirSync(workspacePath, { recursive: true });
  try {
    if (!existsSync(path.join(workspacePath, ".git"))) {
      try {
        git(workspacePath, ["init", "-b", "main"]);
      } catch {
        git(workspacePath, ["init"]);
        git(workspacePath, ["checkout", "-b", "main"]);
      }
    }
    try {
      git(workspacePath, ["rev-parse", "--verify", "HEAD"]);
      ensureFraguaExcluded(workspacePath);
      return true;
    } catch {
      // Repositorio recién creado o sin commits: creamos el inicial.
    }
    ensureFraguaExcluded(workspacePath);
    const ignore = path.join(workspacePath, ".gitignore");
    if (!existsSync(ignore)) {
      writeFileSync(ignore, ".fragua/\n.env\n.env.*\n", "utf8");
    }
    git(workspacePath, ["add", "-A"]);
    git(workspacePath, [
      "-c",
      "user.name=Fragua",
      "-c",
      "user.email=fragua@local",
      "commit",
      "-m",
      "chore: inicializar proyecto",
    ]);
    return true;
  } catch {
    return false;
  }
}

/** Rama actual del repositorio del proyecto (o `main` si no se puede leer). */
export function defaultBranch(workspacePath: string): string {
  try {
    return git(workspacePath, ["symbolic-ref", "--short", "HEAD"]) || "main";
  } catch {
    return "main";
  }
}

/** Crea un worktree por tarea con su propia rama a partir de la rama base. */
export function createTaskWorktree(opts: {
  projectWorkspace: string;
  worktreePath: string;
  branch: string;
  baseBranch?: string;
}): void {
  if (!initProjectRepo(opts.projectWorkspace)) {
    throw new Error(
      "no se pudo inicializar el repositorio git del proyecto (¿está instalado git?)",
    );
  }
  mkdirSync(path.dirname(opts.worktreePath), { recursive: true });
  // La rama base puede no existir en un repo preexistente (p. ej. usa `master`).
  let base = opts.baseBranch || defaultBranch(opts.projectWorkspace);
  try {
    git(opts.projectWorkspace, ["rev-parse", "--verify", base]);
  } catch {
    base = defaultBranch(opts.projectWorkspace);
  }
  git(opts.projectWorkspace, [
    "worktree",
    "add",
    "-b",
    opts.branch,
    opts.worktreePath,
    base,
  ]);
}

/** Borra el worktree de una tarea y su rama (mejor esfuerzo, pensado para descarte). */
export function removeTaskWorktree(opts: {
  projectWorkspace: string;
  worktreePath: string;
  branch?: string | null;
}): void {
  try {
    git(opts.projectWorkspace, ["worktree", "remove", "--force", opts.worktreePath]);
  } catch {
    // El directorio ya no existe o git no está disponible.
  }
  try {
    git(opts.projectWorkspace, ["worktree", "prune"]);
  } catch {
    // ignore
  }
  if (opts.branch) {
    try {
      git(opts.projectWorkspace, ["branch", "-D", opts.branch]);
    } catch {
      // La rama ya no existía o no se pudo borrar.
    }
  }
}
