import { createHash } from 'node:crypto';
import type { Db } from '../store/db.js';

/** Compactions seen through the PreCompact/PostCompact hooks, with context size before and after. */
export interface CompactEvent {
  id: number;
  at: number;
  csrId: string | null;
  claudeSessionId: string;
  trigger: string | null;
  anchorsChars: number | null;
  summaryChars: number | null;
  tokensBefore: number | null;
  tokensAfter: number | null;
}

interface CompactRow {
  id: number;
  at: number;
  csr_id: string | null;
  claude_session_id: string;
  trigger: string | null;
  anchors_chars: number | null;
  summary_chars: number | null;
  tokens_before: number | null;
  tokens_after: number | null;
}

const toEvent = (r: CompactRow): CompactEvent => ({
  id: r.id,
  at: r.at,
  csrId: r.csr_id,
  claudeSessionId: r.claude_session_id,
  trigger: r.trigger,
  anchorsChars: r.anchors_chars,
  summaryChars: r.summary_chars,
  tokensBefore: r.tokens_before,
  tokensAfter: r.tokens_after,
});

export class CompactLog {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  start(e: {
    csrId?: string | undefined;
    claudeSessionId: string;
    trigger?: string | undefined;
    anchorsChars: number;
    tokensBefore: number | null;
  }): number {
    const r = this.db
      .prepare(
        `INSERT INTO compact_events (at, csr_id, claude_session_id, trigger, anchors_chars, tokens_before)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(this.now(), e.csrId ?? null, e.claudeSessionId, e.trigger ?? null, e.anchorsChars, e.tokensBefore);
    return Number(r.lastInsertRowid);
  }

  /** The newest compaction of a session that is still waiting for `field`. */
  pending(claudeSessionId: string, field: 'summary_chars' | 'tokens_after'): CompactEvent | null {
    const row = this.db
      .prepare(
        `SELECT * FROM compact_events WHERE claude_session_id = ? AND ${field} IS NULL ORDER BY id DESC LIMIT 1`,
      )
      .get(claudeSessionId) as CompactRow | undefined;
    return row ? toEvent(row) : null;
  }

  finish(claudeSessionId: string, summaryChars: number): void {
    const e = this.pending(claudeSessionId, 'summary_chars');
    if (e)
      this.db.prepare('UPDATE compact_events SET summary_chars = ? WHERE id = ?').run(summaryChars, e.id);
  }

  setTokensAfter(id: number, tokens: number): void {
    this.db.prepare('UPDATE compact_events SET tokens_after = ? WHERE id = ?').run(tokens, id);
  }

  list(opts: { claudeSessionId?: string; limit?: number } = {}): CompactEvent[] {
    const rows = (opts.claudeSessionId
      ? this.db
          .prepare('SELECT * FROM compact_events WHERE claude_session_id = ? ORDER BY id DESC LIMIT ?')
          .all(opts.claudeSessionId, opts.limit ?? 50)
      : this.db
          .prepare('SELECT * FROM compact_events ORDER BY id DESC LIMIT ?')
          .all(opts.limit ?? 50)) as unknown as CompactRow[];
    return rows.map(toEvent);
  }
}

/**
 * Large files a session has read, for the re-read advisory. The path is
 * hashed (it can name private projects); the file's mtime and size tell
 * whether it changed since.
 */
export class ReadLog {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  static hashPath(path: string): string {
    return createHash('sha256').update(path).digest('hex');
  }

  record(claudeSessionId: string, path: string, mtimeMs: number, size: number): void {
    this.db
      .prepare(
        'INSERT INTO read_log (claude_session_id, path_hash, mtime_ms, size, at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(claudeSessionId, ReadLog.hashPath(path), Math.floor(mtimeMs), size, this.now());
  }

  /** Earlier whole-file reads of this exact version (same mtime) of the file in this session, after `sinceAt`. */
  timesRead(claudeSessionId: string, path: string, mtimeMs: number, sinceAt = 0): number {
    return (
      this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM read_log
           WHERE claude_session_id = ? AND path_hash = ? AND mtime_ms = ? AND at > ?`,
        )
        .get(claudeSessionId, ReadLog.hashPath(path), Math.floor(mtimeMs), sinceAt) as { n: number }
    ).n;
  }
}
