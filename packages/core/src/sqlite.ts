import type { DatabaseSync } from "node:sqlite";

/**
 * Configura SQLite para uso concurrente del servidor: WAL permite lecturas
 * mientras hay escrituras y `busy_timeout` evita fallos inmediatos si dos
 * conexiones (TeamStore y UserProviderStore comparten `team.db`) coinciden.
 */
export function configureSqlite(
  db: DatabaseSync,
  opts: { foreignKeys?: boolean } = {},
): void {
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");
  if (opts.foreignKeys !== false) db.exec("PRAGMA foreign_keys = ON;");
}
