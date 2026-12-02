import { describe, expect, it } from 'vitest';
import { complete, formatCandidates, zshScript, type Providers } from '../../src/cli/completion.js';
import { buildProgram } from '../../src/cli/program.js';

const providers: Providers = {
  account: () => [{ value: 'work@example.com' }, { value: 'home@example.com' }],
  session: () => [{ value: '2721f45c', description: 'running' }],
  model: () => ['haiku', 'sonnet', 'opus', 'quick'].map((value) => ({ value })),
  configKey: () => [{ value: 'routing.enabled' }],
};
const values = (words: string[]) => complete(buildProgram([]), words, providers).map((c) => c.value);

describe('zsh completion', () => {
  it('completes commands and subcommands from the Commander tree, without hidden ones', () => {
    const top = values(['']);
    expect(top).toEqual(expect.arrayContaining(['accounts', 'switch', 'resume', 'usage', 'completion']));
    expect(top).not.toContain('hook');
    expect(top).not.toContain('statusline');
    expect(values(['accounts', ''])).toEqual(expect.arrayContaining(['add', 'disable', 'switch', 'remove']));
    expect(values(['proxy', ''])).toEqual(expect.arrayContaining(['start', 'restart', 'sync']));
  });

  it('completes account names, sessions, models and config keys where they go', () => {
    expect(values(['switch', ''])).toEqual(['work@example.com', 'home@example.com']);
    expect(values(['accounts', 'disable', ''])).toEqual(['work@example.com', 'home@example.com']);
    expect(values(['accounts', 'priority', 'x', ''])).toEqual([]); // the number is free text
    expect(values(['switch', 'home@example.com', '--session', ''])).toEqual(['2721f45c']);
    expect(values(['resume', ''])).toEqual(['2721f45c']);
    expect(values(['-m', ''])).toEqual(['haiku', 'sonnet', 'opus', 'quick']);
    expect(values(['resume', '--model', ''])).toEqual(['haiku', 'sonnet', 'opus', 'quick']);
    expect(values(['config', 'explain', ''])).toEqual(['routing.enabled']);
  });

  it('completes flags of the command being typed, and nothing after --', () => {
    expect(values(['switch', '--'])).toEqual(['--session', '--clear', '--help']);
    expect(values(['--'])).toEqual(expect.arrayContaining(['--model', '--direct', '--help']));
    expect(values(['--', ''])).toEqual([]);
    expect(values(['-m', 'opus', '--', '--re'])).toEqual([]);
    // An optional option value does not swallow the next flag.
    expect(values(['switch', '--session', '--'])).toEqual(['--session', '--clear', '--help']);
  });

  it('survives a failing provider', () => {
    const broken: Providers = {
      account: () => {
        throw new Error('config broken');
      },
    };
    expect(complete(buildProgram([]), ['switch', ''], broken)).toEqual([]);
  });

  it('formats for _describe and prints a zsh script', () => {
    expect(formatCandidates([{ value: 'a:b', description: 'x\ny' }, { value: 'a:b' }, { value: 'c' }])).toBe(
      'a\\:b:x y\nc\n',
    );
    expect(formatCandidates([])).toBe('');
    const script = zshScript();
    expect(script).toMatch(/^#compdef csr/);
    expect(script).toContain('csr __complete -- "${(@)words[2,CURRENT]}"');
    expect(script).toContain('compdef _csr csr');
  });
});
