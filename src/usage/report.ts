import type { TeamClaudeUsage } from '../adapters/teamclaude.js';
import type { StatusSnapshot, UsageEvent } from './tracker.js';

/** Token counts as the API reports them. `tokens` = input + output + cache read + cache write. */
export interface Measures {
  requests: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  tokens: number;
}

const blank = (): Measures => ({ requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tokens: 0 });

function add(m: Measures, e: UsageEvent): void {
  m.requests += 1;
  m.input += e.input;
  m.output += e.output;
  m.cacheRead += e.cacheRead;
  m.cacheWrite += e.cacheWrite;
  m.tokens += e.input + e.output + e.cacheRead + e.cacheWrite;
}

export interface SessionInfo {
  csrId: string | null;
  claudeSessionId: string;
  cwd: string | null;
  lastAccount: string | null;
}

export interface UsageReport {
  since: number;
  until: number;
  totals: Measures;
  byModel: ({ model: string } & Measures)[];
  byDay: ({ day: string } & Measures)[];
  bySession: ({
    session: string;
    cwd: string | null;
    account: string | null;
    /** Claude Code's own cost estimate from its statusline; null when no reading was kept. */
    costUsd: number | null;
  } & Measures)[];
  /** Replies made by subagents (Task tool), included in the totals. */
  subagent: Measures;
  /** The newest statusline quota reading in the period (context.statusLine). */
  rateLimits: { at: number; fiveHourPct: number | null; sevenDayPct: number | null } | null;
  compactions: number;
  accountSwitches: number;
  /** TeamClaude's per-account history, when proxy.usageHistory is on and the proxy runs. */
  accounts: TeamClaudeUsage | null;
  accountsNote: string | null;
}

/** Local calendar day, YYYY-MM-DD. */
export function localDay(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function buildReport(input: {
  since: number;
  until: number;
  events: UsageEvent[];
  sessions: SessionInfo[];
  snapshots: StatusSnapshot[];
  compactions: number;
  accountSwitches: number;
  accounts: TeamClaudeUsage | null;
  accountsNote: string | null;
}): UsageReport {
  const totals = blank();
  const subagent = blank();
  const byModel = new Map<string, Measures>();
  const byDay = new Map<string, Measures>();
  const bySession = new Map<
    string,
    Measures & { cwd: string | null; account: string | null; sids: Set<string> }
  >();
  const infoBySid = new Map(input.sessions.map((s) => [s.claudeSessionId, s]));

  for (const e of input.events) {
    add(totals, e);
    if (e.sidechain) add(subagent, e);
    const model = e.model ?? '—';
    if (!byModel.has(model)) byModel.set(model, blank());
    add(byModel.get(model)!, e);
    const day = localDay(e.at);
    if (!byDay.has(day)) byDay.set(day, blank());
    add(byDay.get(day)!, e);
    const info = infoBySid.get(e.claudeSessionId);
    const key = info?.csrId ? info.csrId.slice(0, 8) : `claude:${e.claudeSessionId.slice(0, 8)}`;
    if (!bySession.has(key)) {
      bySession.set(key, {
        ...blank(),
        cwd: info?.cwd ?? null,
        account: info?.lastAccount ?? null,
        sids: new Set(),
      });
    }
    const s = bySession.get(key)!;
    s.sids.add(e.claudeSessionId);
    add(s, e);
  }

  const costBySid = new Map(input.snapshots.map((s) => [s.claudeSessionId, s.costUsd]));
  const latest = [...input.snapshots]
    .filter((s) => s.fiveHourPct !== null || s.sevenDayPct !== null)
    .sort((a, b) => b.at - a.at)[0];
  const byTokens = (a: Measures, b: Measures) => b.tokens - a.tokens;

  return {
    since: input.since,
    until: input.until,
    totals,
    subagent,
    byModel: [...byModel].map(([model, m]) => ({ model, ...m })).sort(byTokens),
    byDay: [...byDay].map(([day, m]) => ({ day, ...m })).sort((a, b) => a.day.localeCompare(b.day)),
    bySession: [...bySession]
      .map(([session, { sids, cwd, account, ...m }]) => {
        const costs = [...sids]
          .map((sid) => costBySid.get(sid))
          .filter((c): c is number => typeof c === 'number');
        return {
          session,
          cwd,
          account,
          costUsd: costs.length ? costs.reduce((a, b) => a + b, 0) : null,
          ...m,
        };
      })
      .sort(byTokens),
    rateLimits: latest
      ? { at: latest.at, fiveHourPct: latest.fiveHourPct, sevenDayPct: latest.sevenDayPct }
      : null,
    compactions: input.compactions,
    accountSwitches: input.accountSwitches,
    accounts: input.accounts,
    accountsNote: input.accountsNote,
  };
}

const fmt = (n: number) => n.toLocaleString('en-US');
const pct = (n: number | null) => (n === null ? '—' : `${Math.round(n)}%`);

function table(header: string[], rows: string[][], rightAlign: Set<number>): string {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  return [header, ...rows]
    .map((cells) =>
      cells
        .map((c, i) => (rightAlign.has(i) ? c.padStart(widths[i]!) : c.padEnd(widths[i]!)))
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
}

const MEASURE_HEADER = ['REQUESTS', 'INPUT', 'CACHE READ', 'CACHE WRITE', 'OUTPUT', 'TOTAL'];
const measureCells = (m: Measures) => [
  fmt(m.requests),
  fmt(m.input),
  fmt(m.cacheRead),
  fmt(m.cacheWrite),
  fmt(m.output),
  fmt(m.tokens),
];
const right = (from: number, n: number) => new Set(Array.from({ length: n }, (_, i) => from + i));

export function formatUsageReport(r: UsageReport, opts: { by: ('model' | 'day' | 'session')[] }): string {
  const out: string[] = [];
  const when = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 16);
  out.push(
    `Usage ${r.since > 0 ? `since ${when(r.since)}` : 'all time'} — tokens from Claude Code transcripts`,
  );
  if (r.totals.requests === 0) {
    out.push('', 'No usage recorded in this period.');
  } else {
    if (opts.by.includes('model')) {
      out.push(
        '',
        table(
          ['MODEL', ...MEASURE_HEADER],
          r.byModel.map((m) => [m.model, ...measureCells(m)]),
          right(1, 6),
        ),
      );
    }
    if (opts.by.includes('day')) {
      out.push(
        '',
        table(
          ['DAY', ...MEASURE_HEADER],
          r.byDay.map((d) => [d.day, ...measureCells(d)]),
          right(1, 6),
        ),
      );
    }
    if (opts.by.includes('session')) {
      out.push(
        '',
        table(
          ['SESSION', ...MEASURE_HEADER, 'COST*', 'ACCOUNT', 'DIRECTORY'],
          r.bySession.map((s) => [
            s.session,
            ...measureCells(s),
            s.costUsd === null ? '—' : `~$${s.costUsd.toFixed(2)}`,
            s.account ?? '—',
            s.cwd ?? '—',
          ]),
          right(1, 7),
        ),
      );
    }
    out.push(
      '',
      `Total: ${fmt(r.totals.tokens)} tokens in ${fmt(r.totals.requests)} replies` +
        (r.subagent.requests ? ` (subagents: ${fmt(r.subagent.tokens)} in ${fmt(r.subagent.requests)})` : ''),
    );
  }
  out.push(
    `Compactions: ${r.compactions} · account switches seen: ${r.accountSwitches}` +
      (r.rateLimits
        ? ` · plan usage at ${when(r.rateLimits.at)}: 5h ${pct(r.rateLimits.fiveHourPct)}, 7d ${pct(r.rateLimits.sevenDayPct)} (statusline)`
        : ''),
  );
  if (opts.by.includes('session') && r.bySession.length) {
    out.push(
      "* COST is Claude Code's own estimate from its statusline (context.statusLine); — when not recorded.",
    );
  }

  out.push(
    '',
    r.accounts
      ? `Per account (TeamClaude history, window ${r.accounts.window}, every request through the proxy):`
      : 'Per account:',
  );
  if (r.accounts && r.accounts.available) {
    const rows = r.accounts.accounts.map((a) => [
      a.account,
      fmt(a.requests),
      fmt(a.input),
      fmt(a.cacheRead),
      fmt(a.cacheWrite),
      fmt(a.output),
      fmt(a.tokens),
      fmt(a.refusals),
    ]);
    out.push(
      rows.length
        ? table(['ACCOUNT', ...MEASURE_HEADER, '429s'], rows, right(1, 7))
        : '  no requests in this window',
    );
  } else {
    out.push(`  — ${r.accountsNote ?? 'not available'}`);
  }
  return out.join('\n');
}

/** `--since`: 30m, 5h, 7d, 2w, all; or an ISO date. Returns ms since epoch (0 = all). */
export function parseSince(value: string | undefined, now: number): number {
  const v = (value ?? '7d').trim().toLowerCase();
  if (v === 'all') return 0;
  const m = /^(\d+)\s*(m|h|d|w)$/.exec(v);
  if (m) {
    const unit = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[m[2] as 'm' | 'h' | 'd' | 'w'];
    return now - Number(m[1]) * unit;
  }
  const t = Date.parse(value!);
  if (Number.isFinite(t)) return t;
  throw new Error(`--since: expected e.g. 24h, 7d, 2w, all or a date, got "${value}"`);
}

/** The TeamClaude history window that covers a period: it only knows 5h, 7d and 30d. */
export function teamclaudeWindow(since: number, now: number): '5h' | '7d' | '30d' {
  const span = now - since;
  if (since > 0 && span <= 5 * 3_600_000) return '5h';
  if (since > 0 && span <= 7 * 86_400_000) return '7d';
  return '30d';
}
