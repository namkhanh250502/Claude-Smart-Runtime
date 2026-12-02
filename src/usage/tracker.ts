import { createHash } from 'node:crypto';
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { Db } from '../store/db.js';

/**
 * Usage from Claude Code's own transcripts: every assistant reply carries the
 * `usage` the API returned for it (RESEARCH §3). Nothing is estimated — a
 * field the transcript does not have stays 0 / null.
 *
 * Claude Code writes one transcript line per content block of a reply, each
 * with the same message id: rows are keyed by (session, message id) and merged
 * with MAX, so a reply counts once however many lines it took.
 */
export interface UsageEvent {
  claudeSessionId: string;
  messageId: string;
  at: number;
  model: string | null;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  sidechain: boolean;
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);

/** Usage events in transcript lines. Lines that do not parse, or carry no usage, are skipped. */
export function parseUsageLines(text: string, claudeSessionId: string, sidechain = false): UsageEvent[] {
  const out: UsageEvent[] = [];
  for (const line of text.split('\n')) {
    if (!line.includes('"usage"')) continue;
    let e: unknown;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObj(e) || e.type !== 'assistant' || !isObj(e.message) || !isObj(e.message.usage)) continue;
    const m = e.message;
    const u = m.usage as Json;
    const ev: UsageEvent = {
      claudeSessionId,
      messageId: String(m.id ?? e.requestId ?? e.uuid ?? ''),
      at: typeof e.timestamp === 'string' ? Date.parse(e.timestamp) || 0 : 0,
      model: typeof m.model === 'string' ? m.model : null,
      input: num(u.input_tokens),
      output: num(u.output_tokens),
      cacheRead: num(u.cache_read_input_tokens),
      cacheWrite: num(u.cache_creation_input_tokens),
      sidechain: sidechain || e.isSidechain === true,
    };
    // Claude Code's own placeholder replies (model "<synthetic>") carry zeros.
    if (!ev.messageId || ev.input + ev.output + ev.cacheRead + ev.cacheWrite === 0) continue;
    out.push(ev);
  }
  return out;
}

/** Subagent transcripts of a session: <dir>/<session id>/subagents/*.jsonl next to the main one. */
export function subagentTranscripts(mainTranscript: string): string[] {
  const dir = join(dirname(mainTranscript), basename(mainTranscript, '.jsonl'), 'subagents');
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => join(dir, f));
  } catch {
    return [];
  }
}

const CHUNK = 8 * 1024 * 1024;

export class UsageStore {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  record(events: UsageEvent[], csrId?: string | null): void {
    if (events.length === 0) return;
    const stmt = this.db.prepare(
      `INSERT INTO usage_events
         (claude_session_id, message_id, csr_id, at, model, input, output, cache_read, cache_write, sidechain)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (claude_session_id, message_id) DO UPDATE SET
         csr_id      = COALESCE(usage_events.csr_id, excluded.csr_id),
         model       = COALESCE(usage_events.model, excluded.model),
         input       = MAX(usage_events.input, excluded.input),
         output      = MAX(usage_events.output, excluded.output),
         cache_read  = MAX(usage_events.cache_read, excluded.cache_read),
         cache_write = MAX(usage_events.cache_write, excluded.cache_write)`,
    );
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const e of events) {
        stmt.run(
          e.claudeSessionId,
          e.messageId,
          csrId ?? null,
          e.at,
          e.model,
          e.input,
          e.output,
          e.cacheRead,
          e.cacheWrite,
          e.sidechain ? 1 : 0,
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Read a transcript from where the last call stopped, up to its last whole
   * line. A file shorter than the saved offset was rewritten: read it again
   * from the start (the merge makes that harmless). Returns events added.
   */
  ingestFile(path: string, claudeSessionId: string, csrId?: string | null, sidechain = false): number {
    const key = createHash('sha256').update(path).digest('hex');
    const row = this.db.prepare('SELECT offset FROM usage_offsets WHERE path_hash = ?').get(key) as
      { offset: number } | undefined;
    let fd: number;
    try {
      fd = openSync(path, 'r');
    } catch {
      return 0;
    }
    let count = 0;
    try {
      const size = fstatSync(fd).size;
      let pos = row && row.offset <= size ? row.offset : 0;
      while (pos < size) {
        const buf = Buffer.alloc(Math.min(CHUNK, size - pos));
        const n = readSync(fd, buf, 0, buf.length, pos);
        const end = buf.subarray(0, n).lastIndexOf(0x0a);
        if (end === -1) {
          // A single line longer than a chunk: skip past it rather than stall.
          if (n === CHUNK) {
            pos += n;
            continue;
          }
          break;
        }
        const events = parseUsageLines(buf.subarray(0, end).toString('utf8'), claudeSessionId, sidechain);
        this.record(events, csrId);
        count += events.length;
        pos += end + 1;
      }
      this.db
        .prepare(
          `INSERT INTO usage_offsets (path_hash, offset, at) VALUES (?, ?, ?)
           ON CONFLICT (path_hash) DO UPDATE SET offset = excluded.offset, at = excluded.at`,
        )
        .run(key, pos, this.now());
    } finally {
      closeSync(fd);
    }
    return count;
  }

  /** A session's transcript and its subagents' transcripts. */
  ingestSession(transcript: string, claudeSessionId: string, csrId?: string | null): number {
    let n = this.ingestFile(transcript, claudeSessionId, csrId);
    for (const sub of subagentTranscripts(transcript))
      n += this.ingestFile(sub, claudeSessionId, csrId, true);
    return n;
  }

  /** Events since a time; with `session`, only those of one csr session (any of its Claude Code ids). */
  events(opts: { since?: number; session?: { csrId: string; claudeSessionId: string } } = {}): UsageEvent[] {
    const where: string[] = ['at >= ?'];
    const args: (string | number)[] = [opts.since ?? 0];
    if (opts.session) {
      where.push('(csr_id = ? OR claude_session_id = ?)');
      args.push(opts.session.csrId, opts.session.claudeSessionId);
    }
    const rows = this.db
      .prepare(`SELECT * FROM usage_events WHERE ${where.join(' AND ')} ORDER BY at`)
      .all(...args) as unknown as {
      claude_session_id: string;
      message_id: string;
      at: number;
      model: string | null;
      input: number;
      output: number;
      cache_read: number;
      cache_write: number;
      sidechain: number;
    }[];
    return rows.map((r) => ({
      claudeSessionId: r.claude_session_id,
      messageId: r.message_id,
      at: r.at,
      model: r.model,
      input: r.input,
      output: r.output,
      cacheRead: r.cache_read,
      cacheWrite: r.cache_write,
      sidechain: r.sidechain === 1,
    }));
  }
}

/** The latest statusline reading of a session (context.statusLine), kept at most every `minIntervalMs`. */
export interface StatusSnapshot {
  claudeSessionId: string;
  at: number;
  model: string | null;
  /** Claude Code's own estimate (cost.total_cost_usd), cumulative for the session. */
  costUsd: number | null;
  ctxPct: number | null;
  fiveHourPct: number | null;
  sevenDayPct: number | null;
}

export class StatusSnapshots {
  constructor(private readonly db: Db) {}

  save(s: StatusSnapshot, minIntervalMs = 5000): void {
    this.db
      .prepare(
        `INSERT INTO statusline_snapshots
           (claude_session_id, at, model, cost_usd, ctx_pct, five_hour_pct, seven_day_pct)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (claude_session_id) DO UPDATE SET
           at = excluded.at, model = excluded.model, cost_usd = excluded.cost_usd, ctx_pct = excluded.ctx_pct,
           five_hour_pct = excluded.five_hour_pct, seven_day_pct = excluded.seven_day_pct
         WHERE excluded.at - statusline_snapshots.at >= ?`,
      )
      .run(
        s.claudeSessionId,
        s.at,
        s.model,
        s.costUsd,
        s.ctxPct,
        s.fiveHourPct,
        s.sevenDayPct,
        minIntervalMs,
      );
  }

  list(opts: { since?: number } = {}): StatusSnapshot[] {
    const rows = this.db
      .prepare('SELECT * FROM statusline_snapshots WHERE at >= ? ORDER BY at')
      .all(opts.since ?? 0) as unknown as {
      claude_session_id: string;
      at: number;
      model: string | null;
      cost_usd: number | null;
      ctx_pct: number | null;
      five_hour_pct: number | null;
      seven_day_pct: number | null;
    }[];
    return rows.map((r) => ({
      claudeSessionId: r.claude_session_id,
      at: r.at,
      model: r.model,
      costUsd: r.cost_usd,
      ctxPct: r.ctx_pct,
      fiveHourPct: r.five_hour_pct,
      sevenDayPct: r.seven_day_pct,
    }));
  }
}

/** The fields a statusline snapshot keeps, from Claude Code's statusline JSON. */
export function snapshotFromStatusInput(input: unknown, at: number): StatusSnapshot | null {
  if (!isObj(input) || typeof input.session_id !== 'string') return null;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const model = isObj(input.model) ? (input.model.id ?? input.model.display_name) : null;
  const limits = isObj(input.rate_limits) ? input.rate_limits : {};
  return {
    claudeSessionId: input.session_id,
    at,
    model: typeof model === 'string' ? model : null,
    costUsd: isObj(input.cost) ? n(input.cost.total_cost_usd) : null,
    ctxPct: isObj(input.context_window) ? n(input.context_window.used_percentage) : null,
    fiveHourPct: isObj(limits.five_hour) ? n(limits.five_hour.used_percentage) : null,
    sevenDayPct: isObj(limits.seven_day) ? n(limits.seven_day.used_percentage) : null,
  };
}
