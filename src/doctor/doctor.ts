import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { promisify } from 'node:util';
import type { TeamClaudeAdapter } from '../adapters/teamclaude.js';
import type { ResolvedConfig } from '../config/schema.js';
import { CREDENTIAL_OVERRIDE_VARS, resolveExecutable } from '../launcher/launcher.js';
import type { CsrPaths } from '../paths.js';

const execFileAsync = promisify(execFile);

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'info';
export interface CheckResult {
  name: string;
  status: CheckStatus;
  detail: string;
}

export interface DoctorDeps {
  config: ResolvedConfig;
  paths: CsrPaths;
  adapter: TeamClaudeAdapter;
  env?: NodeJS.ProcessEnv;
  nodeVersion?: string;
}

/** Read-only environment checks. Never writes, never reads secrets. */
export async function runDoctor(deps: DoctorDeps): Promise<CheckResult[]> {
  const env = deps.env ?? process.env;
  const out: CheckResult[] = [];
  const add = (name: string, status: CheckStatus, detail: string) => out.push({ name, status, detail });

  const nodeVersion = deps.nodeVersion ?? process.versions.node;
  const [major = 0, minor = 0] = nodeVersion.split('.').map(Number);
  const nodeOk = major > 22 || (major === 22 && minor >= 13);
  add('node', nodeOk ? 'ok' : 'fail', `v${nodeVersion}${nodeOk ? '' : ' (need >= 22.13 for node:sqlite)'}`);

  try {
    const bin = resolveExecutable(deps.config.runtime.claudeBin, env);
    const { stdout } = await execFileAsync(bin, ['--version'], { timeout: 10_000 });
    add('claude', 'ok', `${stdout.trim()} at ${bin}`);
  } catch (err) {
    add('claude', 'fail', (err as Error).message);
  }

  const pinned = deps.config.runtime.teamclaude.version;
  const installed = deps.adapter.installedVersion();
  if (!installed)
    add('teamclaude', 'fail', `not installed under ${deps.paths.vendorDir}; run \`csr proxy install\``);
  else if (installed !== pinned) add('teamclaude', 'warn', `installed ${installed}, pinned ${pinned}`);
  else add('teamclaude', 'ok', `${installed} (pinned)`);

  const summary = deps.adapter.readConfigSummary();
  if (!summary.exists) {
    add(
      'teamclaude config',
      'info',
      `${deps.adapter.configPath} not created yet (created by \`csr accounts add\`)`,
    );
  } else {
    const perm = summary.mode !== undefined ? summary.mode.toString(8) : '?';
    const loose = summary.mode !== undefined && (summary.mode & 0o077) !== 0;
    add(
      'teamclaude config',
      loose ? 'fail' : 'ok',
      `${deps.adapter.configPath} mode ${perm}, ${summary.accountCount} account(s)`,
    );
    if (/Library\/Mobile Documents|Dropbox|OneDrive|Google Drive/i.test(deps.adapter.configPath)) {
      add(
        'token storage',
        'warn',
        'TeamClaude config is inside a synced folder; tokens would leave this machine',
      );
    }
  }

  const port = summary.exists ? summary.port : deps.config.runtime.teamclaude.port;
  const health = await deps.adapter.health(port, 1500);
  add(
    'proxy',
    health.ok ? 'ok' : 'info',
    health.ok ? `running on 127.0.0.1:${port}, v${health.version ?? '?'}` : `not running on port ${port}`,
  );

  if (existsSync(deps.paths.home)) {
    const mode = statSync(deps.paths.home).mode & 0o777;
    add('csr home', (mode & 0o077) === 0 ? 'ok' : 'warn', `${deps.paths.home} mode ${mode.toString(8)}`);
  } else {
    add('csr home', 'info', `${deps.paths.home} not created yet`);
  }

  if (existsSync(deps.paths.dbPath)) {
    const mode = statSync(deps.paths.dbPath).mode & 0o777;
    add(
      'csr.db',
      mode === 0o600 ? 'ok' : 'warn',
      `${deps.paths.dbPath} mode ${mode.toString(8)}${mode === 0o600 ? '' : ' (expected 600)'}`,
    );
  } else {
    add('csr.db', 'info', 'not created yet (first `csr` session creates it)');
  }

  const overrides = CREDENTIAL_OVERRIDE_VARS.filter((v) => env[v]);
  add(
    'credential env',
    overrides.length ? 'warn' : 'ok',
    overrides.length
      ? `${overrides.join(', ')} set: Claude Code would bypass the subscription pool`
      : 'no API key overrides',
  );
  add('client mode', 'info', deps.config.runtime.clientMode);
  return out;
}

export function formatChecks(checks: CheckResult[]): string {
  const icon: Record<CheckStatus, string> = { ok: '✔', warn: '!', fail: '✘', info: '·' };
  const width = Math.max(...checks.map((c) => c.name.length));
  return checks.map((c) => `${icon[c.status]} ${c.name.padEnd(width)}  ${c.detail}`).join('\n');
}
