import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * CSR's own SQLite database (~/.csr/csr.db, TD-08). Several processes write to
 * it at once — the launcher and every hook Claude Code runs — so it uses WAL
 * and waits on a locked database instead of failing. It never holds tokens or
 * tool input: only names, ids, hashes and timestamps.
 */
export type Db = DatabaseSync;

const MIGRATIONS: string[] = [
  // 1: session registry, tool ledger, account switches
  `
  CREATE TABLE sessions (
    csr_id            TEXT PRIMARY KEY,
    claude_session_id TEXT NOT NULL,
    cwd               TEXT NOT NULL,
    model             TEXT,
    name              TEXT,
    created_at        INTEGER NOT NULL,
    last_seen_at      INTEGER NOT NULL,
    status            TEXT NOT NULL CHECK (status IN ('running', 'exited', 'crashed')),
    exit_code         INTEGER,
    exit_signal       TEXT,
    pid               INTEGER,
    last_account      TEXT,
    turns             INTEGER NOT NULL DEFAULT 0,
    end_reason        TEXT
  );
  CREATE INDEX sessions_claude_id ON sessions (claude_session_id);
  CREATE INDEX sessions_cwd_seen ON sessions (cwd, last_seen_at);

  CREATE TABLE tool_ledger (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    claude_session_id TEXT NOT NULL,
    tool_use_id      TEXT,
    tool             TEXT NOT NULL,
    input_hash       TEXT NOT NULL,
    at               INTEGER NOT NULL
  );
  CREATE INDEX tool_ledger_lookup ON tool_ledger (claude_session_id, tool, input_hash, at);

  CREATE TABLE switch_events (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    at               INTEGER NOT NULL,
    from_account     TEXT,
    to_account       TEXT,
    from_status      TEXT,
    from_unavailable TEXT,
    from_util5h      REAL,
    from_util7d      REAL,
    observer         INTEGER NOT NULL
  );
  `,
  // 2: LLM classifier cache (Phase 5) — keyed by a hash, the prompt itself is not stored
  `
  CREATE TABLE route_cache (
    key        TEXT PRIMARY KEY,
    task_type  TEXT NOT NULL,
    complexity INTEGER NOT NULL,
    confidence REAL NOT NULL,
    reason     TEXT NOT NULL,
    at         INTEGER NOT NULL
  );
  `,
  // 3: context optimizer (Phase 6) — compactions seen, and large files read (path hashed)
  `
  CREATE TABLE compact_events (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    at                INTEGER NOT NULL,
    csr_id            TEXT,
    claude_session_id TEXT NOT NULL,
    trigger           TEXT,
    anchors_chars     INTEGER,
    summary_chars     INTEGER,
    -- context size: before = last reply's input + cache + output; after = first request's input + cache
    tokens_before     INTEGER,
    tokens_after      INTEGER
  );
  CREATE INDEX compact_events_session ON compact_events (claude_session_id, at);

  CREATE TABLE read_log (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    claude_session_id TEXT NOT NULL,
    path_hash         TEXT NOT NULL,
    mtime_ms          INTEGER NOT NULL,
    size              INTEGER NOT NULL,
    at                INTEGER NOT NULL
  );
  CREATE INDEX read_log_lookup ON read_log (claude_session_id, path_hash, mtime_ms);
  `,
  // 4: usage tracker (Phase 7) — token counts per API reply from Claude Code's transcripts,
  // how far each transcript was read (path hashed), and the latest statusline reading per session
  `
  CREATE TABLE usage_events (
    claude_session_id TEXT NOT NULL,
    message_id        TEXT NOT NULL,
    csr_id            TEXT,
    at                INTEGER NOT NULL,
    model             TEXT,
    input             INTEGER NOT NULL DEFAULT 0,
    output            INTEGER NOT NULL DEFAULT 0,
    cache_read        INTEGER NOT NULL DEFAULT 0,
    cache_write       INTEGER NOT NULL DEFAULT 0,
    sidechain         INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (claude_session_id, message_id)
  );
  CREATE INDEX usage_events_at ON usage_events (at);

  CREATE TABLE usage_offsets (
    path_hash TEXT PRIMARY KEY,
    offset    INTEGER NOT NULL,
    at        INTEGER NOT NULL
  );

  CREATE TABLE statusline_snapshots (
    claude_session_id TEXT PRIMARY KEY,
    at                INTEGER NOT NULL,
    model             TEXT,
    cost_usd          REAL,
    ctx_pct           REAL,
    five_hour_pct     REAL,
    seven_day_pct     REAL
  );
  `,
];

export function openDb(path: string, opts: { busyTimeoutMs?: number } = {}): Db {
  const fresh = !existsSync(path);
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path, { timeout: opts.busyTimeoutMs ?? 5000 });
  if (fresh && path !== ':memory:') chmodSync(path, 0o600);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
  migrate(db);
  return db;
}

function migrate(db: Db): void {
  const current = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  if (current > MIGRATIONS.length) {
    throw new Error(
      `csr.db schema version ${current} is newer than this csr understands (${MIGRATIONS.length})`,
    );
  }
  for (let v = current; v < MIGRATIONS.length; v++) {
    // BEGIN IMMEDIATE takes the write lock first, so two processes opening a
    // fresh database do not both run the same migration.
    db.exec('BEGIN IMMEDIATE');
    try {
      const now = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
      if (now === v) {
        db.exec(MIGRATIONS[v]!);
        db.exec(`PRAGMA user_version = ${v + 1}`);
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}

export function schemaVersion(db: Db): number {
  return (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
}
