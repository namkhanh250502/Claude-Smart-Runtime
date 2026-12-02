import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { describeChange, formatAccountTable } from '../../src/accounts/format.js';
import { AccountManager } from '../../src/accounts/manager.js';
import {
  credentialFiles,
  enforcePermissions,
  snapshotAccounts,
  toAccountInfos,
} from '../../src/accounts/metadata.js';
import { TeamClaudeAdapter } from '../../src/adapters/teamclaude.js';
import { parsePriority } from '../../src/cli/program.js';
import { resolveCsrPaths } from '../../src/paths.js';

const SECRET_ROW = {
  id: 'e1',
  name: 'me@example.com',
  type: 'oauth',
  source: 'login',
  accountUuid: 'acc-1',
  orgUuid: 'org-1',
  orgName: 'Personal',
  hasClaudeMax: true,
  rateLimitTier: 'default_claude_max_20x',
  priority: 2,
  accessToken: 'sk-ant-oat01-SECRET-ACCESS',
  refreshToken: 'sk-ant-ort01-SECRET-REFRESH',
  apiKey: 'sk-ant-api03-SECRET-KEY',
  routing: 'socks5h://user:pass@host:1080',
  expiresAt: 4102444800000,
};

const refused = (async () => {
  throw new Error('ECONNREFUSED');
}) as unknown as typeof fetch;

function tmp() {
  return mkdtempSync(join(tmpdir(), 'csr-acct-'));
}

function manager(rows: object[], allowImport = false) {
  const root = tmp();
  const configPath = join(root, 'tc', 'teamclaude.json');
  mkdirSync(join(root, 'tc'), { recursive: true });
  writeFileSync(configPath, JSON.stringify({ accounts: rows }), { mode: 0o600 });
  const adapter = new TeamClaudeAdapter({
    paths: resolveCsrPaths({ CSR_HOME: root }),
    version: '1.1.32',
    configPath,
    port: 3456,
    startTimeoutMs: 1000,
    fetchImpl: refused,
  });
  return new AccountManager({
    adapter,
    configuredPort: 3456,
    clientMode: 'base-url',
    backupsDir: join(root, 'backups'),
    allowImport,
  });
}

describe('account metadata', () => {
  it('copies only allowlisted fields: no token, key or routing URL', () => {
    const [info] = toAccountInfos([SECRET_ROW]);
    const text = JSON.stringify(info);
    expect(text).not.toMatch(/SECRET|sk-ant|user:pass/);
    expect(info).toMatchObject({
      index: 0,
      name: 'me@example.com',
      provider: 'anthropic',
      tier: 'max',
      priority: 2,
      disabled: false,
      hasRouting: true,
      orgName: 'Personal',
    });
  });

  it('tolerates malformed rows', () => {
    const infos = toAccountInfos([null, 'x', { type: 'api', disabled: true }]);
    expect(infos.map((a) => a.name)).toEqual(['#0', '#1', '#2']);
    expect(infos[2]).toMatchObject({ type: 'api', provider: 'anthropic', disabled: true });
  });

  it('tightens the TeamClaude dir to 700 and credential files to 600', () => {
    const dir = join(tmp(), 'tc');
    mkdirSync(dir, { mode: 0o755 });
    const cfg = join(dir, 'teamclaude.json');
    writeFileSync(cfg, '{}', { mode: 0o644 });
    writeFileSync(join(dir, 'teamclaude.state.json'), '{}', { mode: 0o644 });
    writeFileSync(join(dir, 'unrelated.txt'), '', { mode: 0o644 });
    expect(
      credentialFiles(cfg)
        .map((f) => f.split('/').pop())
        .sort(),
    ).toEqual(['teamclaude.json', 'teamclaude.state.json']);
    const fixes = enforcePermissions(cfg);
    expect(fixes).toHaveLength(3);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(cfg).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'unrelated.txt')).mode & 0o777).toBe(0o644);
    expect(enforcePermissions(cfg)).toEqual([]);
  });

  it('writes metadata snapshots at 600 and keeps the newest N', () => {
    const dir = join(tmp(), 'backups');
    const infos = toAccountInfos([SECRET_ROW]);
    for (let i = 0; i < 5; i++) {
      snapshotAccounts(dir, 'disable-me', infos, 3, new Date(Date.UTC(2026, 0, 1, 0, 0, i)));
    }
    const files = readdirSync(dir).sort();
    expect(files).toHaveLength(3);
    expect(files[0]).toContain('2026-01-01T00-00-02');
    const path = join(dir, files[2]!);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, 'utf8')).not.toMatch(/sk-ant/);
  });
});

describe('AccountManager accounts', () => {
  it('lists config metadata without live data when the proxy is down', async () => {
    const rows = await manager([SECRET_ROW]).list();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.live).toBeUndefined();
  });

  it('finds accounts by name, case-insensitively, and names the known ones otherwise', () => {
    const m = manager([SECRET_ROW, { name: 'work', type: 'oauth' }]);
    expect(m.find('ME@example.com').name).toBe('me@example.com');
    expect(() => m.find('nobody')).toThrow(/No account named "nobody"/);
    try {
      m.find('nobody');
    } catch (err) {
      expect((err as { hint?: string }).hint).toMatch(/me@example\.com, work/);
    }
  });

  it("refuses to import Claude Code's login unless allowImport is set", async () => {
    await expect(manager([]).importClaudeCodeLogin()).rejects.toMatchObject({
      code: 'ACCOUNT_OPERATION_FAILED',
      hint: expect.stringMatching(/csr accounts add/),
    });
  });
});

describe('account output', () => {
  it('renders a table with dashes for missing quota and a proxy-down note', () => {
    const rows = toAccountInfos([SECRET_ROW, { name: 'b', type: 'oauth', disabled: true }]);
    const text = formatAccountTable(rows, false);
    expect(text).toMatch(/^NAME\s+PLAN\s+PRIO\s+STATE\s+5H\s+7D\s+SESSIONS/);
    expect(text).toMatch(/me@example\.com\s+max\s+2\s+enabled\s+—\s+—\s+—/);
    expect(text).toMatch(/b\s+—\s+0\s+disabled/);
    expect(text).toMatch(/proxy not running/);
    expect(formatAccountTable([], false)).toMatch(/csr accounts add/);
  });

  it('shows live quota as percentages', () => {
    const [row] = toAccountInfos([SECRET_ROW]);
    const text = formatAccountTable(
      [{ ...row!, live: { status: 'active', sessions: 1, quota: { unified5h: 0.42, unified7d: 0.9 } } }],
      true,
    );
    expect(text).toMatch(/active\s+42%\s+90%\s+1/);
    expect(text).not.toMatch(/proxy not running/);
  });

  it('tells the user to relogin an account whose token failed (TEST #7, CSR side)', () => {
    const [row] = toAccountInfos([{ name: 'old', type: 'oauth' }]);
    const text = formatAccountTable(
      [{ ...row!, live: { status: 'error', errorReason: 'refresh token revoked' } }],
      true,
    );
    expect(text).toMatch(/old\s+—\s+0\s+error/);
    expect(text).toMatch(/old: refresh token revoked/);
    expect(text).toMatch(/csr accounts relogin old/);
  });

  it('describes added and removed accounts', () => {
    const before = toAccountInfos([{ name: 'a' }, { name: 'b' }]);
    const after = toAccountInfos([{ name: 'a' }, { name: 'c' }]);
    expect(describeChange({ output: '', before, after, permissionFixes: [] })).toEqual([
      'added: c',
      'removed: b',
      'pool: 2 account(s)',
    ]);
  });

  it('parses priority arguments', () => {
    expect(parsePriority('3', {})).toBe(3);
    expect(parsePriority(undefined, { first: true })).toBe('first');
    expect(() => parsePriority(undefined, {})).toThrow(/exactly one/);
    expect(() => parsePriority('1', { last: true })).toThrow(/exactly one/);
    expect(() => parsePriority('x', {})).toThrow(/integer/);
  });
});
