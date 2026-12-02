import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOOK_EVENTS, type HookName } from '../hooks/handler.js';

/** POSIX shell single-quoting: Claude Code runs hook commands through a shell. */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The tools the ledger watches, as a Claude Code hook matcher. */
export const TOOL_MATCHER = 'Bash|Write|Edit|MultiEdit|NotebookEdit|mcp__.*';

export interface SessionSettingsInput {
  /** argv that runs csr: [node, cli.js] when built, or the csr binary. */
  csrCommand: string[];
  repeatWindowMinutes: number;
  /** Seconds Claude Code waits for one hook before giving up on it. */
  hookTimeoutSec?: number;
  /** routing.perPromptHints: register UserPromptSubmit with what the hint compares against. */
  promptHints?: { model: string; threshold: number; tiers: [string, string, string] } | undefined;
  /** Context optimizer: PreCompact/PostCompact, anchors re-injected after a compaction, large-Read advisory. */
  optimizer?: OptimizerSettings | undefined;
  /** context.statusLine: replace the status line with csr's (context %, /compact suggestion). */
  statusLine?: { suggestPct: number } | undefined;
}

export interface OptimizerSettings {
  /** `default` or an absolute path. */
  template: string;
  anchorsMaxChars: number;
  /** 0 = no Read hooks. */
  readAdvisoryKB: number;
}

/**
 * Settings CSR passes with `claude --settings <file>` (TD-06). Claude Code adds
 * these hooks to the user's and project's own (verified on 2.1.334: both run),
 * so nothing in ~/.claude is touched.
 */
export function buildSessionSettings(input: SessionSettingsInput): Record<string, unknown> {
  const base = input.csrCommand.map(shellQuote).join(' ');
  const timeout = input.hookTimeoutSec ?? 10;
  const cmd = (name: HookName, extra = '') => ({
    type: 'command',
    command: `${base} hook ${name}${extra}`,
    timeout,
  });
  const windowArg = ` --window ${input.repeatWindowMinutes}`;
  const o = input.optimizer;
  // Hooks load no config: what the optimizer needs travels as arguments.
  const optArg = o ? ` --anchors-max ${o.anchorsMaxChars} --read-kb ${o.readAdvisoryKB}` : '';
  const hooks: Record<string, unknown[]> = {
    [HOOK_EVENTS['session-start']]: [{ hooks: [cmd('session-start', optArg)] }],
    [HOOK_EVENTS.stop]: [{ hooks: [cmd('stop', optArg)] }],
    [HOOK_EVENTS['session-end']]: [{ hooks: [cmd('session-end')] }],
    [HOOK_EVENTS['post-tool-use']]: [{ matcher: TOOL_MATCHER, hooks: [cmd('post-tool-use')] }],
  };
  if (input.repeatWindowMinutes > 0) {
    hooks[HOOK_EVENTS['pre-tool-use']] = [{ matcher: TOOL_MATCHER, hooks: [cmd('pre-tool-use', windowArg)] }];
  }
  if (o) {
    hooks[HOOK_EVENTS['pre-compact']] = [
      { hooks: [cmd('pre-compact', `${optArg} --template ${shellQuote(o.template)}`)] },
    ];
    hooks[HOOK_EVENTS['post-compact']] = [{ hooks: [cmd('post-compact', optArg)] }];
    if (o.readAdvisoryKB > 0) {
      (hooks[HOOK_EVENTS['pre-tool-use']] ??= []).push({
        matcher: 'Read',
        hooks: [cmd('pre-tool-use', optArg)],
      });
      hooks[HOOK_EVENTS['post-tool-use']]!.push({ matcher: 'Read', hooks: [cmd('post-tool-use', optArg)] });
    }
  }
  if (input.promptHints) {
    const h = input.promptHints;
    const args = ['--model', h.model, '--threshold', String(h.threshold), '--tiers', h.tiers.join(',')];
    const extra = ` ${args.map(shellQuote).join(' ')}`;
    hooks[HOOK_EVENTS['user-prompt-submit']] = [{ hooks: [cmd('user-prompt-submit', extra)] }];
  }
  const settings: Record<string, unknown> = { hooks };
  if (input.statusLine) {
    settings.statusLine = {
      type: 'command',
      command: `${base} statusline --suggest-pct ${input.statusLine.suggestPct}`,
      padding: 0,
    };
  }
  return settings;
}

/** ~/.csr/sessions/<csrId>/settings.json (0600). */
export function writeSessionSettings(sessionsDir: string, csrId: string, settings: object): string {
  const dir = join(sessionsDir, csrId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'settings.json');
  writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  return path;
}
