import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { handleHook } from '../../src/hooks/handler.js';
import { ToolLedger } from '../../src/session/ledger.js';
import { SessionRegistry } from '../../src/session/registry.js';
import { openDb } from '../../src/store/db.js';
import {
  buildReport,
  formatUsageReport,
  localDay,
  parseSince,
  teamclaudeWindow,
} from '../../src/usage/report.js';
import {
  parseUsageLines,
  snapshotFromStatusInput,
  StatusSnapshots,
  subagentTranscripts,
  UsageStore,
} from '../../src/usage/tracker.js';

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'csr-usage-')));
const SID = '11111111-2222-3333-4444-555555555555';
const T0 = Date.parse('2026-12-01T10:00:00Z');

function reply(id: string, at: number, u: object, extra: object = {}, content: object[] = []) {
  return JSON.stringify({
    type: 'assistant',
    timestamp: new Date(at).toISOString(),
    message: { id, model: 'claude-sonnet-5-5', role: 'assistant', content, usage: u },
    ...extra,
  });
}
const U = (input: number, output: number, cr = 0, cw = 0) => ({
  input_tokens: input,
  output_tokens: output,
  cache_read_input_tokens: cr,
  cache_creation_input_tokens: cw,
});

describe('parseUsageLines', () => {
  it('reads assistant usage; skips bad lines, other types and empty synthetic replies', () => {
    const text = [
      reply('m1', T0, U(10, 5, 100, 20)),
      'not json',
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi', usage: U(1, 1) } }),
      reply('m2', T0 + 1, U(0, 0), {}, []),
      reply('m3', T0 + 2, U(3, 4), { isSidechain: true }),
    ].join('\n');
    const ev = parseUsageLines(text, SID);
    expect(ev).toEqual([
      {
        claudeSessionId: SID,
        messageId: 'm1',
        at: T0,
        model: 'claude-sonnet-5-5',
        input: 10,
        output: 5,
        cacheRead: 100,
        cacheWrite: 20,
        sidechain: false,
      },
      expect.objectContaining({ messageId: 'm3', sidechain: true }),
    ]);
  });
});

describe('UsageStore', () => {
  it('counts a reply written over several lines once, keeping the largest values', () => {
    const db = openDb(':memory:');
    const store = new UsageStore(db);
    store.record(parseUsageLines([reply('m1', T0, U(10, 1)), reply('m1', T0, U(10, 42))].join('\n'), SID));
    expect(store.events()).toEqual([expect.objectContaining({ messageId: 'm1', input: 10, output: 42 })]);
  });

  it('reads a transcript incrementally, waits for a whole line, and survives a rewrite', () => {
    const dir = tmp();
    const db = openDb(join(dir, 'csr.db'));
    const store = new UsageStore(db);
    const t = join(dir, `${SID}.jsonl`);
    writeFileSync(t, `${reply('m1', T0, U(1, 1))}\n`);
    expect(store.ingestFile(t, SID, 'csr-1')).toBe(1);
    expect(store.ingestFile(t, SID)).toBe(0);

    const partial = reply('m2', T0 + 1000, U(2, 2));
    appendFileSync(t, partial.slice(0, 20));
    expect(store.ingestFile(t, SID)).toBe(0); // incomplete line: not yet
    appendFileSync(t, `${partial.slice(20)}\n`);
    expect(store.ingestFile(t, SID)).toBe(1);

    // Shorter than the saved offset: read from the start again, no double counting.
    writeFileSync(t, `${reply('m1', T0, U(1, 1))}\n`);
    store.ingestFile(t, SID);
    expect(store.events().map((e) => e.messageId)).toEqual(['m1', 'm2']);
    expect(store.ingestFile(join(dir, 'missing.jsonl'), SID)).toBe(0);
  });

  it('includes subagent transcripts as sidechain, and filters by session and time', () => {
    const dir = tmp();
    const store = new UsageStore(openDb(join(dir, 'csr.db')));
    const t = join(dir, `${SID}.jsonl`);
    writeFileSync(t, `${reply('m1', T0, U(1, 1))}\n`);
    mkdirSync(join(dir, SID, 'subagents'), { recursive: true });
    writeFileSync(join(dir, SID, 'subagents', 'agent-x.jsonl'), `${reply('s1', T0 + 5, U(4, 4))}\n`);
    writeFileSync(join(dir, SID, 'subagents', 'agent-x.meta.json'), '{}');
    expect(subagentTranscripts(t)).toHaveLength(1);
    expect(store.ingestSession(t, SID, 'csr-1')).toBe(2);
    expect(store.events().find((e) => e.messageId === 's1')!.sidechain).toBe(true);
    expect(store.events({ since: T0 + 1 }).map((e) => e.messageId)).toEqual(['s1']);
    expect(store.events({ session: { csrId: 'csr-1', claudeSessionId: 'other' } })).toHaveLength(2);
    expect(store.events({ session: { csrId: 'nope', claudeSessionId: 'other' } })).toHaveLength(0);
  });

  it('the Stop and SessionEnd hooks ingest the transcript they are given', () => {
    const dir = tmp();
    const db = openDb(join(dir, 'csr.db'));
    const t = join(dir, `${SID}.jsonl`);
    writeFileSync(t, `${reply('m1', T0, U(1, 1))}\n`);
    const deps = {
      registry: new SessionRegistry(db),
      ledger: new ToolLedger(db),
      usage: new UsageStore(db),
      repeatWindowMs: 0,
    };
    expect(handleHook('stop', { session_id: SID, transcript_path: t }, deps).note).toBe('usage +1');
    appendFileSync(t, `${reply('m2', T0, U(1, 1))}\n`);
    expect(handleHook('session-end', { session_id: SID, transcript_path: t }, deps).note).toBe('usage +1');
    expect(
      handleHook('stop', { session_id: SID, transcript_path: 'relative.jsonl' }, deps).note,
    ).toBeUndefined();
  });
});

describe('statusline snapshots', () => {
  it('keeps the latest reading per session, at most every 5 s', () => {
    const snaps = new StatusSnapshots(openDb(':memory:'));
    const input = (cost: number) => ({
      session_id: SID,
      model: { id: 'claude-opus-5-5', display_name: 'Opus' },
      cost: { total_cost_usd: cost },
      context_window: { used_percentage: 40 },
      rate_limits: { five_hour: { used_percentage: 12 }, seven_day: { used_percentage: 55 } },
    });
    snaps.save(snapshotFromStatusInput(input(0.5), T0)!);
    snaps.save(snapshotFromStatusInput(input(0.7), T0 + 1000)!); // throttled
    expect(snaps.list()[0]).toMatchObject({ costUsd: 0.5, at: T0 });
    snaps.save(snapshotFromStatusInput(input(0.9), T0 + 6000)!);
    expect(snaps.list()).toEqual([
      {
        claudeSessionId: SID,
        at: T0 + 6000,
        model: 'claude-opus-5-5',
        costUsd: 0.9,
        ctxPct: 40,
        fiveHourPct: 12,
        sevenDayPct: 55,
      },
    ]);
    expect(snapshotFromStatusInput({ model: {} }, T0)).toBeNull();
    expect(snapshotFromStatusInput({ session_id: SID }, T0)).toMatchObject({
      costUsd: null,
      fiveHourPct: null,
    });
  });
});

describe('usage report', () => {
  const ev = (id: string, sid: string, at: number, model: string, n: number, sidechain = false) => ({
    claudeSessionId: sid,
    messageId: id,
    at,
    model,
    input: n,
    output: 1,
    cacheRead: 10,
    cacheWrite: 0,
    sidechain,
  });

  it('aggregates by model, day and session; missing data reads as —', () => {
    const r = buildReport({
      since: T0 - 1,
      until: T0 + 2 * 86_400_000,
      events: [
        ev('a', 'S1', T0, 'opus', 100),
        ev('b', 'S1', T0 + 1, 'haiku', 5, true),
        ev('c', 'S2', T0 + 86_400_000, 'opus', 50),
      ],
      sessions: [{ csrId: 'abcdef1234', claudeSessionId: 'S1', cwd: '/w', lastAccount: 'acct-a' }],
      snapshots: [
        {
          claudeSessionId: 'S1',
          at: T0,
          model: 'opus',
          costUsd: 1.25,
          ctxPct: 3,
          fiveHourPct: 20,
          sevenDayPct: null,
        },
      ],
      compactions: 2,
      accountSwitches: 1,
      accounts: null,
      accountsNote: 'the proxy is not running',
    });
    expect(r.totals).toEqual({
      requests: 3,
      input: 155,
      output: 3,
      cacheRead: 30,
      cacheWrite: 0,
      tokens: 188,
    });
    expect(r.subagent.requests).toBe(1);
    expect(r.byModel.map((m) => [m.model, m.tokens])).toEqual([
      ['opus', 172],
      ['haiku', 16],
    ]);
    expect(r.byDay.map((d) => d.day)).toEqual([localDay(T0), localDay(T0 + 86_400_000)]);
    expect(r.bySession).toEqual([
      expect.objectContaining({ session: 'abcdef12', account: 'acct-a', costUsd: 1.25, tokens: 127 }),
      expect.objectContaining({ session: 'claude:S2', account: null, costUsd: null, cwd: null }),
    ]);
    const text = formatUsageReport(r, { by: ['model', 'day', 'session'] });
    expect(text).toContain('Total: 188 tokens in 3 replies (subagents: 16 in 1)');
    expect(text).toContain('~$1.25');
    expect(text).toMatch(/claude:S2 .*—\s+—\s+—$/m);
    expect(text).toContain('5h 20%, 7d —');
    expect(text).toContain('Per account:\n  — the proxy is not running');
  });

  it('shows TeamClaude per-account rows, and says when there is nothing', () => {
    const accounts = {
      window: '7d',
      available: true,
      since: 0,
      until: 1,
      totals: { requests: 2, tokens: 30, input: 10, cacheRead: 10, cacheWrite: 5, output: 5, refusals: 1 },
      accounts: [
        {
          account: 'acct-a',
          requests: 2,
          tokens: 30,
          input: 10,
          cacheRead: 10,
          cacheWrite: 5,
          output: 5,
          refusals: 1,
        },
      ],
      models: [],
    };
    const base = {
      since: 0,
      until: 1,
      events: [],
      sessions: [],
      snapshots: [],
      compactions: 0,
      accountSwitches: 0,
    };
    const text = formatUsageReport(buildReport({ ...base, accounts, accountsNote: null }), { by: ['model'] });
    expect(text).toContain('No usage recorded in this period.');
    expect(text).toContain('Per account (TeamClaude history, window 7d');
    expect(text).toMatch(/acct-a\s+2\s+10\s+10\s+5\s+5\s+30\s+1/);
  });

  it('parses --since and picks the TeamClaude window covering it', () => {
    const now = T0;
    expect(parseSince('24h', now)).toBe(now - 86_400_000);
    expect(parseSince('2w', now)).toBe(now - 14 * 86_400_000);
    expect(parseSince('all', now)).toBe(0);
    expect(parseSince(undefined, now)).toBe(now - 7 * 86_400_000);
    expect(parseSince('2026-11-01', now)).toBe(Date.parse('2026-11-01'));
    expect(() => parseSince('soon', now)).toThrow(/--since/);
    expect(teamclaudeWindow(now - 3_600_000, now)).toBe('5h');
    expect(teamclaudeWindow(now - 3 * 86_400_000, now)).toBe('7d');
    expect(teamclaudeWindow(0, now)).toBe('30d');
  });
});
