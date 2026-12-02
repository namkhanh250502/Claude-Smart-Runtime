import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyFlagAliases } from '../../src/cli/program.js';
import { resolveCsrPaths } from '../../src/paths.js';
import { executeUninstall, planUninstall } from '../../src/uninstall/uninstall.js';

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'csr-uninst-')));

/** A HOME with Claude Code's files and a populated ~/.csr. */
function world() {
  const home = tmp();
  const csr = join(home, '.csr');
  for (const d of ['config', 'vendor', 'sessions/abc', 'logs', 'run', 'backups', 'teamclaude']) {
    mkdirSync(join(csr, d), { recursive: true });
  }
  writeFileSync(join(csr, 'csr.db'), 'db');
  writeFileSync(join(csr, 'teamclaude', 'teamclaude.json'), '{"accounts":[]}');
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(join(home, '.claude', 'settings.json'), '{"model":"opus"}');
  writeFileSync(join(home, '.claude.json'), '{}');
  const env = { HOME: home, CSR_HOME: csr };
  return { home, csr, env, paths: resolveCsrPaths(env), tc: join(csr, 'teamclaude', 'teamclaude.json') };
}

describe('csr uninstall', () => {
  it('by default removes runtime files only and keeps config, accounts, csr.db and backups', () => {
    const w = world();
    const plan = planUninstall(w.paths, { purge: false, teamclaudeConfigPath: w.tc, env: w.env });
    expect(plan.remove.map((p) => p.slice(w.csr.length + 1)).sort()).toEqual([
      'logs',
      'run',
      'sessions',
      'vendor',
    ]);
    expect(plan.keep.map((p) => p.slice(w.csr.length + 1)).sort()).toEqual([
      'backups',
      'config',
      'csr.db',
      'teamclaude',
    ]);
    const res = executeUninstall(plan);
    expect(res.homeRemoved).toBe(false);
    expect(res.leftovers).toEqual([]);
    expect(existsSync(join(w.csr, 'vendor'))).toBe(false);
    expect(readFileSync(w.tc, 'utf8')).toBe('{"accounts":[]}');
  });

  it('--purge removes CSR_HOME entirely and leaves Claude Code’s files byte-identical', () => {
    const w = world();
    const before = [
      readFileSync(join(w.home, '.claude', 'settings.json')),
      readFileSync(join(w.home, '.claude.json')),
    ];
    const res = executeUninstall(
      planUninstall(w.paths, { purge: true, teamclaudeConfigPath: w.tc, env: w.env }),
    );
    expect(res.homeRemoved).toBe(true);
    expect(existsSync(w.csr)).toBe(false);
    expect(readFileSync(join(w.home, '.claude', 'settings.json'))).toEqual(before[0]);
    expect(readFileSync(join(w.home, '.claude.json'))).toEqual(before[1]);
  });

  it('keeps files it does not know, and removes a symlink without following it', () => {
    const w = world();
    const target = tmp();
    writeFileSync(join(target, 'keep.txt'), 'x');
    mkdirSync(join(w.csr, 'extra-dir'));
    symlinkSync(target, join(w.csr, 'vendor-real'));
    // vendor itself is a link (as in the e2e sandbox)
    const vendor = join(w.csr, 'vendor');
    executeUninstall({ home: w.csr, remove: [vendor], keep: [], outside: [] });
    symlinkSync(target, vendor);
    writeFileSync(join(w.csr, 'notes.txt'), 'mine');
    const res = executeUninstall(
      planUninstall(w.paths, { purge: true, teamclaudeConfigPath: w.tc, env: w.env }),
    );
    expect(existsSync(join(target, 'keep.txt'))).toBe(true);
    expect(res.homeRemoved).toBe(false);
    expect(res.leftovers.map((p) => p.slice(w.csr.length + 1)).sort()).toEqual([
      'extra-dir',
      'notes.txt',
      'vendor-real',
    ]);
  });

  it('refuses a CSR_HOME that is the home folder, its parent, root, or inside ~/.claude', () => {
    const w = world();
    for (const csrHome of [w.home, join(w.home, '..'), '/', join(w.home, '.claude', 'csr')]) {
      const env = { HOME: w.home, CSR_HOME: csrHome };
      const plan = planUninstall(resolveCsrPaths(env), { purge: true, teamclaudeConfigPath: w.tc, env });
      expect(plan.refuse).toMatch(/refusing/);
      expect(plan.remove).toEqual([]);
      expect(() => executeUninstall(plan)).toThrow(/refusing/);
    }
    expect(existsSync(join(w.home, '.claude', 'settings.json'))).toBe(true);
  });

  it('leaves a TeamClaude config outside CSR_HOME alone, and is a no-op when nothing is installed', () => {
    const w = world();
    const outside = join(tmp(), 'tc', 'teamclaude.json');
    const plan = planUninstall(w.paths, { purge: true, teamclaudeConfigPath: outside, env: w.env });
    expect(plan.outside).toEqual([join(outside, '..')]);
    const none = { HOME: w.home, CSR_HOME: join(w.home, '.nothing') };
    expect(
      planUninstall(resolveCsrPaths(none), { purge: true, teamclaudeConfigPath: w.tc, env: none }),
    ).toMatchObject({ remove: [], keep: [] });
  });

  it('maps the original flag spellings onto subcommands', () => {
    expect(applyFlagAliases(['--uninstall', '--purge'])).toEqual(['uninstall', '--purge']);
    expect(applyFlagAliases(['--resume', 'abc'])).toEqual(['resume', 'abc']);
    expect(applyFlagAliases(['--status'])).toEqual(['status']);
  });
});
