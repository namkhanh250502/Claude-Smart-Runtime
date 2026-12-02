import { spawn, type SpawnOptions } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { DependencyMissingError } from '../errors.js';
import type { Logger } from '../logging/logger.js';
import { silentLogger } from '../logging/logger.js';

/** Variables that make Claude Code bypass the subscription login, and with it the pool. */
export const CREDENTIAL_OVERRIDE_VARS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
];

export interface LaunchSpec {
  claudeBin: string;
  args: string[];
  cwd: string;
  /** Proxy environment merged over the inherited one. */
  env: Record<string, string>;
  baseEnv?: NodeJS.ProcessEnv;
}

export interface LaunchResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
}

export function resolveExecutable(bin: string, env: NodeJS.ProcessEnv = process.env): string {
  const isExec = (p: string) => {
    try {
      accessSync(p, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (isAbsolute(bin) || bin.includes('/')) {
    if (isExec(bin)) return bin;
    throw new DependencyMissingError(`${bin} is not executable`);
  }
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, bin);
    if (isExec(p)) return p;
  }
  throw new DependencyMissingError(
    `'${bin}' not found on PATH`,
    'Install Claude Code or set runtime.claudeBin.',
  );
}

export function buildChildEnv(spec: LaunchSpec): { env: NodeJS.ProcessEnv; warnings: string[] } {
  const base = { ...(spec.baseEnv ?? process.env) };
  const warnings: string[] = [];
  for (const v of CREDENTIAL_OVERRIDE_VARS) {
    if (base[v]) warnings.push(`${v} is set: Claude Code will use it instead of your subscription login.`);
  }
  // A stale value from an earlier `eval "$(teamclaude env)"` must not win over the proxy CSR chose.
  if ('ANTHROPIC_BASE_URL' in spec.env) {
    delete base.HTTPS_PROXY;
    delete base.https_proxy;
    delete base.NODE_EXTRA_CA_CERTS;
  }
  return { env: { ...base, ...spec.env, CSR_ACTIVE: '1' }, warnings };
}

/**
 * Run `claude` in the foreground with the terminal attached. The child shares the
 * terminal's process group, so Ctrl+C reaches it directly; CSR ignores SIGINT
 * while it waits and forwards SIGTERM/SIGHUP. Resolves with the child's exit.
 */
export function launchClaude(
  spec: LaunchSpec,
  logger: Logger = silentLogger(),
  extra: SpawnOptions = {},
): Promise<LaunchResult> {
  const { env } = buildChildEnv(spec);
  const bin = resolveExecutable(spec.claudeBin, env);
  logger.info({ bin, args: spec.args.length, cwd: spec.cwd }, 'launching claude');
  return new Promise((resolvePromise, reject) => {
    const child = spawn(bin, spec.args, { cwd: spec.cwd, env, stdio: 'inherit', ...extra });
    const onSigint = () => {
      /* the child receives it from the terminal */
    };
    const forward = (sig: NodeJS.Signals) => () => {
      if (!child.killed) child.kill(sig);
    };
    const onTerm = forward('SIGTERM');
    const onHup = forward('SIGHUP');
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onTerm);
    process.on('SIGHUP', onHup);
    const cleanup = () => {
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onTerm);
      process.off('SIGHUP', onHup);
    };
    child.on('error', (err) => {
      cleanup();
      reject(err);
    });
    child.on('exit', (code, signal) => {
      cleanup();
      logger.info({ code, signal }, 'claude exited');
      resolvePromise({ exitCode: code, signal });
    });
  });
}
