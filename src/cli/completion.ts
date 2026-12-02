import type { Command, Option } from 'commander';

/**
 * Tab completion for zsh. `csr completion zsh` prints a small script that, on
 * Tab, runs `csr __complete <words…>`; that walks the same Commander tree the
 * CLI parses with, so new commands and flags complete without extra work.
 * Dynamic values (account names, sessions, models, config keys) come from
 * providers that only read non-secret metadata, and never fail the shell:
 * any error yields no candidates.
 */
export interface Candidate {
  value: string;
  description?: string;
}

/** What a positional argument or an option value holds. */
export type ValueKind = 'account' | 'session' | 'model' | 'configKey';

export type Providers = Partial<Record<ValueKind, () => Candidate[]>>;

/** Positional arguments by `<command path>:<argument name>`. */
const ARGUMENT_KINDS: Record<string, ValueKind> = {
  'switch:name': 'account',
  'accounts switch:name': 'account',
  'accounts relogin:name': 'account',
  'accounts disable:name': 'account',
  'accounts enable:name': 'account',
  'accounts priority:name': 'account',
  'accounts remove:name': 'account',
  'resume:session': 'session',
  'config explain:key': 'configKey',
};

/** Option values by long flag. */
const OPTION_KINDS: Record<string, ValueKind> = {
  '--session': 'session',
  '--model': 'model',
};

const visibleOptions = (cmd: Command) =>
  cmd.options.filter((o) => !(o as Option & { hidden?: boolean }).hidden);
const visibleCommands = (cmd: Command) =>
  cmd.commands.filter((c) => !(c as Command & { _hidden?: boolean })._hidden);
const commandPath = (cmd: Command): string => {
  const names: string[] = [];
  for (let c: Command | null = cmd; c?.parent; c = c.parent) names.unshift(c.name());
  return names.join(' ');
};
const findOption = (cmd: Command, flag: string): Option | undefined =>
  cmd.options.find((o) => o.long === flag || o.short === flag);
const takesValue = (o: Option) => o.required || o.optional;

/**
 * Candidates for the last word of `words` (the words after `csr`; the last
 * one is the word being completed, possibly empty).
 */
export function complete(program: Command, words: string[], providers: Providers = {}): Candidate[] {
  const cur = words.at(-1) ?? '';
  let cmd = program;
  let positional = 0;
  let pendingOption: Option | undefined;

  for (const w of words.slice(0, -1)) {
    if (pendingOption) {
      pendingOption = undefined;
      // An optional value (`--session [ref]`) is not taken by a following flag.
      if (!w.startsWith('-')) continue;
    }
    if (w === '--') return []; // the rest goes to claude unchanged
    if (w.startsWith('-')) {
      if (w.includes('=')) continue;
      const opt = findOption(cmd, w);
      if (opt && takesValue(opt)) pendingOption = opt;
      continue;
    }
    const sub =
      positional === 0 ? cmd.commands.find((c) => c.name() === w || c.aliases().includes(w)) : undefined;
    if (sub) {
      cmd = sub;
      positional = 0;
    } else {
      positional++;
    }
  }

  const provide = (kind: ValueKind | undefined): Candidate[] => {
    const fn = kind ? providers[kind] : undefined;
    if (!fn) return [];
    try {
      return fn();
    } catch {
      return [];
    }
  };

  if (pendingOption && !(pendingOption.optional && cur.startsWith('-'))) {
    const values = provide(OPTION_KINDS[pendingOption.long ?? '']);
    if (pendingOption.required || values.length) return values;
  }

  if (cur.startsWith('-')) {
    const out: Candidate[] = [];
    for (const o of visibleOptions(cmd)) {
      const flag = o.long ?? o.short;
      if (flag) out.push({ value: flag, description: o.description });
    }
    out.push({ value: '--help', description: 'display help for command' });
    return out;
  }

  const out: Candidate[] = [];
  if (positional === 0) {
    for (const c of visibleCommands(cmd)) out.push({ value: c.name(), description: c.description() });
  }
  const arg = cmd.registeredArguments[positional] ?? cmd.registeredArguments.at(-1);
  if (arg && (positional < cmd.registeredArguments.length || arg.variadic)) {
    out.push(...provide(ARGUMENT_KINDS[`${commandPath(cmd)}:${arg.name()}`]));
  }
  return out;
}

/** One line per candidate, `value:description`, colons in the value escaped for `_describe`. */
export function formatCandidates(cands: Candidate[]): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const c of cands) {
    if (!c.value || seen.has(c.value)) continue;
    seen.add(c.value);
    const value = c.value.replace(/\\/g, '\\\\').replace(/:/g, '\\:');
    const desc = (c.description ?? '').replace(/[\r\n]+/g, ' ').trim();
    lines.push(desc ? `${value}:${desc}` : value);
  }
  return lines.length ? `${lines.join('\n')}\n` : '';
}

/** The script `csr completion zsh` prints; `eval "$(csr completion zsh)"` in ~/.zshrc loads it. */
export function zshScript(bin = 'csr'): string {
  return `#compdef ${bin}
# Tab completion for ${bin} (Claude Smart Runtime). Load it from ~/.zshrc:
#   eval "$(${bin} completion zsh)"
_csr() {
  local -a cands
  cands=("\${(@f)$(${bin} __complete -- "\${(@)words[2,CURRENT]}" 2>/dev/null)}")
  cands=("\${(@)cands:#}")
  (( \${#cands} )) && _describe -t values '${bin}' cands
}
if (( ! $+functions[compdef] )); then
  autoload -Uz compinit && compinit
fi
compdef _csr ${bin}
`;
}
