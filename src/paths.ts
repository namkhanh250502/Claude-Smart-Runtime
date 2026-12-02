import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * All filesystem locations CSR owns. Everything lives under one root
 * (`~/.csr`, overridable with CSR_HOME) so that `csr uninstall` can remove it
 * in one step and tests can point it at a temp dir.
 */
export interface CsrPaths {
  home: string;
  configDir: string;
  logsDir: string;
  runDir: string;
  sessionsDir: string;
  backupsDir: string;
  /** csr.db: session registry, tool ledger, account switches (no secrets). */
  dbPath: string;
  vendorDir: string;
  teamclaudeDir: string;
}

export function expandHome(p: string, home: string = homedir()): string {
  if (p === '~') return home;
  if (p.startsWith('~/')) return join(home, p.slice(2));
  return p;
}

export function resolveCsrPaths(env: NodeJS.ProcessEnv = process.env): CsrPaths {
  const home = resolve(expandHome(env.CSR_HOME ?? '~/.csr'));
  return {
    home,
    configDir: join(home, 'config'),
    logsDir: join(home, 'logs'),
    runDir: join(home, 'run'),
    sessionsDir: join(home, 'sessions'),
    backupsDir: join(home, 'backups'),
    dbPath: join(home, 'csr.db'),
    vendorDir: join(home, 'vendor'),
    teamclaudeDir: join(home, 'teamclaude'),
  };
}
