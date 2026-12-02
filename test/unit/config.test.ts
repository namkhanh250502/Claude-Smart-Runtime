import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { explainKey, findProjectConfigDir, loadConfig } from '../../src/config/manager.js';
import { ConfigError } from '../../src/errors.js';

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
});
