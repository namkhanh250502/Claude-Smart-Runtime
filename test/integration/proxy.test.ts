import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AccountManager } from '../../src/accounts/manager.js';
import { ProxyUnavailableError } from '../../src/errors.js';
import { launchClaude } from '../../src/launcher/launcher.js';
import { startMockUpstream, type MockUpstream } from '../helpers/mock-upstream.js';
import { createSandbox, fakeAccount, hasVendoredTeamClaude, type Sandbox } from '../helpers/sandbox.js';

const FAKE_CLAUDE = fileURLToPath(new URL('../helpers/fake-claude.mjs', import.meta.url));

async function post(baseUrl: string, sessionId = 'it-session') {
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
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe.skipIf(!hasVendoredTeamClaude)('TeamClaude integration (real proxy, mock upstream)', () => {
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

  function manager(s: Sandbox) {
    return new AccountManager({ adapter: s.adapter, configuredPort: s.port, clientMode: 'base-url' });
  }

  it('refuses to start with an empty pool and names the next step', async () => {
    sb = await createSandbox({ upstream: upstream.url, accounts: [] });
    await expect(manager(sb).ensureProxy()).rejects.toBeInstanceOf(ProxyUnavailableError);
  });

  it('starts the proxy, reports health/status, and is idempotent (TEST #1)', async () => {
    sb = await createSandbox({ upstream: upstream.url, accounts: [fakeAccount('a')] });
    const first = await manager(sb).ensureProxy();
    expect(first.started).toBe(true);
    expect(first.version).toBe('1.1.32');
    expect(first.env).toEqual({ ANTHROPIC_BASE_URL: `http://127.0.0.1:${sb.port}` });

    const second = await manager(sb).ensureProxy();
    expect(second.started).toBe(false);

    const res = await post(first.baseUrl);
    expect(res.status).toBe(200);
    // The proxy injects the pool account's token in place of the client's own login.
    const last = upstream.requests.at(-1)!;
    expect(last.credential).toContain('test-token-A');
    expect(last.credential).not.toContain('client-own-login');

    const status = await sb.adapter.status(sb.port);
    expect(status.accounts.map((a) => a.name)).toEqual(['acct-a']);
    expect(status.accounts[0]!.quota?.unified5h).toBeCloseTo(0.1);
  });

  it('fails over to the next account on a 5h quota rejection without surfacing the 429 (TEST #4)', async () => {
    sb = await createSandbox({ upstream: upstream.url, accounts: [fakeAccount('a'), fakeAccount('b')] });
    upstream.setBehaviour('test-token-A', { kind: 'quota-rejected', window: '5h' });
    const ep = await manager(sb).ensureProxy();

    const res = await post(ep.baseUrl);
    expect(res.status).toBe(200);
    const creds = upstream.requests.filter((r) => r.url.startsWith('/v1/messages')).map((r) => r.credential);
    expect(creds.some((c) => c.endsWith('test-token-A'))).toBe(true);
    expect(creds.at(-1)).toMatch(/test-token-B$/);

    const status = await sb.adapter.status(sb.port);
    const a = status.accounts.find((x) => x.name === 'acct-a')!;
    expect(a.quota?.unified5h).toBe(1);
    expect(a.status).not.toBe('active');
  });

  it('fails over on a 7d quota rejection (TEST #5)', async () => {
    sb = await createSandbox({ upstream: upstream.url, accounts: [fakeAccount('a'), fakeAccount('b')] });
    upstream.setBehaviour('test-token-A', { kind: 'quota-rejected', window: '7d' });
    const ep = await manager(sb).ensureProxy();
    const res = await post(ep.baseUrl);
    expect(res.status).toBe(200);
    expect(upstream.requests.at(-1)!.credential).toMatch(/test-token-B$/);
  });

  it('returns 429 to the client when every account is spent (TEST #6, notify policy)', async () => {
    sb = await createSandbox({ upstream: upstream.url, accounts: [fakeAccount('a'), fakeAccount('b')] });
    upstream.setBehaviour('test-token-A', { kind: 'quota-rejected', window: '5h' });
    upstream.setBehaviour('test-token-B', { kind: 'quota-rejected', window: '7d' });
    const ep = await manager(sb).ensureProxy();
    const res = await post(ep.baseUrl);
    expect(res.status).toBe(429);
  });

  it('launches claude with the proxy env and propagates its exit code', async () => {
    sb = await createSandbox({ upstream: upstream.url, accounts: [fakeAccount('a')] });
    const ep = await manager(sb).ensureProxy();
    const out = join(sb.root, 'fake-claude.json');
    const result = await launchClaude(
      {
        claudeBin: FAKE_CLAUDE,
        args: ['--model', 'sonnet', '--exit', '7'],
        cwd: sb.root,
        env: ep.env,
        baseEnv: { ...sb.env, FAKE_CLAUDE_OUT: out, HTTPS_PROXY: 'http://stale.example:9' },
      },
      undefined,
      { stdio: 'ignore' },
    );
    expect(result.exitCode).toBe(7);
    const report = JSON.parse(readFileSync(out, 'utf8')) as Record<string, unknown>;
    expect(report.base).toBe(ep.baseUrl);
    expect(report.csrActive).toBe('1');
    expect(report.httpsProxy).toBeNull();
    expect(report.status).toBe(200);
    expect(report.args).toEqual(['--model', 'sonnet', '--exit', '7']);
  });

  it('stops only the server it started; logs carry no token', async () => {
    sb = await createSandbox({ upstream: upstream.url, accounts: [fakeAccount('a')] });
    await manager(sb).ensureProxy();
    await post(sb.adapter.baseUrl(sb.port));
    expect(await sb.adapter.stop()).toBe(true);
    expect((await sb.adapter.health(sb.port, 500)).ok).toBe(false);
    expect(await sb.adapter.stop()).toBe(false);

    const logs = readdirSync(sb.paths.logsDir).map((f) => readFileSync(join(sb!.paths.logsDir, f), 'utf8'));
    for (const text of logs) expect(text).not.toMatch(/sk-ant-o[ar]t01-test/);
    expect(existsSync(join(sb.paths.runDir, 'teamclaude.pid'))).toBe(false);
  });
});
