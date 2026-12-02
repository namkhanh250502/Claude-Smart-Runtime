import { Command } from 'commander';
import YAML from 'yaml';
import { createAppContext, type AppContext } from '../context.js';
import { explainKey } from '../config/manager.js';
import { formatChecks, runDoctor } from '../doctor/doctor.js';
import { CsrError, ProxyUnavailableError } from '../errors.js';
import { buildChildEnv, launchClaude } from '../launcher/launcher.js';
import { redactString } from '../logging/redact.js';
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
  return createAppContext();
}

function printWarnings(warnings: string[]): void {
  for (const w of warnings) process.stderr.write(`csr: warning: ${w}\n`);
}

async function runAction(
  promptWords: string[],
  opts: { model?: string; direct?: boolean },
  passthrough: string[],
) {
  const app = ctx();
  const { config } = app.loaded;
  let proxyEnv: Record<string, string> = {};
  if (!opts.direct) {
    try {
      const endpoint = await app.accounts.ensureProxy();
      proxyEnv = endpoint.env;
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
  const result = await launchClaude(spec, app.logger);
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
    .command('logs')
    .description('show the last proxy log lines')
    .option('-n, --lines <n>', 'number of lines', '40')
    .action((opts: { lines: string }) => {
      process.stdout.write(`${ctx().adapter.tailLog(Number(opts.lines) || 40)}\n`);
    });

  program
    .command('status')
    .description('proxy and account overview')
    .option('--json', 'machine-readable output')
    .action(async (opts: { json?: boolean }) => {
      const app = ctx();
      const port = app.accounts.resolvePort();
      const health = await app.adapter.health(port);
      if (!health.ok) {
        process.stdout.write(`proxy: not running (127.0.0.1:${port})\n`);
        return;
      }
      const s = await app.adapter.status(port);
      if (opts.json) {
        process.stdout.write(
          `${JSON.stringify({ port, version: health.version, accounts: s.accounts }, null, 2)}\n`,
        );
        return;
      }
      process.stdout.write(`proxy: running 127.0.0.1:${port} (TeamClaude ${health.version ?? '?'})\n`);
      const pct = (v: number | null | undefined) =>
        v == null ? '  —' : `${Math.round(v * 100)}%`.padStart(4);
      for (const a of s.accounts) {
        process.stdout.write(
          `  ${a.name.padEnd(28)} ${String(a.status ?? '?').padEnd(10)} 5h ${pct(a.quota?.unified5h)}  7d ${pct(a.quota?.unified7d)}\n`,
        );
      }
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
