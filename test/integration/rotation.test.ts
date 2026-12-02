import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AccountManager } from '../../src/accounts/manager.js';
import type { RotationSettings } from '../../src/accounts/settings.js';
import { quotaRows, quotaSchema } from '../../src/quota/quota.js';
import { SwitchEventLog, watchSwitches } from '../../src/quota/switch-events.js';
import { openDb } from '../../src/store/db.js';
import { startMockUpstream, type MockUpstream } from '../helpers/mock-upstream.js';
import { createSandbox, fakeAccount, hasVendoredTeamClaude, type Sandbox } from '../helpers/sandbox.js';

const DEFAULTS: RotationSettings = {
  switchThreshold: 0.98,
  distributeSessions: 'off',
  holdSeconds: 0,
  persistSessionAffinity: false,
  usageHistory: false,
};

async function post(baseUrl: string, sessionId: string) {
  const started = Date.now();
  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-claude-code-session-id': sessionId,
      authorization: 'Bearer sk-ant-oat01-client-own-login',
    },
    body: JSON.stringify({
      model: 'claude-sonnet-5-5',
      max_tokens: 8,
      messages: [{ role: 'user', content: `hi from ${sessionId}` }],
    }),
  });
  await res.text();
  return { status: res.status, ms: Date.now() - started };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!hasVendoredTeamClaude)('rotation and quota (real TeamClaude, mock upstream)', () => {
  let upstream: MockUpstream;
  let sb: Sandbox | undefined;

  beforeEach(async () => {
    upstream = await startMockUpstream();
  });
  afterEach(async () => {
    await sb?.cleanup();
    sb = undefined;
    await upstream.close();
  });

  function manager(s: Sandbox, rotation?: Partial<RotationSettings>) {
    return new AccountManager({
      adapter: s.adapter,
      configuredPort: s.port,
      clientMode: 'base-url',
      backupsDir: s.paths.backupsDir,
      ...(rotation ? { rotation: { ...DEFAULTS, ...rotation } } : {}),
    });
  }
  const rawConfig = () => JSON.parse(readFileSync(sb!.tcConfig, 'utf8')) as Record<string, unknown>;
  const credsUsed = () =>
    upstream.requests.filter((r) => r.url.startsWith('/v1/messages')).map((r) => r.credential.slice(-1));

  it('syncs accounts.yaml settings into TeamClaude without touching the accounts', async () => {
    sb = await createSandbox({ upstream: upstream.url, accounts: [fakeAccount('a'), fakeAccount('b')] });
    const accountsBefore = JSON.stringify(rawConfig().accounts);
    const m = manager(sb, {
      switchThreshold: 0.9,
      distributeSessions: 'adaptive',
      holdSeconds: 30,
      persistSessionAffinity: true,
      usageHistory: true,
    });
    const proxyBefore = rawConfig().proxy as Record<string, unknown>;

    expect((await m.syncSettings({ dryRun: true })).changes).toHaveLength(5);
    expect(rawConfig().holdSeconds).toBeUndefined(); // dry run wrote nothing

    const res = await m.syncSettings();
    expect(res.applied).toBe(true);
    expect(res.restartNeeded).toBe(false);
    const cfg = rawConfig();
    expect(cfg.switchThreshold).toBe(0.9);
    expect(cfg.distributeSessions).toBe('adaptive');
    expect(cfg.holdSeconds).toBe(30);
    expect(cfg.persistSessionAffinity).toBe(true);
    // usageHistory lives under proxy; the rest of proxy (port, key) is kept.
    expect(cfg.proxy).toEqual({ ...proxyBefore, usageHistory: true });
    // Tokens and every account row are as they were (ids may be added by TeamClaude).
    const strip = (rows: unknown) => (rows as Record<string, unknown>[]).map(({ id: _id, ...rest }) => rest);
    expect(strip(cfg.accounts)).toEqual(strip(JSON.parse(accountsBefore)));

    expect((await m.syncSettings()).changes).toEqual([]); // idempotent
    const snaps = readdirSync(sb.paths.backupsDir).filter((f) => f.startsWith('settings-'));
    expect(snaps).toHaveLength(1);
    expect(readFileSync(join(sb.paths.backupsDir, snaps[0]!), 'utf8')).not.toMatch(/sk-ant|test-token/);
  });

  it('applies the threshold live and asks for a restart for startup-only keys', async () => {
    sb = await createSandbox({ upstream: upstream.url, accounts: [fakeAccount('a')] });
    await manager(sb).ensureProxy();
    const m = manager(sb, { switchThreshold: 0.75, persistSessionAffinity: true });
    const res = await m.syncSettings();
    expect(res.changes.map((c) => c.key).sort()).toEqual(['persistSessionAffinity', 'switchThreshold']);
    expect(res.restartNeeded).toBe(true);
    const status = await sb.adapter.status(sb.port);
    expect(status.switchThreshold).toBe(0.75);

    // ensureProxy on a running proxy syncs too and surfaces the restart warning.
    const m2 = manager(sb, { switchThreshold: 0.75, persistSessionAffinity: false });
    await m2.ensureProxy();
    expect(m2.warnings.join('\n')).toMatch(/persistSessionAffinity.*csr proxy restart/);
  });

  it('keeps sessions on the preferred account, and spreads them when distribute is on (TEST #2)', async () => {
    const accts = ['a', 'b', 'c'].map((id, i) => ({ ...fakeAccount(id), priority: i }));
    sb = await createSandbox({ upstream: upstream.url, accounts: accts });
    const ep = await manager(sb, {}).ensureProxy();
    for (const s of ['s1', 's2', 's3']) expect((await post(ep.baseUrl, s)).status).toBe(200);
    expect(new Set(credsUsed())).toEqual(new Set(['A']));

    await sb.cleanup();
    upstream.requests.length = 0;
    const equal = ['a', 'b', 'c'].map((id) => ({ ...fakeAccount(id), priority: 0 }));
    sb = await createSandbox({ upstream: upstream.url, accounts: equal });
    const ep2 = await manager(sb, { distributeSessions: 'on' }).ensureProxy();
    for (let i = 0; i < 6; i++) expect((await post(ep2.baseUrl, `d${i}`)).status).toBe(200);
    expect(new Set(credsUsed()).size).toBeGreaterThanOrEqual(2);
  });

  it('rides out a short rate limit without showing the client an error (TEST #3)', async () => {
    sb = await createSandbox({ upstream: upstream.url, accounts: [fakeAccount('a'), fakeAccount('b')] });
    upstream.setBehaviour('test-token-A', { kind: 'rate-limited', retryAfter: 2 });
    const ep = await manager(sb, {}).ensureProxy();
    const res = await post(ep.baseUrl, 'rl');
    expect(res.status).toBe(200);
    expect(res.ms).toBeLessThan(60_000);
  });

  it('fails over when an account answers 5xx overloaded', async () => {
    sb = await createSandbox({ upstream: upstream.url, accounts: [fakeAccount('a'), fakeAccount('b')] });
    upstream.setBehaviour('test-token-A', { kind: 'overloaded' });
    const ep = await manager(sb, {}).ensureProxy();
    const res = await post(ep.baseUrl, 'ov');
    expect(res.status).toBe(200);
    expect(credsUsed().at(-1)).toBe('B');
  });

  it('does not go back to a 7d-spent account before its reset (TEST #5)', async () => {
    sb = await createSandbox({ upstream: upstream.url, accounts: [fakeAccount('a'), fakeAccount('b')] });
    upstream.setBehaviour('test-token-A', { kind: 'quota-rejected', window: '7d' });
    const ep = await manager(sb, {}).ensureProxy();
    expect((await post(ep.baseUrl, 'w1')).status).toBe(200);
    const triedA = credsUsed().filter((c) => c === 'A').length;
    // A is reachable again upstream, but its 7d window has not reset: new sessions stay off it.
    upstream.setBehaviour('test-token-A', { kind: 'ok' });
    for (const s of ['w2', 'w3', 'w4']) expect((await post(ep.baseUrl, s)).status).toBe(200);
    expect(credsUsed().filter((c) => c === 'A').length).toBe(triedA);
  });

  it('records a switch event when quota rotation moves the pool (TEST #4: switch_events +1)', async () => {
    sb = await createSandbox({ upstream: upstream.url, accounts: [fakeAccount('a'), fakeAccount('b')] });
    const ep = await manager(sb, {}).ensureProxy();
    const log = new SwitchEventLog(openDb(sb.paths.dbPath));
    const watcher = watchSwitches({ adapter: sb.adapter, port: sb.port, log, intervalMs: 100 });
    await sleep(300);
    expect(log.read()).toHaveLength(0);

    upstream.setBehaviour('test-token-A', { kind: 'quota-rejected', window: '5h' });
    expect((await post(ep.baseUrl, 'sw')).status).toBe(200);
    await sleep(400);
    await watcher.stop();

    const events = log.read();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ from: 'acct-a', to: 'acct-b', fromUtil5h: 1 });
    expect(JSON.stringify(events)).not.toMatch(/sk-ant|test-token/);

    const quota = quotaRows(quotaSchema.parse(await sb.adapter.quota(sb.port)));
    expect(quota.accounts.find((a) => a.name === 'acct-a')?.fiveHour.usedPct).toBe(1);
    expect(quota.accounts.find((a) => a.name === 'acct-b')?.fiveHour.usedPct).toBeCloseTo(0.1);
  });

  it('holds a request while every account is spent, then serves it after the reset (TEST #6, hold)', async () => {
    sb = await createSandbox({ upstream: upstream.url, accounts: [fakeAccount('a'), fakeAccount('b')] });
    upstream.setBehaviour('test-token-A', { kind: 'quota-rejected', window: '5h', resetInSec: 3 });
    upstream.setBehaviour('test-token-B', { kind: 'quota-rejected', window: '5h', resetInSec: 3 });
    const ep = await manager(sb, { holdSeconds: 20 }).ensureProxy();
    expect(rawConfig().holdSeconds).toBe(20); // synced before the proxy started

    setTimeout(() => {
      upstream.setBehaviour('test-token-A', { kind: 'ok' });
      upstream.setBehaviour('test-token-B', { kind: 'ok' });
    }, 1500);
    const res = await post(ep.baseUrl, 'hold');
    expect(res.status).toBe(200);
    expect(res.ms).toBeGreaterThan(1000);
  });

  it('switches the whole proxy, pins and unpins one session (csr accounts switch)', async () => {
    const accts = ['a', 'b'].map((id, i) => ({ ...fakeAccount(id), priority: i }));
    sb = await createSandbox({ upstream: upstream.url, accounts: accts });
    const m = manager(sb, {});
    await expect(m.switchAccount({ name: 'acct-b' })).rejects.toThrow(/proxy is not running/);
    const ep = await m.ensureProxy();
    const lastCred = () => credsUsed().at(-1);

    expect((await post(ep.baseUrl, 's1')).status).toBe(200);
    expect(lastCred()).toBe('A');
    const list = await m.switchAccount();
    expect(list.output).toMatch(/^\* acct-a$/m);
    expect(list.output).toMatch(/^ {2}acct-b$/m);

    const sw = await m.switchAccount({ name: 'ACCT-B' }); // name is case-insensitive in csr
    expect(sw.account).toBe('acct-b');
    expect(sw.output).toMatch(/Switched to "acct-b"/);
    await post(ep.baseUrl, 's2');
    expect(lastCred()).toBe('B');
    expect((await m.switchAccount()).output).toMatch(/^\* acct-b$/m);

    // Pin one session back to A; the others stay on B.
    const pin = await m.switchAccount({ name: 'acct-a', sessionId: 's3' });
    expect(pin.output).toMatch(/pinned to "acct-a"/);
    await post(ep.baseUrl, 's3');
    expect(lastCred()).toBe('A');
    await post(ep.baseUrl, 's4');
    expect(lastCred()).toBe('B');
    const unpin = await m.switchAccount({ sessionId: 's3', clear: true });
    expect(unpin.output).toMatch(/unpinned/);
    await post(ep.baseUrl, 's3');
    expect(lastCred()).toBe('B');

    await expect(m.switchAccount({ name: 'nobody' })).rejects.toThrow(/No account named "nobody"/);
    for (const r of [list, sw, pin, unpin]) expect(r.output).not.toMatch(/sk-ant|test-token/);
  });
});
