import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AccountManager } from '../../src/accounts/manager.js';
import { startMockUpstream, type MockUpstream } from '../helpers/mock-upstream.js';
import { createSandbox, fakeAccount, hasVendoredTeamClaude, type Sandbox } from '../helpers/sandbox.js';

describe.skipIf(!hasVendoredTeamClaude)('csr accounts over the real TeamClaude CLI (fake tokens)', () => {
  let upstream: MockUpstream;
  let sb: Sandbox;
  let m: AccountManager;

  beforeEach(async () => {
    upstream = await startMockUpstream();
    sb = await createSandbox({ upstream: upstream.url, accounts: [fakeAccount('a'), fakeAccount('b')] });
    m = new AccountManager({
      adapter: sb.adapter,
      configuredPort: sb.port,
      clientMode: 'base-url',
      backupsDir: sb.paths.backupsDir,
    });
  });
  afterEach(async () => {
    await sb.cleanup();
    await upstream.close();
  });

  const rawRow = (name: string) =>
    (JSON.parse(readFileSync(sb.tcConfig, 'utf8')) as { accounts: Record<string, unknown>[] }).accounts.find(
      (a) => a.name === name,
    );

  it('disables and re-enables an account, and the running proxy sees it', async () => {
    await m.ensureProxy();
    const change = await m.setDisabled('acct-a', true);
    expect(rawRow('acct-a')?.disabled).toBe(true);
    expect(change.after.find((a) => a.name === 'acct-a')?.disabled).toBe(true);

    const listed = await m.list();
    expect(listed.find((a) => a.name === 'acct-a')?.disabled).toBe(true);
    expect(listed.find((a) => a.name === 'acct-b')?.live).toBeDefined();
    const live = await sb.adapter.status(sb.port);
    expect(live.accounts.find((a) => a.name === 'acct-a')?.disabled).toBe(true);

    await m.setDisabled('ACCT-A', false);
    expect(rawRow('acct-a')?.disabled).toBeFalsy();
  });

  it('sets priority by number and by --last', async () => {
    await m.setPriority('acct-b', 5);
    expect(rawRow('acct-b')?.priority).toBe(5);
    await m.setPriority('acct-a', 'last');
    expect(Number(rawRow('acct-a')?.priority)).toBeGreaterThan(5);
  });

  it('removes an account, snapshots metadata first, and keeps files private', async () => {
    const change = await m.remove('acct-b');
    expect(change.after.map((a) => a.name)).toEqual(['acct-a']);
    expect(rawRow('acct-b')).toBeUndefined();

    const snaps = readdirSync(sb.paths.backupsDir);
    expect(snaps).toHaveLength(1);
    const snap = readFileSync(join(sb.paths.backupsDir, snaps[0]!), 'utf8');
    expect(snap).toContain('acct-b');
    expect(snap).not.toMatch(/sk-ant|test-token|test-refresh/);
    expect(statSync(sb.tcConfig).mode & 0o777).toBe(0o600);
    expect(change.output).not.toMatch(/sk-ant/);
  });

  it('rejects an unknown account before calling TeamClaude', async () => {
    await expect(m.setDisabled('nobody', true)).rejects.toThrow(/No account named/);
    expect(existsSync(sb.paths.backupsDir)).toBe(false);
  });
});
