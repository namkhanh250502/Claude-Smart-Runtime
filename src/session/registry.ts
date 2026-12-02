import { randomUUID } from 'node:crypto';
import { CsrError } from '../errors.js';
import type { Db } from '../store/db.js';

export type SessionStatus = 'running' | 'exited' | 'crashed';

/**
 * One `csr` run of Claude Code. `csrId` is CSR's handle; `claudeSessionId` is
 * the id Claude Code uses (CSR passes it with --session-id, so they start
 * equal; /clear moves Claude Code to a new id, which the SessionStart hook
 * records here).
 */
export interface CsrSession {
  csrId: string;
  claudeSessionId: string;
  cwd: string;
  model: string | null;
  name: string | null;
  createdAt: number;
  lastSeenAt: number;
  status: SessionStatus;
  exitCode: number | null;
  exitSignal: string | null;
  pid: number | null;
  lastAccount: string | null;
  turns: number;
  endReason: string | null;
}

interface Row {
  csr_id: string;
  claude_session_id: string;
  cwd: string;
  model: string | null;
  name: string | null;
  created_at: number;
  last_seen_at: number;
  status: SessionStatus;
  exit_code: number | null;
  exit_signal: string | null;
  pid: number | null;
  last_account: string | null;
  turns: number;
  end_reason: string | null;
}

const fromRow = (r: Row): CsrSession => ({
  csrId: r.csr_id,
  claudeSessionId: r.claude_session_id,
  cwd: r.cwd,
  model: r.model,
  name: r.name,
  createdAt: r.created_at,
  lastSeenAt: r.last_seen_at,
  status: r.status,
  exitCode: r.exit_code,
  exitSignal: r.exit_signal,
  pid: r.pid,
  lastAccount: r.last_account,
  turns: r.turns,
  endReason: r.end_reason,
});

export class SessionNotFoundError extends CsrError {
  constructor(message: string, hint?: string) {
    super(message, 'SESSION_NOT_FOUND', 6, hint);
    this.name = 'SessionNotFoundError';
  }
}

export class SessionRegistry {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  create(input: {
    cwd: string;
    model?: string | null;
    name?: string | null;
    pid?: number;
    id?: string;
  }): CsrSession {
    const id = input.id ?? randomUUID();
    const t = this.now();
    this.db
      .prepare(
        `INSERT INTO sessions (csr_id, claude_session_id, cwd, model, name, created_at, last_seen_at, status, pid)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?)`,
      )
      .run(id, id, input.cwd, input.model ?? null, input.name ?? null, t, t, input.pid ?? null);
    return this.get(id)!;
  }

  get(csrId: string): CsrSession | null {
    const r = this.db.prepare('SELECT * FROM sessions WHERE csr_id = ?').get(csrId) as Row | undefined;
    return r ? fromRow(r) : null;
  }

  byClaudeSessionId(id: string): CsrSession | null {
    const r = this.db
      .prepare('SELECT * FROM sessions WHERE claude_session_id = ? ORDER BY last_seen_at DESC LIMIT 1')
      .get(id) as Row | undefined;
    return r ? fromRow(r) : null;
  }

  /** Find by full id or a unique prefix of either id (as `git` does with hashes), or by name. */
  find(ref: string): CsrSession {
    const exact = this.get(ref) ?? this.byClaudeSessionId(ref);
    if (exact) return exact;
    const like = `${ref.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    const rows = this.db
      .prepare(
        `SELECT * FROM sessions WHERE csr_id LIKE ? ESCAPE '\\' OR claude_session_id LIKE ? ESCAPE '\\' OR name = ?
         ORDER BY last_seen_at DESC`,
      )
      .all(like, like, ref) as unknown as Row[];
    if (rows.length === 1) return fromRow(rows[0]!);
    if (rows.length === 0) {
      throw new SessionNotFoundError(`No session matches "${ref}"`, 'List them with `csr sessions`.');
    }
    throw new SessionNotFoundError(
      `"${ref}" matches ${rows.length} sessions`,
      `Use more of the id: ${rows
        .slice(0, 5)
        .map((r) => r.csr_id.slice(0, 13))
        .join(', ')}`,
    );
  }

  /** Most recently active session, in `cwd` when given. */
  last(cwd?: string): CsrSession | null {
    const r = (
      cwd
        ? this.db.prepare('SELECT * FROM sessions WHERE cwd = ? ORDER BY last_seen_at DESC LIMIT 1').get(cwd)
        : this.db.prepare('SELECT * FROM sessions ORDER BY last_seen_at DESC LIMIT 1').get()
    ) as Row | undefined;
    return r ? fromRow(r) : null;
  }

  list(filter: { cwd?: string; status?: SessionStatus; limit?: number } = {}): CsrSession[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (filter.cwd) {
      where.push('cwd = ?');
      args.push(filter.cwd);
    }
    if (filter.status) {
      where.push('status = ?');
      args.push(filter.status);
    }
    const sql = `SELECT * FROM sessions ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
                 ORDER BY last_seen_at DESC LIMIT ?`;
    return (this.db.prepare(sql).all(...args, filter.limit ?? 20) as unknown as Row[]).map(fromRow);
  }

  /** A resumed session runs again under this process. */
  markRunning(csrId: string, pid: number): void {
    this.db
      .prepare(
        `UPDATE sessions SET status = 'running', pid = ?, last_seen_at = ?, exit_code = NULL, exit_signal = NULL,
         end_reason = NULL WHERE csr_id = ?`,
      )
      .run(pid, this.now(), csrId);
  }

  /** Claude Code exited. A signal, or a code from one (128+n), counts as a crash. */
  markExited(csrId: string, code: number | null, signal?: string | null): void {
    const crashed = signal != null || code === null || code > 128;
    this.db
      .prepare(
        `UPDATE sessions SET status = ?, exit_code = ?, exit_signal = ?, last_seen_at = ? WHERE csr_id = ?`,
      )
      .run(crashed ? 'crashed' : 'exited', code, signal ?? null, this.now(), csrId);
  }

  /** Hook activity: keep last_seen_at fresh, count turns, follow /clear to a new Claude id. */
  touch(
    claudeSessionId: string,
    update: { turn?: boolean; newClaudeSessionId?: string; endReason?: string; csrId?: string } = {},
  ): CsrSession | null {
    const s = (update.csrId ? this.get(update.csrId) : null) ?? this.byClaudeSessionId(claudeSessionId);
    if (!s) return null;
    this.db
      .prepare(
        `UPDATE sessions SET last_seen_at = ?, turns = turns + ?, claude_session_id = ?,
         end_reason = COALESCE(?, end_reason) WHERE csr_id = ?`,
      )
      .run(
        this.now(),
        update.turn ? 1 : 0,
        update.newClaudeSessionId ?? s.claudeSessionId,
        update.endReason ?? null,
        s.csrId,
      );
    return this.get(s.csrId);
  }

  setAccount(csrId: string, account: string | null): void {
    this.db.prepare('UPDATE sessions SET last_account = ? WHERE csr_id = ?').run(account, csrId);
  }

  /**
   * Sessions still marked running whose csr process is gone (csr was killed,
   * the machine slept through a reboot): mark them crashed. Returns them.
   */
  reconcile(isAlive: (pid: number) => boolean = pidAlive): CsrSession[] {
    const stale = this.list({ status: 'running', limit: 1000 }).filter((s) => !s.pid || !isAlive(s.pid));
    for (const s of stale) {
      this.db
        .prepare(
          `UPDATE sessions SET status = 'crashed', end_reason = COALESCE(end_reason, 'csr-gone') WHERE csr_id = ?`,
        )
        .run(s.csrId);
    }
    return stale;
  }
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}
