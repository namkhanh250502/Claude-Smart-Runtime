import { existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AppContext } from '../context.js';
import { NoAccountsError, ProxyUnavailableError } from '../errors.js';
import type { ContextConfig } from '../config/schema.js';
import { buildChildEnv, launchClaude, type LaunchResult } from '../launcher/launcher.js';
import { expandHome } from '../paths.js';
import { currentAccountName, SwitchEventLog, watchSwitches } from '../quota/switch-events.js';
import { SessionNotFoundError, SessionRegistry, pidAlive, type CsrSession } from './registry.js';
import { buildSessionSettings, writeSessionSettings, type OptimizerSettings } from './settings.js';
import { findTranscript } from './transcript.js';

/** Claude flags that pick the conversation themselves: CSR then does not assign a session id. */
const SESSION_FLAGS = ['--resume', '-r', '--continue', '-c', '--session-id', '--fork-session'];

export function passthroughPicksSession(passthrough: string[]): boolean {
  return passthrough.some((a) => SESSION_FLAGS.includes(a.split('=')[0]!));
}

/**
 * How Claude Code runs csr for a hook. CSR_HOOK_ARGV (a JSON array) overrides
 * it, for tests and for a csr run from source.
 */
export function csrArgv(env: NodeJS.ProcessEnv = process.env): string[] {
  if (env.CSR_HOOK_ARGV) {
    const parsed: unknown = JSON.parse(env.CSR_HOOK_ARGV);
    if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string') && parsed.length > 0) {
      return parsed as string[];
    }
  }
  const script = process.argv[1];
  return script ? [process.execPath, realpathSync(script)] : [process.execPath];
}

/** context.* as the hooks take it; the template path resolved against the launch directory. */
export function optimizerSettings(c: ContextConfig, cwd: string): OptimizerSettings | undefined {
  if (!c.compactHooks) return undefined;
  const t = c.preCompactTemplate;
  return {
    template: t === 'default' ? t : resolve(cwd, expandHome(t)),
    anchorsMaxChars: c.anchorsMaxChars,
    readAdvisoryKB: c.largeReadAdvisoryKB,
  };
}

export interface ClaudeArgsBuilder {
  (model: string | null): string[];
}

export interface RunOptions {
  /** Builds claude's args (model, fallbacks, prompt, passthrough) for the model chosen. */
  buildArgs: ClaudeArgsBuilder;
  model: string | null;
  direct?: boolean;
  passthrough: string[];
  /** Resume this registered session instead of starting a new one. */
  resume?: CsrSession;
  cwd: string;
  warn: (msg: string) => void;
  /** routing.perPromptHints: register the UserPromptSubmit hook. */
  promptHints?: { model: string; threshold: number; tiers: [string, string, string] } | undefined;
  /**
   * The pool is empty: ask what to do (only given when a person is at the
   * terminal). 'added': an account was signed in, so the launch carries on
   * through the proxy; 'direct': run claude without the pool this time.
   */
  onNoAccounts?: () => Promise<'added' | 'direct' | 'quit'>;
}

export async function proxyEnvFor(
  app: AppContext,
  direct: boolean | undefined,
  warn: (m: string) => void,
  onNoAccounts?: RunOptions['onNoAccounts'],
): Promise<{ env: Record<string, string>; port: number | null }> {
  if (direct) return { env: {}, port: null };
  try {
    const endpoint = await app.accounts.ensureProxy();
    for (const w of app.accounts.warnings) warn(w);
    if (endpoint.started) warn(`started TeamClaude ${endpoint.version ?? ''} on ${endpoint.baseUrl}`);
    return { env: endpoint.env, port: endpoint.port as number | null };
  } catch (err) {
    if (err instanceof NoAccountsError && onNoAccounts) {
      const choice = await onNoAccounts();
      if (choice === 'quit') throw err;
      if (choice === 'direct') {
        warn('running claude directly this time (no account pool)');
        return { env: {}, port: null };
      }
      return proxyEnvFor(app, false, warn, onNoAccounts);
    }
    if (err instanceof ProxyUnavailableError && app.loaded.config.runtime.proxyDownPolicy === 'direct') {
      warn(`${err.message} — running claude directly (no account rotation)`);
      return { env: {}, port: null };
    }
    throw err;
  }
}

/**
 * Run Claude Code for a new or resumed session: proxy, registry entry,
 * per-run settings with CSR's hooks, account-switch watcher, exit bookkeeping.
 */
export async function runClaudeSession(app: AppContext, opts: RunOptions): Promise<LaunchResult> {
  const { config } = app.loaded;
  const registry = new SessionRegistry(app.db());
  for (const s of registry.reconcile()) {
    opts.warn(
      `session ${s.csrId.slice(0, 8)} was still marked running but its csr process is gone: marked crashed`,
    );
  }

  const proxy = await proxyEnvFor(app, opts.direct, opts.warn, opts.onNoAccounts);

  // Register the run unless the user picked a conversation through claude's own flags.
  const tracked = opts.resume !== undefined || !passthroughPicksSession(opts.passthrough);
  let session: CsrSession | null = null;
  if (opts.resume) {
    registry.markRunning(opts.resume.csrId, process.pid);
    session = registry.get(opts.resume.csrId);
  } else if (tracked) {
    session = registry.create({ cwd: opts.cwd, model: opts.model, pid: process.pid });
  }

  const args: string[] = [];
  if (session) {
    if (opts.resume) args.push('--resume', session.claudeSessionId);
    else args.push('--session-id', session.claudeSessionId);
  }
  if (config.runtime.sessionHooks) {
    const settings = buildSessionSettings({
      csrCommand: csrArgv(),
      repeatWindowMinutes: config.runtime.repeatWarnMinutes,
      promptHints: opts.promptHints,
      optimizer: optimizerSettings(config.context, opts.cwd),
      statusLine: config.context.statusLine ? { suggestPct: config.context.suggestCompactPct } : undefined,
    });
    const path = writeSessionSettings(
      app.paths.sessionsDir,
      session?.csrId ?? `untracked-${process.pid}`,
      settings,
    );
    args.push('--settings', path);
  }
  args.push(...opts.buildArgs(opts.model));

  const env: Record<string, string> = { ...proxy.env };
  if (session) env.CSR_SESSION_ID = session.csrId;
  // Hooks open the same csr.db: keep them on this csr home.
  env.CSR_HOME = app.paths.home;
  // Claude Code's own auto-compact threshold (% of the context window).
  if (config.context.autoCompactPct !== null) {
    env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = String(config.context.autoCompactPct);
  }
  const spec = { claudeBin: config.runtime.claudeBin, args, cwd: opts.cwd, env };
  for (const w of buildChildEnv(spec).warnings) opts.warn(w);

  const watcher =
    proxy.port !== null && config.runtime.statusPollMs > 0
      ? watchSwitches({
          adapter: app.adapter,
          port: proxy.port,
          log: new SwitchEventLog(app.db()),
          intervalMs: config.runtime.statusPollMs,
          logger: app.logger,
        })
      : null;

  let result: LaunchResult;
  try {
    result = await launchClaude(spec, app.logger);
  } catch (err) {
    if (session) registry.markExited(session.csrId, null, 'spawn-failed');
    await watcher?.stop();
    throw err;
  }
  await watcher?.stop();
  if (session) {
    registry.markExited(session.csrId, result.exitCode, result.signal);
    if (proxy.port !== null) {
      const status = await app.adapter.status(proxy.port).catch(() => null);
      if (status) registry.setAccount(session.csrId, currentAccountName(status));
    }
  }
  return result;
}

/** Pick the session `csr resume` should open, and check Claude Code can still open it. */
export function resolveResumeTarget(
  registry: SessionRegistry,
  ref: string | undefined,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): CsrSession {
  const s = ref ? registry.find(ref) : (registry.last(cwd) ?? registry.last());
  if (!s) throw new SessionNotFoundError('No csr session to resume yet.', 'Start one with `csr`.');
  if (s.status === 'running' && s.pid && s.pid !== process.pid && pidAlive(s.pid)) {
    throw new SessionNotFoundError(
      `Session ${s.csrId.slice(0, 8)} is still running (csr pid ${s.pid}).`,
      'Two Claude Code processes on one session would interleave its transcript.',
    );
  }
  if (!existsSync(s.cwd)) {
    throw new SessionNotFoundError(`Session ${s.csrId.slice(0, 8)} ran in ${s.cwd}, which no longer exists.`);
  }
  if (!findTranscript(s.claudeSessionId, s.cwd, env)) {
    throw new SessionNotFoundError(
      `Claude Code has no transcript for session ${s.claudeSessionId} (started in ${s.cwd}).`,
      'It may have exited before its first message, or the transcript was deleted. Start a new session with `csr`.',
    );
  }
  return s;
}
