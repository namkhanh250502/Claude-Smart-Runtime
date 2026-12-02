import { spawn } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AccountManager } from '../../src/accounts/manager.js';
import type { RotationSettings } from '../../src/accounts/settings.js';
import { ToolLedger } from '../../src/session/ledger.js';
import { SessionRegistry } from '../../src/session/registry.js';
import { openDb } from '../../src/store/db.js';
import { startMockUpstream, type MockUpstream } from '../helpers/mock-upstream.js';
import { createSandbox, fakeAccount, hasVendoredTeamClaude, type Sandbox } from '../helpers/sandbox.js';

const CLI = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));

/** Run `csr hook <event>` as Claude Code would: JSON on stdin, output on stdout. */
function runHook(
  env: NodeJS.ProcessEnv,
  event: string,
  input: object,
  extra: string[] = [],
): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, 'hook', event, ...extra], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout }));
    child.stdin.end(JSON.stringify(input));
  });
}

describe('hooks as separate processes', () => {
  it('two sessions writing in parallel: no lock errors, ledger kept apart (TEST #11)', async () => {
    const sb = await createSandbox({ upstream: 'http://127.0.0.1:9', accounts: [] });
    try {
      const env = { ...sb.env, CSR_HOME: sb.paths.home };
      const registry = new SessionRegistry(openDb(sb.paths.dbPath));
      const s1 = registry.create({ cwd: '/a' });
      const s2 = registry.create({ cwd: '/b' });
      const calls: Promise<{ code: number | null; stdout: string }>[] = [];
      for (let i = 0; i < 15; i++) {
        for (const s of [s1, s2]) {
          const e = { ...env, CSR_SESSION_ID: s.csrId };
          const input = { session_id: s.claudeSessionId, tool_name: 'Bash', tool_use_id: `t${i}` };
          calls.push(runHook(e, 'post-tool-use', { ...input, tool_input: { command: `step ${i}` } }));
          calls.push(runHook(e, 'stop', { session_id: s.claudeSessionId }));
        }
      }
      const results = await Promise.all(calls);
      expect(results.every((r) => r.code === 0)).toBe(true);

      const ledger = new ToolLedger(openDb(sb.paths.dbPath));
      expect(ledger.count(s1.claudeSessionId)).toBe(15);
      expect(ledger.count(s2.claudeSessionId)).toBe(15);
      const reg = new SessionRegistry(openDb(sb.paths.dbPath));
      expect(reg.get(s1.csrId)?.turns).toBe(15);
      expect(reg.get(s2.csrId)?.turns).toBe(15);
      const logs = readdirSync(sb.paths.logsDir).map((f) => readFileSync(join(sb.paths.logsDir, f), 'utf8'));
      expect(logs.join('\n')).not.toMatch(/hook failed|SQLITE_BUSY|database is locked/);
    } finally {
      await sb.cleanup();
    }
  });

  it('is fail-open: bad input, an unknown event or an unreadable db still exit 0 silently', async () => {
    const sb = await createSandbox({ upstream: 'http://127.0.0.1:9', accounts: [] });
    try {
      const env = { ...sb.env, CSR_HOME: sb.paths.home };
      const bad = await new Promise<{ code: number | null; stdout: string }>((resolve) => {
        const child = spawn(process.execPath, [CLI, 'hook', 'pre-tool-use'], { env });
        let stdout = '';
        child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
        child.on('close', (code) => resolve({ code, stdout }));
        child.stdin.end('{not json');
      });
      expect(bad).toEqual({ code: 0, stdout: '' });
      expect(await runHook(env, 'no-such-event', {})).toEqual({ code: 0, stdout: '' });
      const blocked = { ...env, CSR_HOME: '/dev/null/nope' };
      expect(await runHook(blocked, 'stop', { session_id: 'x' })).toEqual({ code: 0, stdout: '' });
    } finally {
      await sb.cleanup();
    }
  });
});

describe.skipIf(!hasVendoredTeamClaude)('proxy restart (real TeamClaude, mock upstream)', () => {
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

  const settings: RotationSettings = {
    switchThreshold: 0.98,
    distributeSessions: 'on',
    holdSeconds: 0,
    persistSessionAffinity: true,
    usageHistory: false,
  };

  async function send(baseUrl: string, sessionId: string) {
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
        messages: [{ role: 'user', content: sessionId }],
      }),
    });
    await res.text();
    return res.status;
  }

  /** What a client like Claude Code does: retry a request the connection dropped. */
  async function sendWithRetry(
    baseUrl: string,
    sessionId: string,
    tries = 20,
  ): Promise<{ status: number; attempts: number }> {
    for (let i = 1; i <= tries; i++) {
      try {
        return { status: await send(baseUrl, sessionId), attempts: i };
      } catch {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    throw new Error('never succeeded');
  }

  it('cuts the request in flight, the client retry succeeds, and the session keeps its account (TEST #8)', async () => {
    sb = await createSandbox({
      upstream: upstream.url,
      accounts: ['a', 'b', 'c'].map((id) => ({ ...fakeAccount(id), priority: 0 })),
    });
    const m = new AccountManager({
      adapter: sb.adapter,
      configuredPort: sb.port,
      clientMode: 'base-url',
      rotation: settings,
    });
    const ep = await m.ensureProxy();
    const lastCred = () =>
      upstream.requests.filter((r) => r.url.startsWith('/v1/messages')).at(-1)!.credential;

    // Pin a few sessions; each lands on some account.
    const pinned = new Map<string, string>();
    for (const s of ['s1', 's2', 's3', 's4']) {
      expect(await send(ep.baseUrl, s)).toBe(200);
      pinned.set(s, lastCred());
    }

    // A slow request is in flight when the proxy goes down.
    for (const id of ['A', 'B', 'C'])
      upstream.setBehaviour(`test-token-${id}`, { kind: 'ok', delayMs: 3000 });
    const inFlight = send(ep.baseUrl, 's1').then(
      () => 'completed',
      () => 'cut',
    );
    await new Promise((r) => setTimeout(r, 500));
    expect(await sb.adapter.stop()).toBe(true);
    expect(await inFlight).toBe('cut');
    for (const id of ['A', 'B', 'C']) upstream.setBehaviour(`test-token-${id}`, { kind: 'ok' });

    // Proxy back: the client's retry goes through, on the account the session had.
    const restart = m.ensureProxy();
    const retried = await sendWithRetry(ep.baseUrl, 's1');
    await restart;
    expect(retried.status).toBe(200);
    expect(lastCred()).toBe(pinned.get('s1'));
    for (const s of ['s2', 's3', 's4']) {
      expect(await send(ep.baseUrl, s)).toBe(200);
      expect(lastCred()).toBe(pinned.get(s));
    }
  });
});
