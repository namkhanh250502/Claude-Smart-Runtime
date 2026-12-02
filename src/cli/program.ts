import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Command } from 'commander';
import YAML from 'yaml';
import { describeChange, formatAccountTable } from '../accounts/format.js';
import type { AccountChange } from '../accounts/manager.js';
import { createAppContext, type AppContext } from '../context.js';
import { explainKey } from '../config/manager.js';
import { formatChecks, runDoctor } from '../doctor/doctor.js';
import { CsrError, ProxyUnavailableError } from '../errors.js';
import { buildChildEnv, launchClaude } from '../launcher/launcher.js';
import { redactString } from '../logging/redact.js';
import { formatSettingValue } from '../accounts/settings.js';
import { formatQuotaTable, quotaRows, quotaSchema } from '../quota/quota.js';
import {
  currentAccountName,
  SwitchEventLog,
  watchSwitches,
  type SwitchEvent,
} from '../quota/switch-events.js';
import { csrVersion } from '../version.js';

/** Flag spellings from the original proposal, mapped onto subcommands (TD-11). */
const FLAG_ALIASES: Record<string, string[]> = {
  '--status': ['status'],
  '--accounts': ['accounts'],
  '--quota': ['quota'],
  '--usage': ['usage'],
  '--config': ['config', 'print'],
  '--doctor': ['doctor'],
};

export function splitArgv(argv: string[]): { csr: string[]; claude: string[] } {
  const i = argv.indexOf('--');
  if (i === -1) return { csr: argv, claude: [] };
  return { csr: argv.slice(0, i), claude: argv.slice(i + 1) };
}

export function applyFlagAliases(args: string[]): string[] {
  const first = args[0];
  if (first && FLAG_ALIASES[first]) return [...FLAG_ALIASES[first], ...args.slice(1)];
  return args;
}

export function buildClaudeArgs(input: {
  model?: string | null;
  fallbacks?: string[];
  prompt?: string;
  passthrough: string[];
}): string[] {
  const args: string[] = [];
  const passthroughHasModel = input.passthrough.some((a) => a === '--model' || a.startsWith('--model='));
  if (input.model && !passthroughHasModel) args.push('--model', input.model);
  const fallbacks = (input.fallbacks ?? []).filter((m) => m !== input.model);
  if (fallbacks.length && !input.passthrough.some((a) => a.startsWith('--fallback-model'))) {
    args.push('--fallback-model', fallbacks.join(','));
  }
  args.push(...input.passthrough);
  if (input.prompt) args.push(input.prompt);
  return args;
}

function ctx(): AppContext {
  const app = createAppContext();
  printWarnings(app.loaded.warnings);
  return app;
}

function printWarnings(warnings: string[]): void {
  for (const w of warnings) process.stderr.write(`csr: warning: ${w}\n`);
}

function switchLogPath(app: AppContext): string {
  return join(app.paths.eventsDir, 'switch-events.jsonl');
}

function describeRotation(app: AppContext): string {
  const { accounts, runtime } = app.loaded.config;
  const hold =
    runtime.onAllExhausted === 'hold' ? `hold up to ${accounts.holdSeconds}s` : 'notify (429 at once)';
  return [
    `threshold ${Math.round(accounts.switchThreshold * 1000) / 10}%`,
    `distribute ${accounts.distributeSessions}`,
    `all spent: ${hold}`,
    `affinity ${accounts.persistSessionAffinity ? 'kept across restarts' : 'not persisted'}`,
  ].join(' · ');
}

function formatSwitch(e: SwitchEvent): string {
  const when = new Date(e.at).toLocaleString('sv-SE').slice(0, 16);
  const pctOf = (v: number | null | undefined) => (v == null ? '—' : `${Math.round(v * 100)}%`);
  const why = [
    e.fromUnavailable ?? e.fromStatus,
    e.fromUtil5h !== undefined ? `5h ${pctOf(e.fromUtil5h)}` : null,
    e.fromUtil7d !== undefined ? `7d ${pctOf(e.fromUtil7d)}` : null,
  ]
    .filter(Boolean)
    .join(', ');
  return `${when}  ${e.from ?? '—'} → ${e.to ?? '—'}${why ? `  (${e.from}: ${why})` : ''}`;
}

function reportChange(change: AccountChange): void {
  if (change.output) process.stdout.write(`${change.output}\n`);
  for (const line of describeChange(change)) process.stdout.write(`csr: ${line}\n`);
}

export function parsePriority(
  n: string | undefined,
  opts: { first?: boolean; last?: boolean },
): number | 'first' | 'last' {
  const given = [n !== undefined, !!opts.first, !!opts.last].filter(Boolean).length;
  if (given !== 1) {
    throw new CsrError('Give exactly one of: a number, --first, --last.', 'BAD_ARGUMENT', 2);
  }
  if (opts.first) return 'first';
  if (opts.last) return 'last';
  if (!/^-?\d+$/.test(n!)) throw new CsrError(`Priority must be an integer, got "${n}"`, 'BAD_ARGUMENT', 2);
  return Number(n);
}

async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) {
    throw new CsrError('Confirmation needed but stdin is not a terminal; pass --yes.', 'NOT_A_TTY', 2);
  }
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const answer = await rl.question(`${question} [y/N] `);
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

async function runAction(
  promptWords: string[],
  opts: { model?: string; direct?: boolean },
  passthrough: string[],
) {
  const app = ctx();
  const { config } = app.loaded;
  let proxyEnv: Record<string, string> = {};
  let proxyPort: number | null = null;
  if (!opts.direct) {
    try {
      const endpoint = await app.accounts.ensureProxy();
      proxyEnv = endpoint.env;
      proxyPort = endpoint.port;
      printWarnings(app.accounts.warnings);
      if (endpoint.started)
        process.stderr.write(`csr: started TeamClaude ${endpoint.version ?? ''} on ${endpoint.baseUrl}\n`);
    } catch (err) {
      if (err instanceof ProxyUnavailableError && config.runtime.proxyDownPolicy === 'direct') {
        process.stderr.write(
          `csr: warning: ${err.message} — running claude directly (no account rotation)\n`,
        );
      } else {
        throw err;
      }
    }
  }
  const model = opts.model ?? config.models.default;
  const args = buildClaudeArgs({
    model,
    fallbacks: config.models.fallbacks,
    ...(promptWords.length ? { prompt: promptWords.join(' ') } : {}),
    passthrough,
  });
  const spec = { claudeBin: config.runtime.claudeBin, args, cwd: process.cwd(), env: proxyEnv };
  printWarnings(buildChildEnv(spec).warnings);
  const watcher =
    proxyPort !== null && config.runtime.statusPollMs > 0
      ? watchSwitches({
          adapter: app.adapter,
          port: proxyPort,
          log: new SwitchEventLog(switchLogPath(app)),
          intervalMs: config.runtime.statusPollMs,
          logger: app.logger,
        })
      : null;
  const result = await launchClaude(spec, app.logger).finally(() => watcher?.stop());
  process.exitCode = result.exitCode ?? (result.signal ? 128 + 1 : 1);
}

export function buildProgram(passthrough: string[]): Command {
  const program = new Command();
  program
    .name('csr')
    .description(
      'Claude Smart Runtime — Claude Code with a multi-account pool, model routing and usage tracking',
    )
    .version(csrVersion(), '-v, --version')
    .argument('[prompt...]', 'initial prompt passed to Claude Code')
    .option('-m, --model <model>', 'model for this session (overrides config)')
    .option('--direct', 'run claude without the proxy (no account rotation)')
    .addHelpText('after', '\nArguments after `--` go to claude unchanged, e.g. `csr -- --resume <id>`.')
    .action(async (prompt: string[], opts: { model?: string; direct?: boolean }) => {
      await runAction(prompt, opts, passthrough);
    });

  program
    .command('doctor')
    .description('check the environment (read-only)')
    .option('--json', 'machine-readable output')
    .action(async (opts: { json?: boolean }) => {
      const app = ctx();
      const checks = await runDoctor({ config: app.loaded.config, paths: app.paths, adapter: app.adapter });
      process.stdout.write(opts.json ? `${JSON.stringify(checks, null, 2)}\n` : `${formatChecks(checks)}\n`);
      if (checks.some((c) => c.status === 'fail')) process.exitCode = 1;
    });

  const config = program.command('config').description('inspect configuration');
  config
    .command('print')
    .description('print the resolved configuration')
    .option('--json', 'JSON instead of YAML')
    .action((opts: { json?: boolean }) => {
      const { config: c } = ctx().loaded;
      process.stdout.write(opts.json ? `${JSON.stringify(c, null, 2)}\n` : YAML.stringify(c));
    });
  config
    .command('explain <key>')
    .description('show where a key gets its value (e.g. runtime.clientMode)')
    .action((key: string) => {
      const p = explainKey(ctx().loaded, key);
      if (!p) throw new CsrError(`Unknown key: ${key}`, 'UNKNOWN_KEY', 2);
      process.stdout.write(
        `${key} = ${JSON.stringify(p.value)}  (${p.source}${p.file ? `: ${p.file}` : ''})\n`,
      );
    });
  config
    .command('validate')
    .description('validate config files')
    .action(() => {
      const { files } = ctx().loaded;
      process.stdout.write(`ok (${files.length} file(s)${files.length ? `: ${files.join(', ')}` : ''})\n`);
    });
  config
    .command('path')
    .description('print config directories')
    .action(() => {
      const app = ctx();
      process.stdout.write(`global:     ${app.paths.configDir}\nteamclaude: ${app.adapter.configPath}\n`);
    });

  const proxy = program.command('proxy').description('control the TeamClaude proxy');
  proxy
    .command('install')
    .description('install the pinned TeamClaude version under ~/.csr/vendor')
    .action(async () => {
      const app = ctx();
      const v = await app.adapter.install();
      process.stdout.write(`TeamClaude ${v} installed in ${app.paths.vendorDir}\n`);
    });
  proxy
    .command('start')
    .description('start the proxy in the background')
    .action(async () => {
      const app = ctx();
      const ep = await app.accounts.ensureProxy();
      printWarnings(app.accounts.warnings);
      process.stdout.write(
        `${ep.started ? 'started' : 'already running'}: ${ep.baseUrl} (TeamClaude ${ep.version ?? '?'})\n`,
      );
    });
  proxy
    .command('stop')
    .description('stop the proxy csr started')
    .action(async () => {
      const stopped = await ctx().adapter.stop();
      process.stdout.write(stopped ? 'stopped\n' : 'not running (or not started by csr)\n');
    });
  proxy
    .command('sync')
    .description('apply accounts.yaml rotation settings to TeamClaude')
    .option('--dry-run', 'only show what would change')
    .action(async (opts: { dryRun?: boolean }) => {
      const app = ctx();
      const res = await app.accounts.syncSettings({ dryRun: !!opts.dryRun });
      if (!res.configExists) {
        process.stdout.write(
          'No TeamClaude config yet: settings are applied when the proxy first starts (after `csr accounts add`).\n',
        );
        return;
      }
      if (res.changes.length === 0) {
        process.stdout.write('TeamClaude settings already match accounts.yaml\n');
        return;
      }
      for (const c of res.changes) {
        process.stdout.write(
          `${opts.dryRun ? 'would set' : 'set'} ${c.key}: ${formatSettingValue(c.from)} → ${formatSettingValue(c.to)}${c.startupOnly ? ' (applies when the proxy starts)' : ''}\n`,
        );
      }
      if (res.snapshot) process.stdout.write(`previous settings: ${res.snapshot}\n`);
      if (res.restartNeeded)
        process.stdout.write('the proxy is running: `csr proxy restart` to apply them now\n');
    });
  proxy
    .command('restart')
    .description('restart the proxy (cuts requests in flight; Claude Code retries them)')
    .action(async () => {
      const app = ctx();
      const stopped = await app.adapter.stop();
      const ep = await app.accounts.ensureProxy();
      printWarnings(app.accounts.warnings);
      process.stdout.write(
        `${stopped ? 'restarted' : 'started'}: ${ep.baseUrl} (TeamClaude ${ep.version ?? '?'})\n`,
      );
    });
  proxy
    .command('logs')
    .description('show the last proxy log lines')
    .option('-n, --lines <n>', 'number of lines', '40')
    .action((opts: { lines: string }) => {
      process.stdout.write(`${ctx().adapter.tailLog(Number(opts.lines) || 40)}\n`);
    });

  const accounts = program.command('accounts').description('manage the account pool');
  accounts
    .command('list', { isDefault: true })
    .description('list accounts, with live status and quota when the proxy runs')
    .option('--json', 'machine-readable output (no tokens)')
    .action(async (opts: { json?: boolean }) => {
      const app = ctx();
      const rows = await app.accounts.list();
      const running = rows.some((r) => r.live !== undefined);
      process.stdout.write(
        opts.json ? `${JSON.stringify(rows, null, 2)}\n` : `${formatAccountTable(rows, running)}\n`,
      );
    });
  accounts
    .command('add')
    .description('sign a Claude subscription account in through the browser')
    .option('--name <name>', 'account name (default: the account email)')
    .option('--paste', 'copy/paste the sign-in code instead of the local browser callback')
    .action(async (opts: { name?: string; paste?: boolean }) => {
      const app = ctx();
      if (!process.stdin.isTTY) {
        throw new CsrError('`csr accounts add` needs an interactive terminal.', 'NOT_A_TTY', 2);
      }
      reportChange(await app.accounts.add(opts));
      printWarnings(app.accounts.warnings);
    });
  accounts
    .command('relogin <name>')
    .description('sign an existing account in again')
    .option('--paste', 'copy/paste the sign-in code instead of the local browser callback')
    .action(async (name: string, opts: { paste?: boolean }) => {
      if (!process.stdin.isTTY) {
        throw new CsrError('`csr accounts relogin` needs an interactive terminal.', 'NOT_A_TTY', 2);
      }
      reportChange(await ctx().accounts.relogin(name, opts));
    });
  accounts
    .command('disable <name>')
    .description('take an account out of rotation')
    .action(async (name: string) => reportChange(await ctx().accounts.setDisabled(name, true)));
  accounts
    .command('enable <name>')
    .description('put an account back into rotation (also clears a stuck error)')
    .action(async (name: string) => reportChange(await ctx().accounts.setDisabled(name, false)));
  accounts
    .command('priority <name> [n]')
    .description('set rotation priority (lower = used first)')
    .option('--first', 'ahead of every other account')
    .option('--last', 'behind every other account')
    .action(async (name: string, n: string | undefined, opts: { first?: boolean; last?: boolean }) => {
      const value = parsePriority(n, opts);
      reportChange(await ctx().accounts.setPriority(name, value));
    });
  accounts
    .command('remove <name>')
    .description('remove an account and its tokens from the pool')
    .option('-y, --yes', 'do not ask for confirmation')
    .action(async (name: string, opts: { yes?: boolean }) => {
      const app = ctx();
      const account = app.accounts.find(name);
      if (!opts.yes && !(await confirm(`Remove "${account.name}" and its tokens from the pool?`))) {
        process.stdout.write('cancelled\n');
        return;
      }
      reportChange(await app.accounts.remove(account.name));
    });
  accounts
    .command('import')
    .description("copy Claude Code's own login into the pool (disabled by default)")
    .action(async () => reportChange(await ctx().accounts.importClaudeCodeLogin()));

  program
    .command('status')
    .description('proxy, rotation settings, accounts and recent account switches')
    .option('--json', 'machine-readable output (no tokens)')
    .action(async (opts: { json?: boolean }) => {
      const app = ctx();
      const port = app.accounts.resolvePort();
      const health = await app.adapter.health(port);
      const rows = await app.accounts.list();
      const current = health.ok ? currentAccountName(await app.adapter.status(port)) : null;
      const sync = await app.accounts.syncSettings({ dryRun: true });
      const switches = new SwitchEventLog(switchLogPath(app)).recent(5);
      if (opts.json) {
        process.stdout.write(
          `${JSON.stringify(
            {
              proxy: { running: health.ok, port, version: health.version ?? null },
              currentAccount: current,
              pendingSettings: sync.changes,
              accounts: rows,
              recentSwitches: switches,
            },
            null,
            2,
          )}\n`,
        );
        return;
      }
      const out: string[] = [];
      out.push(
        health.ok
          ? `proxy:   running 127.0.0.1:${port} (TeamClaude ${health.version ?? '?'})`
          : `proxy:   not running (127.0.0.1:${port})`,
      );
      if (health.ok) out.push(`current: ${current ?? '—'}`);
      out.push(`rotation: ${describeRotation(app)}`);
      if (sync.changes.length) {
        out.push(
          `pending: ${sync.changes.map((c) => `${c.key} ${formatSettingValue(c.from)} → ${formatSettingValue(c.to)}`).join(', ')} (applied on next \`csr\` / \`csr proxy sync\`)`,
        );
      }
      out.push('', formatAccountTable(rows, health.ok));
      if (switches.length) {
        out.push('', 'recent switches:');
        for (const e of switches) out.push(`  ${formatSwitch(e)}`);
      }
      process.stdout.write(`${out.join('\n')}\n`);
    });

  program
    .command('quota')
    .description('5h / 7d quota per account and for the pool (needs the proxy running)')
    .option('--json', 'machine-readable output')
    .action(async (opts: { json?: boolean }) => {
      const app = ctx();
      const port = app.accounts.resolvePort();
      if (!(await app.adapter.health(port)).ok) {
        throw new ProxyUnavailableError(
          `proxy not running on 127.0.0.1:${port}`,
          'Quota comes from the running proxy: `csr proxy start`.',
        );
      }
      const data = quotaRows(quotaSchema.parse(await app.adapter.quota(port)));
      process.stdout.write(opts.json ? `${JSON.stringify(data, null, 2)}\n` : `${formatQuotaTable(data)}\n`);
    });

  return program;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const { csr, claude } = splitArgv(argv);
  const program = buildProgram(claude);
  try {
    await program.parseAsync(applyFlagAliases(csr), { from: 'user' });
  } catch (err) {
    if (err instanceof CsrError) {
      process.stderr.write(`csr: ${err.message}\n${err.hint ? `${err.hint}\n` : ''}`);
      process.exitCode = err.exitCode;
      return;
    }
    process.stderr.write(`csr: ${redactString((err as Error).stack ?? String(err))}\n`);
    process.exitCode = 1;
  }
}
