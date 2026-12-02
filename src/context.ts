import { join } from 'node:path';
import { TeamClaudeAdapter } from './adapters/teamclaude.js';
import { AccountManager } from './accounts/manager.js';
import { desiredSettings } from './accounts/settings.js';
import { loadConfig, type LoadedConfig } from './config/manager.js';
import { createLogger, type Logger } from './logging/logger.js';
import { resolveCsrPaths, type CsrPaths } from './paths.js';
import { openDb, type Db } from './store/db.js';

/** Wires the modules together for one CLI invocation. */
export interface AppContext {
  paths: CsrPaths;
  loaded: LoadedConfig;
  logger: Logger;
  adapter: TeamClaudeAdapter;
  accounts: AccountManager;
  /** csr.db, opened on first use. */
  db(): Db;
}

export function createAppContext(opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): AppContext {
  const env = opts.env ?? process.env;
  const paths = resolveCsrPaths(env);
  const loaded = loadConfig({ cwd: opts.cwd ?? process.cwd(), env, configDir: paths.configDir });
  const logger = createLogger({ logsDir: paths.logsDir });
  const tc = loaded.config.runtime.teamclaude;
  const adapter = new TeamClaudeAdapter({
    paths,
    version: tc.version,
    configPath: tc.configPath ?? join(paths.teamclaudeDir, 'teamclaude.json'),
    port: tc.port,
    startTimeoutMs: tc.startTimeoutMs,
    logger,
    baseEnv: env,
  });
  const accounts = new AccountManager({
    adapter,
    configuredPort: tc.port,
    clientMode: loaded.config.runtime.clientMode,
    logger,
    backupsDir: paths.backupsDir,
    allowImport: loaded.config.accounts.allowImport,
    rotation: desiredSettings(loaded.config.accounts, loaded.config.runtime),
  });
  let db: Db | undefined;
  return {
    paths,
    loaded,
    logger,
    adapter,
    accounts,
    db: () => (db ??= openDb(paths.dbPath)),
  };
}
