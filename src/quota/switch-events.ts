import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { TeamClaudeAdapter, TeamClaudeStatus } from '../adapters/teamclaude.js';
import type { Logger } from '../logging/logger.js';
import { silentLogger } from '../logging/logger.js';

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

export class SwitchEventLog {
  constructor(readonly path: string) {}

  read(): SwitchEvent[] {
    if (!existsSync(this.path)) return [];
    const out: SwitchEvent[] = [];
    for (const line of readFileSync(this.path, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as SwitchEvent);
      } catch {
        /* a torn line from a crash: skip it */
      }
    }
    return out;
  }

  recent(n: number): SwitchEvent[] {
    return this.read().slice(-n);
  }

  /** Append unless the same transition was recorded moments ago. Returns whether it was written. */
  record(ev: SwitchEvent): boolean {
    const last = this.read().at(-1);
    if (
      last &&
      last.from === ev.from &&
      last.to === ev.to &&
      Math.abs(Date.parse(ev.at) - Date.parse(last.at)) < DEDUPE_MS
    ) {
      return false;
    }
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    appendFileSync(this.path, `${JSON.stringify(ev)}\n`, { mode: 0o600 });
    return true;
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
