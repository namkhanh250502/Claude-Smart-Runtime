import { describe, expect, it } from 'vitest';
import { applyFlagAliases, buildClaudeArgs, splitArgv } from '../../src/cli/program.js';
import { parseExportLines } from '../../src/adapters/teamclaude.js';
import { buildChildEnv } from '../../src/launcher/launcher.js';

describe('cli argument handling', () => {
  it('splits csr args from claude args at --', () => {
    expect(splitArgv(['-m', 'opus', '--', '--resume', 'abc'])).toEqual({
      csr: ['-m', 'opus'],
      claude: ['--resume', 'abc'],
    });
    expect(splitArgv(['status'])).toEqual({ csr: ['status'], claude: [] });
  });

  it('maps proposal-style flags onto subcommands', () => {
    expect(applyFlagAliases(['--status'])).toEqual(['status']);
    expect(applyFlagAliases(['--config'])).toEqual(['config', 'print']);
    expect(applyFlagAliases(['-m', 'opus'])).toEqual(['-m', 'opus']);
  });

  it('builds claude args: model, fallbacks, passthrough, prompt last', () => {
    expect(
      buildClaudeArgs({
        model: 'opus',
        fallbacks: ['opus', 'sonnet'],
        prompt: 'hi',
        passthrough: ['--verbose'],
      }),
    ).toEqual(['--model', 'opus', '--fallback-model', 'sonnet', '--verbose', 'hi']);
    expect(buildClaudeArgs({ model: null, passthrough: [] })).toEqual([]);
  });

  it('does not override a --model given after --', () => {
    expect(buildClaudeArgs({ model: 'opus', passthrough: ['--model', 'haiku'] })).toEqual([
      '--model',
      'haiku',
    ]);
  });
});

describe('teamclaude env parsing', () => {
  it('reads export lines and ignores comments', () => {
    const text =
      'export ANTHROPIC_BASE_URL=http://localhost:3999\n# note\nexport NODE_EXTRA_CA_CERTS=\'/a b/ca.pem\'\nexport NO_PROXY="localhost,127.0.0.1"\n';
    expect(parseExportLines(text)).toEqual({
      ANTHROPIC_BASE_URL: 'http://localhost:3999',
      NODE_EXTRA_CA_CERTS: '/a b/ca.pem',
      NO_PROXY: 'localhost,127.0.0.1',
    });
  });
});

describe('child environment', () => {
  it('drops stale MITM variables in base-url mode and warns on credential overrides', () => {
    const { env, warnings } = buildChildEnv({
      claudeBin: 'claude',
      args: [],
      cwd: '/',
      env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' },
      baseEnv: {
        PATH: '/bin',
        HTTPS_PROXY: 'http://x:1',
        NODE_EXTRA_CA_CERTS: '/ca',
        ANTHROPIC_API_KEY: 'k',
      },
    });
    expect(env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:1');
    expect(env.HTTPS_PROXY).toBeUndefined();
    expect(env.NODE_EXTRA_CA_CERTS).toBeUndefined();
    expect(env.CSR_ACTIVE).toBe('1');
    expect(env.ANTHROPIC_API_KEY).toBe('k');
    expect(warnings).toHaveLength(1);
  });
});
