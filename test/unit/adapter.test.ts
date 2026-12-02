import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AccountManager } from '../../src/accounts/manager.js';
import { TeamClaudeAdapter } from '../../src/adapters/teamclaude.js';
import { csrCommandName, NoAccountsError } from '../../src/errors.js';
import { proxyEnvFor } from '../../src/session/runner.js';
import type { AppContext } from '../../src/context.js';
import { resolveCsrPaths } from '../../src/paths.js';

function setup(config?: object, mode = 0o600, fetchImpl?: typeof fetch) {
  const root = mkdtempSync(join(tmpdir(), 'csr-ad-'));
  const paths = resolveCsrPaths({ CSR_HOME: root });
  const configPath = join(root, 'tc', 'teamclaude.json');
  if (config) {
    mkdirSync(join(root, 'tc'), { recursive: true });
    writeFileSync(configPath, JSON.stringify(config), { mode });
  }
  const adapter = new TeamClaudeAdapter({
    paths,
    version: '1.1.32',
    configPath,
    port: 3456,
    startTimeoutMs: 1000,
    ...(fetchImpl ? { fetchImpl } : {}),
  });
  return { adapter, paths };
}

const refused = (async () => {
  throw new Error('ECONNREFUSED');
}) as unknown as typeof fetch;

describe('TeamClaudeAdapter', () => {
  it('summarises a missing config with the configured port', () => {
    expect(setup().adapter.readConfigSummary()).toEqual({ exists: false, port: 3456, accountCount: 0 });
  });

  it('reads only port, account count and file mode', () => {
    const s = setup(
      { proxy: { port: 4001 }, accounts: [{ accessToken: 'sk-ant-oat01-x' }, {}] },
      0o644,
    ).adapter.readConfigSummary();
    expect(s).toEqual({ exists: true, port: 4001, accountCount: 2, mode: 0o644 });
    expect(JSON.stringify(s)).not.toContain('sk-ant');
  });

  it("falls back to TeamClaude's default port when the config names none", () => {
    expect(setup({ accounts: [] }).adapter.readConfigSummary().port).toBe(3456);
  });

  it('pins its own config file and disables self-update in the TeamClaude env', () => {
    const env = setup().adapter.teamclaudeEnv({ TEAMROUTER_CONFIG: '/elsewhere.json', PATH: '/bin' });
    expect(env.TEAMROUTER_CONFIG).toBeUndefined();
    expect(env.TEAMCLAUDE_CONFIG).toMatch(/tc\/teamclaude\.json$/);
    expect(env.TEAMCLAUDE_DISABLE_AUTOUPDATE).toBe('1');
  });

  it('reports an unreachable proxy as unhealthy rather than throwing', async () => {
    const h = await setup(undefined, 0o600, refused).adapter.health(3456);
    expect(h.ok).toBe(false);
  });

  it('refuses to start without the vendored package', async () => {
    await expect(setup({ accounts: [{}] }, 0o600, refused).adapter.start(3456)).rejects.toMatchObject({
      code: 'DEPENDENCY_MISSING',
      hint: expect.stringMatching(/csr proxy install/),
    });
  });
});

describe('AccountManager', () => {
  it('prefers the port from TeamClaude config and warns about the mismatch', () => {
    const { adapter } = setup({ proxy: { port: 4555 }, accounts: [] });
    const m = new AccountManager({ adapter, configuredPort: 3456, clientMode: 'base-url' });
    expect(m.resolvePort()).toBe(4555);
    expect(m.warnings[0]).toMatch(/4555/);
  });

  it('asks for an account when the pool is empty and the proxy is down', async () => {
    const { adapter } = setup({ accounts: [] }, 0o600, refused);
    const m = new AccountManager({ adapter, configuredPort: 3456, clientMode: 'base-url' });
    const err = await m.ensureProxy().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NoAccountsError);
    expect((err as NoAccountsError).exitCode).toBe(3);
    expect((err as NoAccountsError).hint).toMatch(/accounts add.*--direct/);
  });

  it('names the command the way it was run: csr, or pnpm dev from a checkout', () => {
    expect(csrCommandName('/usr/local/lib/node_modules/csr/dist/cli.js')).toBe('csr');
    expect(csrCommandName('/repo/src/cli/bin.ts')).toBe('pnpm dev');
    expect(csrCommandName(undefined)).toBe('csr');
  });
});

describe('launch with an empty pool', () => {
  /** Just the parts of AppContext proxyEnvFor touches: an empty pool until add() runs. */
  function fakeApp(policy: 'fail' | 'direct' = 'fail') {
    let accounts = 0;
    const calls: string[] = [];
    const app = {
      loaded: { config: { runtime: { proxyDownPolicy: policy } } },
      accounts: {
        warnings: [],
        ensureProxy: async () => {
          calls.push('ensureProxy');
          if (accounts === 0) throw new NoAccountsError('No accounts in the pool yet', 'hint');
          return {
            env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' },
            port: 1,
            started: true,
            version: '1.1.32',
            baseUrl: 'http://127.0.0.1:1',
          };
        },
      },
    } as unknown as AppContext;
    return { app, calls, addAccount: () => accounts++ };
  }
  const warn = () => undefined;

  it('without a person at the terminal: fails with exit 3 as before', async () => {
    const { app } = fakeApp();
    await expect(proxyEnvFor(app, false, warn)).rejects.toBeInstanceOf(NoAccountsError);
  });

  it('"add": signs in, then carries on through the proxy', async () => {
    const { app, calls, addAccount } = fakeApp();
    const res = await proxyEnvFor(app, false, warn, async () => {
      addAccount();
      return 'added';
    });
    expect(res).toEqual({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' }, port: 1 });
    expect(calls).toEqual(['ensureProxy', 'ensureProxy']);
  });

  it('"direct": runs claude without the pool; "quit": the original error', async () => {
    const { app } = fakeApp();
    const notes: string[] = [];
    expect(
      await proxyEnvFor(
        app,
        false,
        (m) => notes.push(m),
        async () => 'direct',
      ),
    ).toEqual({ env: {}, port: null });
    expect(notes[0]).toMatch(/directly this time/);
    await expect(proxyEnvFor(app, false, warn, async () => 'quit')).rejects.toBeInstanceOf(NoAccountsError);
  });

  it('proxyDownPolicy: direct still falls back on its own when nobody is asked', async () => {
    const { app } = fakeApp('direct');
    expect(await proxyEnvFor(app, false, warn)).toEqual({ env: {}, port: null });
  });
});
