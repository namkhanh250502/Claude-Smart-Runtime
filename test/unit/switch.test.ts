import { describe, expect, it } from 'vitest';
import type { TeamClaudeAdapter } from '../../src/adapters/teamclaude.js';
import { AccountManager } from '../../src/accounts/manager.js';
import { resolveSwitchSession } from '../../src/cli/program.js';
import type { CsrSession } from '../../src/session/registry.js';

const UUID = '3f2a9c1e-0b7d-4e21-9a55-1c2d3e4f5a6b';

function fakeManager(opts: { running?: boolean } = {}) {
  const calls: { args: string[]; env?: NodeJS.ProcessEnv }[] = [];
  const adapter = {
    configPath: '/nonexistent/teamclaude.json',
    readConfigSummary: () => ({ exists: true, port: 4999, accountCount: 2 }),
    readAccounts: () => [
      { name: 'work@example.com', accountUuid: 'u-1' },
      { name: 'home@example.com', accountUuid: 'u-2' },
    ],
    health: async () => ({ ok: opts.running ?? true }),
    runCli: async (args: string[], o: { env?: NodeJS.ProcessEnv } = {}) => {
      calls.push({ args, ...(o.env ? { env: o.env } : {}) });
      return { code: 0, output: 'ok' };
    },
  } as unknown as TeamClaudeAdapter;
  return { m: new AccountManager({ adapter, configuredPort: 4999, clientMode: 'base-url' }), calls };
}

describe('csr accounts switch', () => {
  it('maps onto `teamclaude switch` with the resolved account name', async () => {
    const { m, calls } = fakeManager();
    await m.switchAccount();
    expect((await m.switchAccount({ name: 'HOME@example.com' })).account).toBe('home@example.com');
    await m.switchAccount({ name: 'u-1', sessionId: UUID });
    await m.switchAccount({ sessionId: UUID, clear: true });
    expect(calls.map((c) => c.args)).toEqual([
      ['switch'],
      ['switch', 'home@example.com'],
      ['switch', '--session', UUID, '--to', 'work@example.com'],
      ['switch', '--session', UUID, '--clear'],
    ]);
  });

  it('does not let TeamClaude pick up the session from the environment', async () => {
    const { m, calls } = fakeManager();
    process.env.CLAUDE_CODE_SESSION_ID = UUID;
    try {
      await m.switchAccount({ name: 'work@example.com' });
    } finally {
      delete process.env.CLAUDE_CODE_SESSION_ID;
    }
    expect(calls[0]!.env?.CLAUDE_CODE_SESSION_ID).toBeUndefined();
  });

  it('refuses bad combinations, unknown accounts and a stopped proxy before calling TeamClaude', async () => {
    const { m, calls } = fakeManager();
    await expect(m.switchAccount({ clear: true })).rejects.toThrow(/--clear needs --session/);
    await expect(m.switchAccount({ name: 'work@example.com', sessionId: UUID, clear: true })).rejects.toThrow(
      /not both/,
    );
    await expect(m.switchAccount({ name: 'nobody' })).rejects.toThrow(/No account named/);
    const stopped = fakeManager({ running: false });
    await expect(stopped.m.switchAccount({ name: 'work@example.com' })).rejects.toThrow(
      /proxy is not running/,
    );
    expect([...calls, ...stopped.calls]).toEqual([]);
  });

  it('resolves --session to a Claude Code session id', () => {
    const session = { csrId: 'csr-1', claudeSessionId: UUID } as CsrSession;
    const registry = () => ({
      get: (id: string) => (id === 'csr-1' ? session : null),
      find: (ref: string) => {
        if ('csr-1'.startsWith(ref) || ref === 'my-task') return session;
        throw new Error(`No session matches "${ref}"`);
      },
    });
    expect(resolveSwitchSession('csr', registry, {})).toBe(UUID);
    expect(resolveSwitchSession('my-task', registry, {})).toBe(UUID);
    // A full Claude Code id csr never launched is passed through; anything else must match a csr session.
    const other = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    expect(resolveSwitchSession(other, registry, {})).toBe(other);
    expect(() => resolveSwitchSession('zzz', registry, {})).toThrow(/No session matches/);
    // No reference: the session this runs in.
    expect(resolveSwitchSession(true, registry, { CLAUDE_CODE_SESSION_ID: other })).toBe(other);
    expect(resolveSwitchSession(true, registry, { CSR_SESSION_ID: 'csr-1' })).toBe(UUID);
    expect(() => resolveSwitchSession(true, registry, {})).toThrow(
      /not running inside a Claude Code session/,
    );
  });
});
