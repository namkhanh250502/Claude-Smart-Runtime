import { constants as osConstants } from 'node:os';
import { createInterface } from 'node:readline/promises';
import { Command } from 'commander';
import YAML from 'yaml';
import { describeChange, formatAccountTable } from '../accounts/format.js';
import type { AccountChange } from '../accounts/manager.js';
import { createAppContext, type AppContext } from '../context.js';
import { explainKey } from '../config/manager.js';
import { formatChecks, runDoctor } from '../doctor/doctor.js';
import { CsrError, csrCommandName, ProxyUnavailableError } from '../errors.js';
import { complete, formatCandidates, zshScript, type Providers } from './completion.js';
import { redactString } from '../logging/redact.js';
import { formatSettingValue } from '../accounts/settings.js';
import { formatQuotaTable, quotaRows, quotaSchema } from '../quota/quota.js';
import { currentAccountName, SwitchEventLog, type SwitchEvent } from '../quota/switch-events.js';
import { handleHook, HOOK_EVENTS, type HookInput, type HookName } from '../hooks/handler.js';
import { createLogger, silentLogger, type Logger } from '../logging/logger.js';
import { contextReport } from '../optimizer/doctor-context.js';
import { CompactLog, ReadLog } from '../optimizer/logs.js';
import { renderStatusLine } from '../optimizer/statusline.js';
import {
  buildReport,
  formatUsageReport,
  parseSince,
  teamclaudeWindow,
  type SessionInfo,
} from '../usage/report.js';
import { snapshotFromStatusInput, StatusSnapshots, UsageStore } from '../usage/tracker.js';
import { findTranscript } from '../session/transcript.js';
import type { TeamClaudeUsage } from '../adapters/teamclaude.js';
import { resolveCsrPaths } from '../paths.js';
import { ToolLedger } from '../session/ledger.js';
import { SessionRegistry, type CsrSession } from '../session/registry.js';
import { resolveResumeTarget, runClaudeSession, type RunOptions } from '../session/runner.js';
import { createRouter, routeLaunch } from '../router/launch.js';
import { parseTiers, type HintOptions } from '../router/hints.js';
import type { RouteDecision } from '../router/router.js';
import { openDb } from '../store/db.js';
import { executeUninstall, planUninstall } from '../uninstall/uninstall.js';
import { TeamClaudeAdapter } from '../adapters/teamclaude.js';
import { configSchema } from '../config/schema.js';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { pidAlive } from '../session/registry.js';
import { csrVersion } from '../version.js';

/** Flag spellings from the original proposal, mapped onto subcommands (TD-11). */
const FLAG_ALIASES: Record<string, string[]> = {
  '--status': ['status'],
  '--accounts': ['accounts'],
  '--quota': ['quota'],
  '--usage': ['usage'],
  '--config': ['config', 'print'],
  '--doctor': ['doctor'],
  '--resume': ['resume'],
  '--sessions': ['sessions'],
  '--route': ['route'],
  '--uninstall': ['uninstall'],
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
  prompt?: string | undefined;
  passthrough: string[];
  /** Subagents for `--agents` (routing L2). */
  agents?: Record<string, object> | null;
}): string[] {
  const args: string[] = [];
  const passthroughHasModel = input.passthrough.some((a) => a === '--model' || a.startsWith('--model='));
  if (input.model && !passthroughHasModel) args.push('--model', input.model);
  const fallbacks = (input.fallbacks ?? []).filter((m) => m !== input.model);
  if (fallbacks.length && !input.passthrough.some((a) => a.startsWith('--fallback-model'))) {
    args.push('--fallback-model', fallbacks.join(','));
  }
  if (input.agents && Object.keys(input.agents).length) args.push('--agents', JSON.stringify(input.agents));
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

/**
 * The Claude Code session id `csr accounts switch --session` acts on. A
 * reference names a csr session (id, prefix or name) or is a Claude Code
 * session id itself; no reference means the session this command runs in.
 */
export function resolveSwitchSession(
  ref: string | true,
  registry: () => Pick<SessionRegistry, 'find' | 'get'>,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (ref === true) {
    if (env.CLAUDE_CODE_SESSION_ID) return env.CLAUDE_CODE_SESSION_ID;
    const own = env.CSR_SESSION_ID ? registry().get(env.CSR_SESSION_ID) : null;
    if (own) return own.claudeSessionId;
    throw new CsrError(
      'No session given, and this is not running inside a Claude Code session.',
      'BAD_ARGUMENT',
      2,
      'Pass one: --session <id> (see `csr sessions`).',
    );
  }
  try {
    return registry().find(ref).claudeSessionId;
  } catch (err) {
    // A full Claude Code session id csr never launched (e.g. `claude` pointed at the proxy by hand).
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ref)) return ref;
    throw err;
  }
}

/** `csr switch` and `csr switch`: the same command in two places. */
function addSwitchCommand(cmd: Command): void {
  cmd
    .description('send traffic to one account now (no name: list, current one marked)')
    .option(
      '--session [ref]',
      'only this Claude Code session (csr session id, prefix or name; default: the current one)',
    )
    .option('--clear', 'with --session: drop the pin, the session follows rotation again')
    .action(async (name: string | undefined, opts: { session?: string | true; clear?: boolean }) => {
      if (opts.clear && opts.session === undefined) {
        throw new CsrError('--clear needs --session.', 'BAD_ARGUMENT', 2);
      }
      const app = ctx();
      const sessionId =
        opts.session === undefined
          ? undefined
          : resolveSwitchSession(opts.session, () => new SessionRegistry(app.db()));
      const res = await app.accounts.switchAccount({
        ...(name ? { name } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(opts.clear ? { clear: true } : {}),
      });
      printWarnings(app.accounts.warnings);
      const csr = csrCommandName();
      const out = res.output.replace(
        /Switch with: teamclaude switch <name>/,
        `Switch with: ${csr} switch <name>`,
      );
      if (out) process.stdout.write(`${out}\n`);
      if (res.account && !sessionId) {
        process.stdout.write(
          `csr: this moved every session that is not pinned. ` +
            `To move only one: ${csr} switch ${res.account} --session <id>\n`,
        );
      }
    });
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

/**
 * Asked when the pool is empty and a person is at the terminal, so a first
 * run does not just stop with an error. Not asked under pipes or scripts.
 */
function noAccountsPrompt(app: AppContext): RunOptions['onNoAccounts'] {
  if (!process.stdin.isTTY || !process.stderr.isTTY) return undefined;
  return async () => {
    process.stderr.write(
      'csr: there is no Claude account in the pool yet.\n' +
        '  [a] add one now (sign in through your browser), then start Claude Code\n' +
        '  [d] start Claude Code directly this time (your own login, no account rotation)\n' +
        '  [q] quit\n',
    );
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    let answer: string;
    try {
      answer = (await rl.question('Choose [a/d/Q]: ')).trim().toLowerCase();
    } finally {
      rl.close();
    }
    if (answer === 'a' || answer === 'add') {
      reportChange(await app.accounts.add());
      return 'added';
    }
    if (answer === 'd' || answer === 'direct') return 'direct';
    return 'quit';
  };
}

async function runAction(
  promptWords: string[],
  opts: { model?: string; direct?: boolean },
  passthrough: string[],
) {
  const app = ctx();
  const prompt = promptWords.length ? promptWords.join(' ') : undefined;
  const { decision, agents, promptHints } = await routeLaunch(app, {
    prompt,
    override: opts.model,
    direct: opts.direct,
    passthrough,
  });
  if (decision.source === 'rules' || decision.source === 'llm' || decision.source === 'task-override') {
    process.stderr.write(`csr: routed to ${decision.model}: ${decision.explanation}\n`);
  }
  if (decision.llm?.error) printWarnings([`LLM classifier skipped (${decision.llm.error})`]);
  const result = await runClaudeSession(app, {
    model: decision.model,
    buildArgs: (model) =>
      buildClaudeArgs({ model, fallbacks: decision.fallbacks, prompt, passthrough, agents }),
    ...(opts.direct ? { direct: true } : {}),
    passthrough,
    cwd: process.cwd(),
    warn: (m) => printWarnings([m]),
    promptHints,
    onNoAccounts: noAccountsPrompt(app),
  });
  process.exitCode = exitCodeOf(result);
}

function exitCodeOf(result: { exitCode: number | null; signal: NodeJS.Signals | null }): number {
  return result.exitCode ?? (result.signal ? 128 + (osConstants.signals[result.signal] ?? 1) : 1);
}

function formatAgo(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 172_800) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86_400)}d ago`;
}

export function formatSessionTable(sessions: CsrSession[], now = Date.now()): string {
  if (sessions.length === 0) return 'No sessions yet. Start one with: csr';
  const header = ['ID', 'STATUS', 'LAST SEEN', 'TURNS', 'MODEL', 'ACCOUNT', 'DIRECTORY'];
  const rows = sessions.map((s) => [
    s.csrId.slice(0, 8),
    s.status === 'exited' && s.exitCode ? `exited ${s.exitCode}` : s.status,
    formatAgo(s.lastSeenAt, now),
    String(s.turns),
    s.model ?? '—',
    s.lastAccount ?? '—',
    s.cwd,
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  return [header, ...rows]
    .map((cells) =>
      cells
        .map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i]!)))
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
}

async function readStdin(timeoutMs: number): Promise<string> {
  if (process.stdin.isTTY) return '';
  return new Promise((resolveRead) => {
    let data = '';
    const timer = setTimeout(() => resolveRead(data), timeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c: string) => (data += c));
    process.stdin.on('end', () => {
      clearTimeout(timer);
      resolveRead(data);
    });
    process.stdin.on('error', () => {
      clearTimeout(timer);
      resolveRead(data);
    });
  });
}

/**
 * `csr hook <event>`: called by Claude Code. Fail-open: whatever goes wrong,
 * it exits 0 with no output, so Claude Code carries on. It loads no config
 * (a broken config file must not break a session) — only CSR_HOME.
 */
async function hookAction(
  name: string,
  opts: {
    window?: string;
    model?: string;
    threshold?: string;
    tiers?: string;
    anchorsMax?: string;
    readKb?: string;
    template?: string;
  },
) {
  let logger: Logger = silentLogger();
  try {
    const paths = resolveCsrPaths(process.env);
    try {
      logger = createLogger({ logsDir: paths.logsDir });
    } catch {
      /* no log dir: carry on without logging */
    }
    if (!(name in HOOK_EVENTS)) throw new Error(`unknown hook ${name}`);
    const raw = await readStdin(3000);
    const input = (raw.trim() ? JSON.parse(raw) : {}) as HookInput;
    const db = openDb(paths.dbPath);
    try {
      const res = handleHook(name as HookName, input, {
        registry: new SessionRegistry(db),
        ledger: new ToolLedger(db),
        usage: new UsageStore(db),
        ...(process.env.CSR_SESSION_ID ? { csrSessionId: process.env.CSR_SESSION_ID } : {}),
        repeatWindowMs: Math.max(0, Number(opts.window ?? 30)) * 60_000,
        ...hintOptions(opts),
        ...(opts.anchorsMax !== undefined
          ? {
              optimizer: {
                sessionsDir: paths.sessionsDir,
                compactLog: new CompactLog(db),
                readLog: new ReadLog(db),
                template: opts.template,
                anchorsMaxChars: Math.max(0, Number(opts.anchorsMax) || 4000),
                readAdvisoryKB: Math.max(0, Number(opts.readKb) || 0),
              },
            }
          : {}),
      });
      if (res.stdout) process.stdout.write(`${res.stdout}\n`);
      logger.debug({ hook: name, session: input.session_id, note: res.note }, 'hook');
    } finally {
      db.close();
    }
  } catch (err) {
    logger.warn({ hook: name, err: (err as Error).message }, 'hook failed (ignored)');
  }
  process.exitCode = 0;
}

function hintOptions(opts: { model?: string; threshold?: string; tiers?: string }): {
  promptHints?: HintOptions;
} {
  const tiers = parseTiers(opts.tiers);
  const threshold = Number(opts.threshold);
  if (!opts.model || !tiers || !Number.isFinite(threshold)) return {};
  return { promptHints: { model: opts.model, threshold, tiers } };
}

/**
 * `csr uninstall`. Works with a broken config file too: it then falls back to
 * the default TeamClaude location and port, and says so.
 */
async function uninstallAction(opts: { purge?: boolean; dryRun?: boolean; yes?: boolean }) {
  const paths = resolveCsrPaths(process.env);
  let adapter: TeamClaudeAdapter;
  let port: number;
  try {
    const app = ctx();
    adapter = app.adapter;
    port = app.accounts.resolvePort();
  } catch (err) {
    process.stderr.write(`csr: config not readable (${(err as Error).message}); using defaults\n`);
    const d = configSchema.parse({ runtime: {}, accounts: {}, models: {}, routing: {}, context: {} });
    const tc = d.runtime.teamclaude;
    adapter = new TeamClaudeAdapter({
      paths,
      version: tc.version,
      configPath: join(paths.teamclaudeDir, 'teamclaude.json'),
      port: tc.port,
      startTimeoutMs: tc.startTimeoutMs,
    });
    port = adapter.readConfigSummary().exists ? adapter.readConfigSummary().port : tc.port;
  }
  const plan = planUninstall(paths, { purge: !!opts.purge, teamclaudeConfigPath: adapter.configPath });
  if (plan.refuse) throw new CsrError(plan.refuse, 'UNSAFE_CSR_HOME', 2);

  // A running session still reads its settings file and writes csr.db.
  if (existsSync(paths.dbPath)) {
    const db = openDb(paths.dbPath);
    try {
      const live = new SessionRegistry(db)
        .list({ status: 'running' })
        .filter((s) => s.pid && s.pid !== process.pid && pidAlive(s.pid));
      if (live.length) {
        throw new CsrError(
          `${live.length} csr session(s) still running (${live.map((s) => s.csrId.slice(0, 8)).join(', ')})`,
          'SESSION_RUNNING',
          2,
          'Exit them first, then run `csr uninstall` again.',
        );
      }
    } finally {
      db.close();
    }
  }

  const lines = [
    ...plan.remove.map((p) => `remove  ${p}`),
    ...plan.keep.map((p) => `keep    ${p}`),
    ...plan.outside.map((p) => `outside ${p} (TeamClaude config set outside CSR_HOME: not touched)`),
  ];
  process.stdout.write(`${lines.length ? lines.join('\n') : `nothing to remove in ${plan.home}`}\n`);
  if (opts.purge && plan.remove.some((p) => p.endsWith('teamclaude'))) {
    process.stdout.write(
      'The account pool goes with it: each account must be signed in again (`csr accounts add`) to use csr later.\n' +
        "Claude Code's own login is separate and stays.\n",
    );
  }
  if (opts.dryRun) return;
  if (opts.purge && !opts.yes && !(await confirm('Remove all of the above?'))) {
    process.stdout.write('cancelled\n');
    return;
  }

  if (await adapter.stop()) process.stdout.write('stopped the TeamClaude proxy\n');
  if ((await adapter.health(port, 1000)).ok) {
    process.stderr.write(
      `csr: a TeamClaude proxy is still answering on 127.0.0.1:${port} (not started by csr): left running\n`,
    );
  }
  const res = executeUninstall(plan);
  if (res.homeRemoved) process.stdout.write(`removed ${plan.home}\n`);
  for (const p of res.leftovers) process.stdout.write(`left    ${p} (not created by csr)\n`);
  process.stdout.write(
    [
      'done. `claude` works on its own as before; ~/.claude was not touched.',
      'To remove the csr command itself: `npm rm -g claude-smart-runtime` (or `pnpm remove -g claude-smart-runtime`),',
      'and delete any `alias claude=csr` line you added to your shell profile.',
    ].join('\n') + '\n',
  );
}

export function formatRouteDecision(d: RouteDecision, enabled: boolean): string {
  const c = d.classification;
  const lines = [
    `model:      ${d.model ?? "Claude Code's default"}`,
    `fallbacks:  ${d.fallbacks.length ? d.fallbacks.join(', ') : '—'}`,
    `decided by: ${d.source} — ${d.explanation}`,
  ];
  if (c) {
    lines.push(
      `task:       ${c.taskType} (complexity ${c.complexity}/10, confidence ${c.confidence.toFixed(2)}, ${c.source})`,
    );
    lines.push(`reason:     ${c.reason}`);
  }
  if (d.llm) {
    lines.push(
      `llm:        ${d.llm.error ? `failed: ${d.llm.error}` : d.llm.cached ? 'answer from cache' : d.llm.called ? 'called' : 'not called'}`,
    );
  }
  if (!enabled)
    lines.push('', 'Routing is off: set routing.enabled: true (or CSR_ROUTING_ENABLED=1) to use it.');
  return lines.join('\n');
}

export function buildProgram(passthrough: string[]): Command {
  const program = new Command();
  program
    .name('csr')
    .description(
      'Claude Smart Runtime — Claude Code with a multi-account pool, model routing and usage tracking',
    )
    .version(csrVersion(), '-v, --version')
    // `csr resume --direct` must reach resume's own --direct, not the root's.
    .enablePositionalOptions()
    .argument('[prompt...]', 'initial prompt passed to Claude Code')
    .option('-m, --model <model>', 'model for this session (overrides config)')
    .option('--direct', 'run claude without the proxy (no account rotation)')
    .addHelpText('after', '\nArguments after `--` go to claude unchanged, e.g. `csr -- --resume <id>`.')
    .action(async (prompt: string[], opts: { model?: string; direct?: boolean }) => {
      await runAction(prompt, opts, passthrough);
    });

  const doctor = program
    .command('doctor')
    .description('check the environment (read-only)')
    .option('--json', 'machine-readable output')
    .action(async (opts: { json?: boolean }) => {
      const app = ctx();
      const checks = await runDoctor({ config: app.loaded.config, paths: app.paths, adapter: app.adapter });
      process.stdout.write(opts.json ? `${JSON.stringify(checks, null, 2)}\n` : `${formatChecks(checks)}\n`);
      if (checks.some((c) => c.status === 'fail')) process.exitCode = 1;
    });
  doctor
    .command('context')
    .description(
      'what Claude Code loads into every request here (CLAUDE.md, MCP, skills), and past compactions',
    )
    .option('--json', 'machine-readable output')
    .action((opts: { json?: boolean }) => {
      const app = ctx();
      const checks = contextReport({
        cwd: process.cwd(),
        claudeMdWarnBytes: app.loaded.config.context.claudeMdWarnBytes,
        compactions: new CompactLog(app.db()).list({ limit: 10 }),
      });
      process.stdout.write(opts.json ? `${JSON.stringify(checks, null, 2)}\n` : `${formatChecks(checks)}\n`);
    });

  program
    .command('statusline', { hidden: true })
    .description('status line for Claude Code (reads its JSON on stdin; context.statusLine)')
    .option('--suggest-pct <n>', 'suggest /compact from this context %', '70')
    .action(async (opts: { suggestPct: string }) => {
      // Fail-open, like the hooks: always print a line and exit 0.
      let line = 'csr';
      let input: unknown = {};
      try {
        const raw = await readStdin(2000);
        input = raw.trim() ? JSON.parse(raw) : {};
        line = renderStatusLine(input, Number(opts.suggestPct) || 70);
      } catch {
        /* keep the bare line */
      }
      process.stdout.write(`${line}\n`);
      // Keep the reading for `csr usage` (cost estimate, plan usage), at most every 5 s per session.
      try {
        const snap = snapshotFromStatusInput(input, Date.now());
        if (snap) {
          const db = openDb(resolveCsrPaths(process.env).dbPath);
          try {
            new StatusSnapshots(db).save(snap);
          } finally {
            db.close();
          }
        }
      } catch {
        /* fail-open */
      }
      process.exitCode = 0;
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
  addSwitchCommand(accounts.command('switch [name]'));
  accounts
    .command('import')
    .description("copy Claude Code's own login into the pool (disabled by default)")
    .action(async () => reportChange(await ctx().accounts.importClaudeCodeLogin()));

  addSwitchCommand(program.command('switch [name]'));

  program
    .command('completion <shell>')
    .description('print the Tab completion script (zsh): add `eval "$(csr completion zsh)"` to ~/.zshrc')
    .action((shell: string) => {
      if (shell !== 'zsh') {
        throw new CsrError(`Completion is available for zsh only (got "${shell}").`, 'BAD_ARGUMENT', 2);
      }
      process.stdout.write(zshScript());
    });

  program
    .command('resume [session]')
    .description('reopen a csr session (id, id prefix or name; default: the last one here)')
    .option('--last', 'the most recent session (default when no session is given)')
    .option('-m, --model <model>', 'model for the resumed session (default: the one it used)')
    .option('--direct', 'run claude without the proxy (no account rotation)')
    .action(async (ref: string | undefined, opts: { last?: boolean; model?: string; direct?: boolean }) => {
      const app = ctx();
      const registry = new SessionRegistry(app.db());
      const target = resolveResumeTarget(registry, opts.last ? undefined : ref, process.cwd());
      process.stderr.write(`csr: resuming ${target.csrId.slice(0, 8)} in ${target.cwd}\n`);
      const { decision, agents, promptHints } = await routeLaunch(app, {
        override: opts.model ?? target.model,
        direct: opts.direct,
        passthrough,
      });
      const result = await runClaudeSession(app, {
        resume: target,
        model: decision.model,
        promptHints,
        onNoAccounts: noAccountsPrompt(app),
        buildArgs: (model) => buildClaudeArgs({ model, fallbacks: decision.fallbacks, passthrough, agents }),
        ...(opts.direct ? { direct: true } : {}),
        passthrough,
        cwd: target.cwd,
        warn: (m) => printWarnings([m]),
      });
      process.exitCode = exitCodeOf(result);
    });

  program
    .command('usage')
    .description('token usage per model, day, session and account (from transcripts and TeamClaude)')
    .option('--since <period>', 'e.g. 24h, 7d, 2w, all, or a date', '7d')
    .option('--session <ref>', 'one csr session (id prefix, name or Claude Code session id)')
    .option('--by <views>', 'tables to show: model,day,session', 'model,day,session')
    .option('--json', 'machine-readable output')
    .action(async (opts: { since: string; session?: string; by: string; json?: boolean }) => {
      const app = ctx();
      const now = Date.now();
      let since: number;
      try {
        since = parseSince(opts.since, now);
      } catch (err) {
        throw new CsrError((err as Error).message, 'USAGE', 2);
      }
      const db = app.db();
      const registry = new SessionRegistry(db);
      const store = new UsageStore(db);
      const sessions = registry.list({ limit: 100_000 });
      const target = opts.session ? registry.find(opts.session) : null;
      // Catch up on replies the hooks did not see (hooks off, a crash, a session run without csr's settings).
      for (const s of target ? [target] : sessions.filter((x) => x.lastSeenAt >= since)) {
        const t = findTranscript(s.claudeSessionId, s.cwd);
        if (t) store.ingestSession(t, s.claudeSessionId, s.csrId);
      }
      const events = store.events({
        since,
        ...(target ? { session: { csrId: target.csrId, claudeSessionId: target.claudeSessionId } } : {}),
      });

      let accounts: TeamClaudeUsage | null = null;
      let accountsNote: string | null = null;
      if (target) accountsNote = 'TeamClaude does not split usage by session';
      else {
        const port = app.accounts.resolvePort();
        const health = await app.adapter.health(port, 1500);
        if (!health.ok) accountsNote = 'the proxy is not running (`csr proxy start`)';
        else {
          try {
            accounts = await app.adapter.usage(port, teamclaudeWindow(since, now));
            if (!accounts.available) {
              accountsNote = app.loaded.config.accounts.usageHistory
                ? 'TeamClaude history is not on yet: run `csr proxy restart`'
                : 'turn on accounts.usageHistory (TeamClaude keeps per-account history), then `csr proxy restart`';
            }
          } catch (err) {
            accountsNote = `TeamClaude usage unavailable: ${(err as Error).message}`;
          }
        }
      }
      const info: SessionInfo[] = sessions.map((s) => ({
        csrId: s.csrId,
        claudeSessionId: s.claudeSessionId,
        cwd: s.cwd,
        lastAccount: s.lastAccount ?? null,
      }));
      const count = (sql: string) => (db.prepare(sql).get(since) as { n: number }).n;
      const report = buildReport({
        since,
        until: now,
        events,
        sessions: info,
        snapshots: new StatusSnapshots(db).list({ since }),
        compactions: count('SELECT COUNT(*) AS n FROM compact_events WHERE at >= ?'),
        accountSwitches: count('SELECT COUNT(*) AS n FROM switch_events WHERE at >= ?'),
        accounts,
        accountsNote,
      });
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
        return;
      }
      const by = opts.by
        .split(',')
        .map((v) => v.trim())
        .filter((v): v is 'model' | 'day' | 'session' => ['model', 'day', 'session'].includes(v));
      process.stdout.write(`${formatUsageReport(report, { by })}\n`);
    });

  program
    .command('uninstall')
    .description('stop the proxy and remove what csr installed (~/.claude is never touched)')
    .option(
      '--purge',
      'also remove config, the account pool (its tokens), csr.db and backups: all of CSR_HOME',
    )
    .option('--dry-run', 'only show what would be removed')
    .option('-y, --yes', 'do not ask for confirmation')
    .action(async (opts: { purge?: boolean; dryRun?: boolean; yes?: boolean }) => {
      await uninstallAction(opts);
    });

  program
    .command('sessions')
    .description('list csr sessions (this directory by default)')
    .option('-a, --all', 'every directory')
    .option('-n, --limit <n>', 'how many', '20')
    .option('--json', 'machine-readable output')
    .action((opts: { all?: boolean; limit: string; json?: boolean }) => {
      const app = ctx();
      const registry = new SessionRegistry(app.db());
      registry.reconcile();
      const list = registry.list({
        ...(opts.all ? {} : { cwd: process.cwd() }),
        limit: Math.max(1, Number(opts.limit) || 20),
      });
      process.stdout.write(
        opts.json ? `${JSON.stringify(list, null, 2)}\n` : `${formatSessionTable(list)}\n`,
      );
    });

  program
    .command('hook <event>', { hidden: true })
    .description(
      'Claude Code hook entry point (session-start, stop, session-end, pre-tool-use, post-tool-use, user-prompt-submit, pre-compact, post-compact)',
    )
    .option('--window <minutes>', 'repeat window for pre-tool-use')
    .option('--model <model>', 'session model, for user-prompt-submit')
    .option('--threshold <n>', 'confidence threshold, for user-prompt-submit')
    .option('--tiers <quick,worker,deep>', 'models behind the tiers, for user-prompt-submit')
    .option('--anchors-max <chars>', 'context optimizer on: anchors size limit')
    .option('--read-kb <kb>', 'large-Read advisory threshold (0 = off)')
    .option('--template <path>', 'PreCompact template: default or a file')
    .action(hookAction);

  program
    .command('route <prompt...>')
    .description('show which model csr would start Claude Code with for this prompt, and why')
    .option('-m, --model <model>', 'a manual override, as `csr -m` would take')
    .option('--no-llm', 'rules only, even when routing.llmClassifier is on')
    .option('--direct', 'run the LLM classifier without the proxy')
    .option('--json', 'machine-readable output')
    .action(
      async (words: string[], opts: { model?: string; llm: boolean; direct?: boolean; json?: boolean }) => {
        const app = ctx();
        const { config } = app.loaded;
        // Show what the classifier makes of it even when routing is off.
        const preview = config.routing.enabled
          ? app.loaded.config
          : { ...config, routing: { ...config.routing, enabled: true } };
        const { router } = createRouter(
          { ...app, loaded: { ...app.loaded, config: preview } },
          { direct: opts.direct, llm: opts.llm },
        );
        const decision = await router.route({ prompt: words.join(' '), override: opts.model });
        process.stdout.write(
          opts.json
            ? `${JSON.stringify({ enabled: config.routing.enabled, ...decision }, null, 2)}\n`
            : `${formatRouteDecision(decision, config.routing.enabled)}\n`,
        );
      },
    );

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
      const switches = new SwitchEventLog(app.db()).recent(5);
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

/** Dynamic values for Tab completion: metadata only (never tokens), and quiet: no warnings, no proxy start. */
export function completionProviders(): Providers {
  let app: AppContext | undefined;
  const context = () => (app ??= createAppContext());
  return {
    account: () =>
      context()
        .adapter.readAccounts()
        .map((a) => ({
          value: a.name,
          description: [a.tier, a.disabled ? 'disabled' : '', `priority ${a.priority}`]
            .filter(Boolean)
            .join(' · '),
        })),
    session: () => {
      const c = context();
      if (!existsSync(c.paths.dbPath)) return [];
      return new SessionRegistry(c.db()).list({ limit: 30 }).flatMap((s) => {
        const description = `${s.status} · ${s.cwd}${s.name ? ` · ${s.name}` : ''}`;
        return [
          { value: s.csrId.slice(0, 8), description },
          ...(s.name ? [{ value: s.name, description: `${s.status} · ${s.cwd}` }] : []),
        ];
      });
    },
    model: () => {
      const aliases = Object.keys(context().loaded.config.models.aliases);
      return [...new Set(['haiku', 'sonnet', 'opus', ...aliases])].map((value) => ({ value }));
    },
    configKey: () => [...context().loaded.provenance.keys()].sort().map((value) => ({ value })),
  };
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  if (argv[0] === '__complete') {
    // Words after `csr`, as the shell split them; the last is the one being completed.
    const words = argv[1] === '--' ? argv.slice(2) : argv.slice(1);
    try {
      process.stdout.write(formatCandidates(complete(buildProgram([]), words, completionProviders())));
    } catch {
      // Completion never breaks the shell.
    }
    return;
  }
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
