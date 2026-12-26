import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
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
      return true;
    } catch {
      // Repositorio recién creado o sin commits: creamos el inicial.
    }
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
