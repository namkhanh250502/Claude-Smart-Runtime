import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  actualSettings,
  desiredSettings,
  diffSettings,
  thresholdPercentArg,
} from '../../src/accounts/settings.js';
import { accountsSchema, runtimeSchema } from '../../src/config/schema.js';
import { formatQuotaTable, quotaRows, quotaSchema, untilReset } from '../../src/quota/quota.js';
import { currentAccountName, SwitchEventLog, switchEventFrom } from '../../src/quota/switch-events.js';
import { statusSchema } from '../../src/adapters/teamclaude.js';

const accounts = (o: object = {}) => accountsSchema.parse(o);
const runtime = (o: object = {}) => runtimeSchema.parse(o);

describe('rotation settings', () => {
  it('maps CSR config to TeamClaude settings; hold applies only with onAllExhausted: hold', () => {
    expect(desiredSettings(accounts(), runtime())).toEqual({
      switchThreshold: 0.98,
      distributeSessions: 'off',
      holdSeconds: 0,
      persistSessionAffinity: true,
    });
    expect(
      desiredSettings(
        accounts({ holdSeconds: 300, distributeSessions: true }),
        runtime({ onAllExhausted: 'hold' }),
      ),
    ).toMatchObject({ holdSeconds: 300, distributeSessions: 'on' });
  });

  it("reads TeamClaude's values the way TeamClaude does, defaults included", () => {
    expect(actualSettings({})).toEqual({
      switchThreshold: 0.98,
      distributeSessions: 'off',
      holdSeconds: 0,
      persistSessionAffinity: false,
    });
    expect(actualSettings({ distributeSessions: 'even', switchThreshold: 0.9 }).distributeSessions).toBe(
      'on',
    );
    expect(actualSettings({ distributeSessions: 'adaptive' }).distributeSessions).toBe('adaptive');
    // A per-bucket table is something CSR cannot express: it reads as different.
    expect(actualSettings({ switchThreshold: { unified7d: 0.9 } }).switchThreshold).toBeNull();
  });

  it('lists only differing keys and marks the startup-only ones', () => {
    const changes = diffSettings(actualSettings({ switchThreshold: 0.98 }), {
      switchThreshold: 0.95,
      distributeSessions: 'off',
      holdSeconds: 0,
      persistSessionAffinity: true,
    });
    expect(changes).toEqual([
      { key: 'switchThreshold', from: 0.98, to: 0.95, startupOnly: false },
      { key: 'persistSessionAffinity', from: false, to: true, startupOnly: true },
    ]);
  });

  it('formats the threshold as TeamClaude takes it (percent, 0.1 step)', () => {
    expect(thresholdPercentArg(0.98)).toBe('98');
    expect(thresholdPercentArg(0.955)).toBe('95.5');
    expect(thresholdPercentArg(1)).toBe('100');
  });

  it('rejects config TeamClaude cannot take', () => {
    expect(() => accounts({ switchThreshold: 0 })).toThrow();
    expect(() => accounts({ distributeSessions: 'random' })).toThrow();
    expect(() => accounts({ priorities: { a: 1 } })).toThrow(); // removed in Phase 3
  });
});

const QUOTA = {
  accounts: [
    {
      name: 'a',
      status: 'active',
      buckets: {
        fiveHour: { utilization: 0.42, resetAt: 1_000_000 + 2 * 3600_000 + 5 * 60_000 },
        weeklyShared: { utilization: 0.9, resetAt: 1_000_000 + 3 * 86_400_000 + 4 * 3600_000 },
        weeklySonnet: null,
      },
      extra: 'ignored',
    },
    { name: 'b', disabled: true, buckets: {} },
  ],
  aggregate: { fiveHour: null, weeklyShared: null },
  warmup: { enabled: false },
};

describe('quota', () => {
  it('renders known values and dashes for missing ones, never inventing a number', () => {
    const data = quotaRows(quotaSchema.parse(QUOTA));
    expect(data.pool).toBeNull();
    const text = formatQuotaTable(data, 1_000_000);
    expect(text).toMatch(/^ACCOUNT\s+STATE\s+5H\s+RESET\s+7D\s+RESET\s+7D SONNET/);
    expect(text).toMatch(/a\s+active\s+42%\s+2h05m\s+90%\s+3d4h\s+—/);
    expect(text).toMatch(/b\s+disabled\s+—\s+—\s+—\s+—\s+—/);
  });

  it('formats time until reset', () => {
    expect(untilReset(null)).toBe('—');
    expect(untilReset(500, 1000)).toBe('now');
    expect(untilReset(1000 + 30 * 60_000, 1000)).toBe('30m');
  });
});

describe('switch events', () => {
  const status = (current: unknown, accounts: object[] = []) =>
    statusSchema.parse({ currentAccount: current, accounts });

  it('reads the current account whether TeamClaude gives a name or an object', () => {
    expect(currentAccountName(status('a'))).toBe('a');
    expect(currentAccountName(status({ name: 'b', index: 1 }))).toBe('b');
    expect(currentAccountName(status(null))).toBeNull();
  });

  it('describes the account left behind', () => {
    const s = status('b', [
      { name: 'a', type: 'oauth', status: 'exhausted', quota: { unified5h: 1, unified7d: 0.4 } },
      { name: 'b', type: 'oauth' },
    ]);
    expect(switchEventFrom('b', s, new Date(0))).toBeNull();
    expect(switchEventFrom('a', s, new Date(0), 7)).toEqual({
      at: '1970-01-01T00:00:00.000Z',
      from: 'a',
      to: 'b',
      fromStatus: 'exhausted',
      fromUtil5h: 1,
      fromUtil7d: 0.4,
      observer: 7,
    });
  });

  it('appends JSONL at 600, skips a repeat seen within a minute, survives a torn line', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'csr-ev-')), 'events', 'switch-events.jsonl');
    const log = new SwitchEventLog(path);
    const ev = (at: string, from = 'a', to = 'b') => ({ at, from, to, observer: 1 });
    expect(log.record(ev('2026-01-01T00:00:00Z'))).toBe(true);
    expect(log.record(ev('2026-01-01T00:00:30Z'))).toBe(false);
    expect(log.record(ev('2026-01-01T00:00:40Z', 'b', 'a'))).toBe(true);
    expect(log.record(ev('2026-01-01T00:05:00Z', 'a', 'b'))).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    writeFileSync(path, `${readFileSync(path, 'utf8')}{"torn`);
    expect(log.read().map((e) => `${e.from}>${e.to}`)).toEqual(['a>b', 'b>a', 'a>b']);
    expect(log.recent(1)[0]!.at).toBe('2026-01-01T00:05:00Z');
  });
});
