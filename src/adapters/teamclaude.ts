import { spawn, execFile } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  writeFileSync,
  rmSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import { toAccountInfos, type AccountInfo } from '../accounts/metadata.js';
import { DependencyMissingError, ProxyUnavailableError } from '../errors.js';
import type { Logger } from '../logging/logger.js';
import { silentLogger } from '../logging/logger.js';
import { redactString } from '../logging/redact.js';
import { expandHome, type CsrPaths } from '../paths.js';

const execFileAsync = promisify(execFile);

export const TEAMCLAUDE_PACKAGE = '@karpeleslab/teamclaude';
/** TeamClaude's own default when its config names no port. */
export const TEAMCLAUDE_DEFAULT_PORT = 3456;

export type ClientMode = 'base-url' | 'mitm';

/** Top-level TeamClaude config keys CSR reads for rotation settings. */
const ROTATION_KEYS = ['switchThreshold', 'distributeSessions', 'holdSeconds', 'persistSessionAffinity'];
/** Keys CSR writes through atomicConfigUpdate (no TeamClaude CLI command exists for them). */
const STARTUP_SETTING_KEYS = ['holdSeconds', 'persistSessionAffinity', 'usageHistory'];

export interface TeamClaudeOptions {
  paths: CsrPaths;
  version: string;
  configPath: string;
  port: number;
  startTimeoutMs: number;
  logger?: Logger;
  /** Injected for tests. */
  fetchImpl?: typeof fetch;
  nodeBin?: string;
  /** Environment TeamClaude processes inherit (defaults to process.env). */
  baseEnv?: NodeJS.ProcessEnv;
}

export interface ProxyHealth {
  ok: boolean;
  version?: string;
  error?: string;
}

/** The subset of GET /teamclaude/status that CSR reads. Unknown fields are kept but ignored. */
const quotaSchema = z
  .object({
    unified5h: z.number().nullable().optional(),
    unified7d: z.number().nullable().optional(),
    unified7dSonnet: z.number().nullable().optional(),
    unified7dFable: z.number().nullable().optional(),
    unified5hReset: z.number().nullable().optional(),
    unified7dReset: z.number().nullable().optional(),
    unified7dSonnetReset: z.number().nullable().optional(),
    unified7dFableReset: z.number().nullable().optional(),
    unifiedStatus: z.string().nullable().optional(),
  })
  .passthrough();

export const statusAccountSchema = z
  .object({
    name: z.string(),
    type: z.string(),
    provider: z.string().optional(),
    orgName: z.string().nullable().optional(),
    priority: z.number().nullable().optional(),
    disabled: z.boolean().optional(),
    cordoned: z.boolean().optional(),
    status: z.string().optional(),
    errorReason: z.string().nullable().optional(),
    unavailable: z.string().nullable().optional(),
    sessions: z.number().optional(),
    quota: quotaSchema.optional(),
  })
  .passthrough();

export const statusSchema = z
  .object({
    server: z.object({ version: z.string().optional() }).passthrough().optional(),
    currentAccount: z.unknown().optional(),
    switchThreshold: z.number().optional(),
    accounts: z.array(statusAccountSchema).default([]),
  })
  .passthrough();

export type TeamClaudeStatus = z.infer<typeof statusSchema>;

const usageMeasures = {
  requests: z.number().default(0),
  tokens: z.number().default(0),
  input: z.number().default(0),
  cacheRead: z.number().default(0),
  cacheWrite: z.number().default(0),
  output: z.number().default(0),
  refusals: z.number().default(0),
};
/** GET /teamclaude/usage?window=… (TeamClaude's usage history, proxy.usageHistory). */
export const usageSummarySchema = z
  .object({
    window: z.string(),
    available: z.boolean(),
    since: z.number(),
    until: z.number(),
    totals: z.object(usageMeasures).passthrough(),
    accounts: z.array(z.object({ account: z.string(), ...usageMeasures }).passthrough()).default([]),
    models: z.array(z.object({ model: z.string(), ...usageMeasures }).passthrough()).default([]),
  })
  .passthrough();
export type TeamClaudeUsage = z.infer<typeof usageSummarySchema>;
export const USAGE_WINDOWS = ['5h', '7d', '30d'] as const;
export type TeamClaudeAccountStatus = z.infer<typeof statusAccountSchema>;

export interface ConfigSummary {
  exists: boolean;
  port: number;
  accountCount: number;
  mode?: number;
}

export class TeamClaudeAdapter {
  private readonly log: Logger;
  private readonly fetchImpl: typeof fetch;
  readonly configPath: string;

  constructor(private readonly opts: TeamClaudeOptions) {
    this.log = opts.logger ?? silentLogger();
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.configPath = expandHome(opts.configPath);
  }

  get entryPath(): string {
    return join(
      this.opts.paths.vendorDir,
      'node_modules',
      ...TEAMCLAUDE_PACKAGE.split('/'),
      'src',
      'index.js',
    );
  }

  private get pidFile(): string {
    return join(this.opts.paths.runDir, 'teamclaude.pid');
  }

  get logFile(): string {
    return join(this.opts.paths.logsDir, 'teamclaude.log');
  }

  /** Installed version, or null when the vendored package is missing. */
  installedVersion(): string | null {
    const pkg = join(
      this.opts.paths.vendorDir,
      'node_modules',
      ...TEAMCLAUDE_PACKAGE.split('/'),
      'package.json',
    );
    if (!existsSync(pkg)) return null;
    try {
      return (JSON.parse(readFileSync(pkg, 'utf8')) as { version?: string }).version ?? null;
    } catch {
      return null;
    }
  }

  /** Install the pinned version into ~/.csr/vendor without running lifecycle scripts. */
  async install(): Promise<string> {
    const dir = this.opts.paths.vendorDir;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!existsSync(join(dir, 'package.json'))) {
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({ name: 'csr-vendor', private: true }, null, 2),
      );
    }
    await execFileAsync(
      'npm',
      [
        'install',
        '--ignore-scripts',
        '--no-fund',
        '--no-audit',
        '--save-exact',
        `${TEAMCLAUDE_PACKAGE}@${this.opts.version}`,
      ],
      { cwd: dir, timeout: 180_000 },
    );
    const v = this.installedVersion();
    if (v !== this.opts.version) {
      throw new DependencyMissingError(`TeamClaude install finished but reports version ${v ?? 'none'}`);
    }
    return v;
  }

  /** Environment every TeamClaude invocation gets: CSR's own config file, no self-update. */
  teamclaudeEnv(base?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...(base ?? this.opts.baseEnv ?? process.env) };
    // TEAMROUTER_* wins over TEAMCLAUDE_* upstream; drop it so CSR's choice is the one in force.
    delete env.TEAMROUTER_CONFIG;
    delete env.TEAMROUTER_DISABLE_AUTOUPDATE;
    env.TEAMCLAUDE_CONFIG = this.configPath;
    env.TEAMCLAUDE_DISABLE_AUTOUPDATE = '1';
    return env;
  }

  /**
   * Reads only the port and the number of accounts from TeamClaude's config.
   * The file holds OAuth tokens: nothing else is kept, and nothing is logged.
   */
  readConfigSummary(): ConfigSummary {
    if (!existsSync(this.configPath)) {
      return { exists: false, port: this.opts.port, accountCount: 0 };
    }
    const mode = statSync(this.configPath).mode & 0o777;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.configPath, 'utf8'));
    } catch {
      throw new ProxyUnavailableError(`TeamClaude config at ${this.configPath} is not valid JSON`);
    }
    const parsed = z
      .object({
        proxy: z.object({ port: z.number().int().optional() }).passthrough().optional(),
        accounts: z.array(z.unknown()).optional(),
      })
      .passthrough()
      .safeParse(raw);
    const port = parsed.success ? (parsed.data.proxy?.port ?? TEAMCLAUDE_DEFAULT_PORT) : this.opts.port;
    const accountCount = parsed.success ? (parsed.data.accounts?.length ?? 0) : 0;
    return { exists: true, port, accountCount, mode };
  }

  /**
   * Account rows from TeamClaude's config, reduced to non-secret metadata
   * (see toAccountInfos). Reads the file directly: `teamclaude accounts`
   * would refresh tokens and call Anthropic's profile endpoint.
   */
  readAccounts(): AccountInfo[] {
    if (!existsSync(this.configPath)) return [];
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.configPath, 'utf8'));
    } catch {
      throw new ProxyUnavailableError(`TeamClaude config at ${this.configPath} is not valid JSON`);
    }
    const rows = (raw as { accounts?: unknown } | null)?.accounts;
    return toAccountInfos(Array.isArray(rows) ? rows : []);
  }

  /**
   * The top-level rotation settings from TeamClaude's config (see
   * accounts/settings.ts), or null when there is no config. No other key is kept.
   */
  readRotationSettings(): Record<string, unknown> | null {
    if (!existsSync(this.configPath)) return null;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.configPath, 'utf8'));
    } catch {
      throw new ProxyUnavailableError(`TeamClaude config at ${this.configPath} is not valid JSON`);
    }
    const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of ROTATION_KEYS) if (k in obj) out[k] = obj[k];
    const proxy = obj.proxy;
    if (proxy && typeof proxy === 'object' && 'usageHistory' in proxy) {
      out.usageHistory = (proxy as Record<string, unknown>).usageHistory;
    }
    return out;
  }

  /**
   * Set settings that have no TeamClaude CLI command, through TeamClaude's own
   * atomicConfigUpdate: its config lock and atomic write, so a token the running
   * server rotates meanwhile is not lost. Only allowlisted keys are written, and
   * the tokens never pass through this process.
   */
  async updateStartupSettings(patch: {
    holdSeconds?: number;
    persistSessionAffinity?: boolean;
    /** Written as proxy.usageHistory. */
    usageHistory?: boolean;
  }): Promise<void> {
    if (!existsSync(this.entryPath)) {
      throw new DependencyMissingError(
        `TeamClaude ${this.opts.version} is not installed under ${this.opts.paths.vendorDir}`,
        'Run `csr proxy install`.',
      );
    }
    const configModule = pathToFileURL(join(dirname(this.entryPath), 'config.js')).href;
    const script = [
      'const [mod, json] = process.argv.slice(1);',
      'const { atomicConfigUpdate } = await import(mod);',
      'const patch = JSON.parse(json);',
      `const allowed = ${JSON.stringify(STARTUP_SETTING_KEYS)};`,
      'await atomicConfigUpdate((c) => {',
      '  for (const k of allowed) {',
      '    if (!(k in patch)) continue;',
      "    if (k === 'usageHistory') c.proxy = { ...(c.proxy || {}), usageHistory: patch[k] };",
      '    else c[k] = patch[k];',
      '  }',
      '});',
    ].join('\n');
    const clean: Record<string, unknown> = {};
    for (const k of STARTUP_SETTING_KEYS) if (k in patch) clean[k] = patch[k as keyof typeof patch];
    this.log.info({ keys: Object.keys(clean) }, 'teamclaude config update');
    await execFileAsync(
      this.opts.nodeBin ?? process.execPath,
      ['--input-type=module', '-e', script, configModule, JSON.stringify(clean)],
      { env: this.teamclaudeEnv(), timeout: 15_000 },
    ).catch((err: { stderr?: string; message: string }) => {
      throw new ProxyUnavailableError(
        `Could not update TeamClaude settings: ${redactString(err.stderr?.trim() || err.message)}`,
      );
    });
  }

  /**
   * Run a TeamClaude CLI command against CSR's config. `interactive` hands the
   * terminal over (browser login); otherwise output is captured and redacted.
   */
  async runCli(
    args: string[],
    opts: { interactive?: boolean; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
  ): Promise<{ code: number; output: string }> {
    if (!existsSync(this.entryPath)) {
      throw new DependencyMissingError(
        `TeamClaude ${this.opts.version} is not installed under ${this.opts.paths.vendorDir}`,
        'Run `csr proxy install`.',
      );
    }
    mkdirSync(dirname(this.configPath), { recursive: true, mode: 0o700 });
    this.log.info({ command: args[0] }, 'teamclaude cli');
    const child = spawn(this.opts.nodeBin ?? process.execPath, [this.entryPath, ...args], {
      env: this.teamclaudeEnv(opts.env),
      stdio: opts.interactive ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout?.on('data', (d: Buffer) => (output += d.toString()));
    child.stderr?.on('data', (d: Buffer) => (output += d.toString()));
    const timer = opts.timeoutMs ? setTimeout(() => child.kill('SIGTERM'), opts.timeoutMs) : undefined;
    const code = await new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (c, signal) => resolve(c ?? (signal ? 128 : 1)));
    }).finally(() => clearTimeout(timer));
    return { code, output: redactString(output.trim()) };
  }

  baseUrl(port: number): string {
    return `http://127.0.0.1:${port}`;
  }

  async health(port: number, timeoutMs = 2000): Promise<ProxyHealth> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl(port)}/teamclaude/status`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
      const body = statusSchema.safeParse(await res.json());
      if (!body.success) return { ok: false, error: 'unexpected status payload' };
      return { ok: true, ...(body.data.server?.version ? { version: body.data.server.version } : {}) };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async status(port: number): Promise<TeamClaudeStatus> {
    const res = await this.fetchImpl(`${this.baseUrl(port)}/teamclaude/status`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new ProxyUnavailableError(`TeamClaude status answered HTTP ${res.status}`);
    return statusSchema.parse(await res.json());
  }

  async quota(port: number): Promise<unknown> {
    const res = await this.fetchImpl(`${this.baseUrl(port)}/teamclaude/quota`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new ProxyUnavailableError(`TeamClaude quota answered HTTP ${res.status}`);
    return res.json();
  }

  /** TeamClaude's usage history for a window; `available: false` when proxy.usageHistory is off. */
  async usage(port: number, window: (typeof USAGE_WINDOWS)[number]): Promise<TeamClaudeUsage> {
    const res = await this.fetchImpl(`${this.baseUrl(port)}/teamclaude/usage?window=${window}`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new ProxyUnavailableError(`TeamClaude usage answered HTTP ${res.status}`);
    return usageSummarySchema.parse(await res.json());
  }

  /** PID recorded by `start`, when that process still exists. */
  runningPid(): number | null {
    if (!existsSync(this.pidFile)) return null;
    const pid = Number(readFileSync(this.pidFile, 'utf8').trim());
    if (!Number.isInteger(pid) || pid <= 0) return null;
    try {
      process.kill(pid, 0);
      return pid;
    } catch {
      return null;
    }
  }

  /**
   * Start `teamclaude server --headless` detached, logging to ~/.csr/logs/teamclaude.log,
   * and wait until its status endpoint answers.
   */
  async start(port: number): Promise<{ pid: number; version?: string }> {
    if (!existsSync(this.entryPath)) {
      throw new DependencyMissingError(
        `TeamClaude ${this.opts.version} is not installed under ${this.opts.paths.vendorDir}`,
        'Run `csr proxy install`.',
      );
    }
    const already = await this.health(port);
    if (already.ok) {
      return { pid: this.runningPid() ?? -1, ...(already.version ? { version: already.version } : {}) };
    }
    mkdirSync(this.opts.paths.logsDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.opts.paths.runDir, { recursive: true, mode: 0o700 });
    mkdirSync(dirname(this.configPath), { recursive: true, mode: 0o700 });
    const fd = openSync(this.logFile, 'a', 0o600);
    let exitInfo: string | null = null;
    const child = spawn(this.opts.nodeBin ?? process.execPath, [this.entryPath, 'server', '--headless'], {
      env: this.teamclaudeEnv(),
      detached: true,
      stdio: ['ignore', fd, fd],
    });
    closeSync(fd);
    child.on('exit', (code, signal) => {
      exitInfo = `exited with ${code ?? signal}`;
    });
    if (!child.pid) throw new ProxyUnavailableError('TeamClaude did not start (no pid)');
    writeFileSync(this.pidFile, String(child.pid), { mode: 0o600 });
    child.unref();
    this.log.info({ pid: child.pid, port }, 'teamclaude starting');

    const deadline = Date.now() + this.opts.startTimeoutMs;
    while (Date.now() < deadline) {
      if (exitInfo) break;
      const h = await this.health(port, 1000);
      if (h.ok) {
        this.log.info({ pid: child.pid, version: h.version }, 'teamclaude ready');
        return { pid: child.pid, ...(h.version ? { version: h.version } : {}) };
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    if (!exitInfo) {
      try {
        process.kill(child.pid, 'SIGTERM');
      } catch {
        /* already gone */
      }
    }
    rmSync(this.pidFile, { force: true });
    throw new ProxyUnavailableError(
      `TeamClaude did not become ready on port ${port} (${exitInfo ?? 'timed out'})`,
      `Last log lines:\n${this.tailLog(15)}`,
    );
  }

  /** Stop the server CSR started. Refuses to signal a PID that is not a TeamClaude server. */
  async stop(): Promise<boolean> {
    const pid = this.runningPid();
    if (!pid) {
      rmSync(this.pidFile, { force: true });
      return false;
    }
    const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'command=']).catch(() => ({
      stdout: '',
    }));
    if (!stdout.includes(this.entryPath) || !stdout.includes('server')) {
      this.log.warn({ pid }, 'pid file does not point at a teamclaude server; not signalling');
      rmSync(this.pidFile, { force: true });
      return false;
    }
    process.kill(pid, 'SIGTERM');
    for (let i = 0; i < 50; i++) {
      try {
        process.kill(pid, 0);
      } catch {
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    rmSync(this.pidFile, { force: true });
    return true;
  }

  tailLog(lines: number): string {
    if (!existsSync(this.logFile)) return '(no log)';
    const all = readFileSync(this.logFile, 'utf8').trimEnd().split('\n');
    return redactString(all.slice(-lines).join('\n'));
  }

  /**
   * Environment for the launched `claude`. base-url sets ANTHROPIC_BASE_URL only (documented
   * gateway variable, keeps the subscription login). mitm asks TeamClaude for its export lines.
   */
  async clientEnv(port: number, mode: ClientMode): Promise<Record<string, string>> {
    if (mode === 'base-url') return { ANTHROPIC_BASE_URL: this.baseUrl(port) };
    const { stdout } = await execFileAsync(
      this.opts.nodeBin ?? process.execPath,
      [this.entryPath, 'env', '--mitm'],
      {
        env: this.teamclaudeEnv(),
        timeout: 15_000,
      },
    );
    return parseExportLines(stdout);
  }
}

/** Parse `export NAME=value` lines (as printed by `teamclaude env`), ignoring comments. */
export function parseExportLines(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const m = /^\s*export\s+([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2]!.trim();
    if ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"'))) {
      value = value.slice(1, -1).replace(/'\\''/g, "'");
    }
    out[m[1]!] = value;
  }
  return out;
}
