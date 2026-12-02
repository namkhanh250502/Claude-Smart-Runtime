import { existsSync, lstatSync, readdirSync, rmdirSync, rmSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { CsrPaths } from '../paths.js';
import { claudeConfigDir } from '../session/transcript.js';

/**
 * `csr uninstall`: remove what CSR put on disk. Only entries CSR knows by name
 * inside CSR_HOME are removed — never the folder wholesale — and nothing
 * outside it: Claude Code's own files (~/.claude, ~/.claude.json, its Keychain
 * login) are never read or written, so `claude` keeps working as before.
 *
 * Without --purge, what is costly to recreate stays: configuration, the
 * account pool (TeamClaude config with its tokens), csr.db and backups.
 */
export interface UninstallPlan {
  home: string;
  remove: string[];
  keep: string[];
  /** Files CSR used that live outside CSR_HOME (a custom TeamClaude configPath): left alone. */
  outside: string[];
  /** Set when nothing may be removed, with the reason. */
  refuse?: string;
}

/** Always removed: rebuilt on next use. */
const RUNTIME_ENTRIES = ['vendor', 'sessions', 'logs', 'run'];
/** Removed only with --purge. */
const DATA_ENTRIES = ['config', 'teamclaude', 'backups', 'csr.db', 'csr.db-wal', 'csr.db-shm'];

const isInside = (child: string, parent: string) => {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep) && rel !== '..');
};

export function planUninstall(
  paths: CsrPaths,
  opts: { purge: boolean; teamclaudeConfigPath: string; env?: NodeJS.ProcessEnv },
): UninstallPlan {
  const env = opts.env ?? process.env;
  const home = resolve(paths.home);
  const userHome = resolve(env.HOME || homedir());
  const claudeDir = resolve(claudeConfigDir(env));
  const plan: UninstallPlan = { home, remove: [], keep: [], outside: [] };

  // A CSR_HOME that is (or contains) the user's home or Claude Code's files is a mistake, not a target.
  if (
    home === resolve('/') ||
    isInside(userHome, home) ||
    isInside(claudeDir, home) ||
    isInside(home, claudeDir)
  ) {
    plan.refuse = `CSR_HOME is ${home}, which holds your home folder or Claude Code's files: refusing to remove anything`;
    return plan;
  }
  if (!existsSync(home)) return plan;

  const tcConfig = resolve(opts.teamclaudeConfigPath);
  if (!isInside(tcConfig, home)) {
    // TeamClaude keeps its state files beside its config.
    plan.outside.push(dirname(tcConfig));
  }
  for (const name of RUNTIME_ENTRIES) {
    if (existsSync(join(home, name))) plan.remove.push(join(home, name));
  }
  for (const name of DATA_ENTRIES) {
    const p = join(home, name);
    if (!existsSync(p)) continue;
    (opts.purge ? plan.remove : plan.keep).push(p);
  }
  return plan;
}

export interface UninstallResult {
  removed: string[];
  /** Entries in CSR_HOME csr does not know: never removed. */
  leftovers: string[];
  homeRemoved: boolean;
}

/** Carry out a plan. A symlink is removed as a link; its target is not touched. */
export function executeUninstall(plan: UninstallPlan): UninstallResult {
  if (plan.refuse) throw new Error(plan.refuse);
  const removed: string[] = [];
  for (const p of plan.remove) {
    if (!isInside(p, plan.home) || p === plan.home) continue;
    let st;
    try {
      st = lstatSync(p);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) unlinkSync(p);
    else rmSync(p, { recursive: true, force: true });
    removed.push(p);
  }
  let leftovers: string[] = [];
  let homeRemoved = false;
  if (existsSync(plan.home)) {
    leftovers = readdirSync(plan.home).map((n) => join(plan.home, n));
    if (leftovers.length === 0) {
      rmdirSync(plan.home);
      homeRemoved = true;
    }
  }
  return {
    removed,
    leftovers: leftovers.filter((p) => !plan.keep.includes(p)),
    homeRemoved,
  };
}
