import type { TeamClaudeAdapter, TeamClaudeStatus } from '../adapters/teamclaude.js';
import type { Logger } from '../logging/logger.js';
import { silentLogger } from '../logging/logger.js';
import type { Db } from '../store/db.js';

/** One observed change of the account TeamClaude prefers. Names only; no token, no request content. */
export interface SwitchEvent {
  at: string;
  from: string | null;
  to: string | null;
  /** How the account left behind looked when the switch was seen. */
  fromStatus?: string;
  fromUnavailable?: string;
  fromUtil5h?: number | null;
  fromUtil7d?: number | null;
  /** pid of the csr process that saw it. */
  observer: number;
}

/** Two csr sessions watching one proxy see the same switch: drop a repeat seen within this window. */
const DEDUPE_MS = 60_000;

interface Row {
  at: number;
  from_account: string | null;
  to_account: string | null;
  from_status: string | null;
  from_unavailable: string | null;
  from_util5h: number | null;
  from_util7d: number | null;
  observer: number;
}

const fromRow = (r: Row): SwitchEvent => ({
  at: new Date(r.at).toISOString(),
  from: r.from_account,
  to: r.to_account,
  ...(r.from_status != null ? { fromStatus: r.from_status } : {}),
  ...(r.from_unavailable != null ? { fromUnavailable: r.from_unavailable } : {}),
  ...(r.from_util5h !== null || r.from_util7d !== null
    ? { fromUtil5h: r.from_util5h, fromUtil7d: r.from_util7d }
    : {}),
  observer: r.observer,
});

/** Account switches in csr.db (table switch_events). */
export class SwitchEventLog {
  constructor(private readonly db: Db) {}

  read(): SwitchEvent[] {
    return (this.db.prepare('SELECT * FROM switch_events ORDER BY at, id').all() as unknown as Row[]).map(
      fromRow,
    );
  }

  recent(n: number): SwitchEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM switch_events ORDER BY at DESC, id DESC LIMIT ?')
      .all(n) as unknown as Row[];
    return rows.reverse().map(fromRow);
  }

  /** Insert unless the same transition was recorded moments ago. Returns whether it was written. */
  record(ev: SwitchEvent): boolean {
    const at = Date.parse(ev.at);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const dup = this.db
        .prepare(
          `SELECT 1 FROM switch_events WHERE from_account IS ? AND to_account IS ? AND ABS(at - ?) < ? LIMIT 1`,
        )
        .get(ev.from, ev.to, at, DEDUPE_MS);
      if (!dup) {
        this.db
          .prepare(
            `INSERT INTO switch_events (at, from_account, to_account, from_status, from_unavailable, from_util5h,
             from_util7d, observer) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            at,
            ev.from,
            ev.to,
            ev.fromStatus ?? null,
            ev.fromUnavailable ?? null,
            ev.fromUtil5h ?? null,
            ev.fromUtil7d ?? null,
            ev.observer,
          );
      }
      this.db.exec('COMMIT');
      return !dup;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
}

/** The account TeamClaude currently prefers, as a name. */
export function currentAccountName(status: TeamClaudeStatus): string | null {
  const c = status.currentAccount;
  if (typeof c === 'string') return c;
  if (c && typeof c === 'object' && typeof (c as { name?: unknown }).name === 'string') {
    return (c as { name: string }).name;
  }
  return null;
}

export function switchEventFrom(
  prev: string | null,
  status: TeamClaudeStatus,
  now: Date,
  observer = process.pid,
): SwitchEvent | null {
  const next = currentAccountName(status);
  if (next === prev) return null;
  const left = status.accounts.find((a) => a.name === prev);
  return {
    at: now.toISOString(),
    from: prev,
    to: next,
    ...(left?.status ? { fromStatus: left.status } : {}),
    ...(left?.unavailable ? { fromUnavailable: left.unavailable } : {}),
    ...(left ? { fromUtil5h: left.quota?.unified5h ?? null, fromUtil7d: left.quota?.unified7d ?? null } : {}),
    observer,
  };
}

export interface SwitchWatcher {
  /** Poll once more, then stop. */
  stop(): Promise<void>;
  /** Events this watcher recorded. */
  readonly recorded: SwitchEvent[];
}

/**
 * Poll TeamClaude's status while a session runs and record every change of
 * the preferred account. Fail-open: a poll that fails is skipped, and the
 * timer never keeps the process alive.
 */
export function watchSwitches(opts: {
  adapter: TeamClaudeAdapter;
  port: number;
  log: SwitchEventLog;
  intervalMs: number;
  logger?: Logger;
}): SwitchWatcher {
  const logger = opts.logger ?? silentLogger();
  const recorded: SwitchEvent[] = [];
  let current: string | null | undefined;
  let stopped = false;
  let inFlight: Promise<void> = Promise.resolve();

  const poll = async () => {
    try {
      const status = await opts.adapter.status(opts.port);
      if (current === undefined) {
        current = currentAccountName(status);
        return;
      }
      const ev = switchEventFrom(current, status, new Date());
      if (!ev) return;
      current = ev.to;
      if (opts.log.record(ev)) {
        recorded.push(ev);
        logger.info({ from: ev.from, to: ev.to, fromStatus: ev.fromStatus }, 'account switch');
      }
    } catch (err) {
      logger.debug({ err: (err as Error).message }, 'status poll failed');
    }
  };

  const tick = () => {
    if (stopped) return;
    inFlight = poll().finally(() => {
      if (!stopped) timer = setTimeout(tick, opts.intervalMs).unref();
    });
  };
  let timer: NodeJS.Timeout | undefined;
  tick();

  return {
    recorded,
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await inFlight;
      await poll();
    },
  };
}
