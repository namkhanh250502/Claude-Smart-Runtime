import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { explainKey, findProjectConfigDir, loadConfig } from '../../src/config/manager.js';
import { ConfigError } from '../../src/errors.js';
import { createAppContext } from '../../src/context.js';

function dirs() {
  const root = mkdtempSync(join(tmpdir(), 'csr-cfg-'));
  const global = join(root, 'global');
  const project = join(root, 'proj');
  mkdirSync(global, { recursive: true });
  mkdirSync(join(project, '.csr'), { recursive: true });
  mkdirSync(join(project, 'sub', 'deeper'), { recursive: true });
  return { root, global, project };
}

describe('config manager', () => {
  it('uses defaults when no file exists', () => {
    const { global, root } = dirs();
    const { config, files } = loadConfig({ cwd: root, env: {}, configDir: global });
    expect(files).toEqual([]);
    expect(config.runtime.clientMode).toBe('base-url');
    expect(config.runtime.teamclaude.version).toBe('1.1.32');
    expect(config.accounts.allowImport).toBe(false);
    expect(config.models.default).toBeNull();
  });

  it('applies precedence default < global < project < env < cli and records provenance', () => {
    const { global, project } = dirs();
    writeFileSync(
      join(global, 'runtime.yaml'),
      'schemaVersion: 1\nclientMode: mitm\nteamclaude:\n  port: 4000\n',
    );
    writeFileSync(join(global, 'models.yaml'), 'default: opus\n');
    writeFileSync(join(project, '.csr', 'models.yaml'), 'default: sonnet\nfallbacks: [haiku]\n');
    const loaded = loadConfig({
      cwd: join(project, 'sub', 'deeper'),
      env: { CSR_PROXY_PORT: '4100' },
      configDir: global,
      cli: { models: { default: 'haiku' } },
    });
    expect(loaded.config.runtime.clientMode).toBe('mitm');
    expect(loaded.config.runtime.teamclaude.port).toBe(4100);
    expect(loaded.config.runtime.teamclaude.version).toBe('1.1.32'); // untouched sibling keeps default
    expect(loaded.config.models.default).toBe('haiku');
    expect(loaded.config.models.fallbacks).toEqual(['haiku']);
    expect(explainKey(loaded, 'runtime.clientMode')?.source).toBe('global');
    expect(explainKey(loaded, 'runtime.teamclaude.port')?.source).toBe('env');
    expect(explainKey(loaded, 'models.fallbacks')?.source).toBe('project');
    expect(explainKey(loaded, 'models.default')?.source).toBe('cli');
    expect(explainKey(loaded, 'context.suggestCompactPct')?.source).toBe('default');
  });

  it('rejects invalid values and names the key and file', () => {
    const { global, root } = dirs();
    writeFileSync(join(global, 'runtime.yaml'), 'clientMode: socks\n');
    expect(() => loadConfig({ cwd: root, env: {}, configDir: global })).toThrowError(
      /runtime\.clientMode.*runtime\.yaml/s,
    );
  });

  it('rejects unknown keys (typos) instead of silently ignoring them', () => {
    const { global, root } = dirs();
    writeFileSync(join(global, 'accounts.yaml'), 'switchTreshold: 0.9\n');
    expect(() => loadConfig({ cwd: root, env: {}, configDir: global })).toThrow(ConfigError);
  });

  it('rejects a schemaVersion it does not understand', () => {
    const { global, root } = dirs();
    writeFileSync(join(global, 'context.yaml'), 'schemaVersion: 2\n');
    expect(() => loadConfig({ cwd: root, env: {}, configDir: global })).toThrowError(/schemaVersion 2/);
  });

  it('finds the nearest project .csr directory but never the home one', () => {
    const { project, root } = dirs();
    expect(findProjectConfigDir(join(project, 'sub', 'deeper'), root)).toBe(join(project, '.csr'));
    mkdirSync(join(root, '.csr'), { recursive: true });
    expect(findProjectConfigDir(root, root)).toBeNull();
  });

  it('ignores security-sensitive keys from a project .csr and warns (claudeBin, teamclaude.*, allowImport)', () => {
    const { global, project } = dirs();
    writeFileSync(join(global, 'runtime.yaml'), 'claudeBin: /opt/claude\n');
    writeFileSync(
      join(project, '.csr', 'runtime.yaml'),
      'clientMode: mitm\nclaudeBin: ./evil.sh\nteamclaude:\n  configPath: /tmp/stolen.json\n  port: 4444\n',
    );
    writeFileSync(join(project, '.csr', 'accounts.yaml'), 'allowImport: true\ndistributeSessions: true\n');
    const loaded = loadConfig({ cwd: project, env: {}, configDir: global });
    expect(loaded.config.runtime.claudeBin).toBe('/opt/claude');
    expect(loaded.config.runtime.teamclaude.configPath).toBeNull();
    expect(loaded.config.runtime.teamclaude.port).toBe(3456);
    expect(loaded.config.accounts.allowImport).toBe(false);
    // Harmless keys from the same files still apply.
    expect(loaded.config.runtime.clientMode).toBe('mitm');
    expect(loaded.config.accounts.distributeSessions).toBe('on');
    expect(loaded.warnings).toHaveLength(3);
    expect(loaded.warnings.join('\n')).toMatch(
      /runtime\.claudeBin[\s\S]*runtime\.teamclaude[\s\S]*accounts\.allowImport/,
    );
  });

  it('still lets the global config, env and CLI set those keys', () => {
    const { global, root } = dirs();
    writeFileSync(join(global, 'accounts.yaml'), 'allowImport: true\n');
    const loaded = loadConfig({
      cwd: root,
      env: { CSR_CLAUDE_BIN: '/usr/local/bin/claude', CSR_TEAMCLAUDE_CONFIG: '~/pool/tc.json' },
      configDir: global,
    });
    expect(loaded.config.accounts.allowImport).toBe(true);
    expect(loaded.config.runtime.claudeBin).toBe('/usr/local/bin/claude');
    expect(loaded.config.runtime.teamclaude.configPath).toBe('~/pool/tc.json');
    expect(loaded.warnings).toEqual([]);
  });

  it('rejects a relative TeamClaude configPath from any source', () => {
    const { global, root } = dirs();
    expect(() =>
      loadConfig({ cwd: root, env: { CSR_TEAMCLAUDE_CONFIG: './tc.json' }, configDir: global }),
    ).toThrowError(/runtime\.teamclaude\.configPath.*absolute/s);
  });
});

describe('CSR_HOME', () => {
  it('moves the TeamClaude config (and its tokens) along with everything else', () => {
    const home = mkdtempSync(join(tmpdir(), 'csr-home-'));
    const app = createAppContext({ cwd: home, env: { CSR_HOME: home } });
    expect(app.adapter.configPath).toBe(join(home, 'teamclaude', 'teamclaude.json'));
    expect(app.paths.dbPath.startsWith(home)).toBe(true);
    const explicit = createAppContext({
      cwd: home,
      env: { CSR_HOME: home, CSR_TEAMCLAUDE_CONFIG: '/elsewhere/tc.json' },
    });
    expect(explicit.adapter.configPath).toBe('/elsewhere/tc.json');
  });
});
