import type { TeamClaudeAdapter, ClientMode, TeamClaudeAccountStatus } from '../adapters/teamclaude.js';
import { CsrError, csrCommandName, NoAccountsError } from '../errors.js';
import type { Logger } from '../logging/logger.js';
import { silentLogger } from '../logging/logger.js';
import {
  actualSettings,
  diffSettings,
  thresholdPercentArg,
  type RotationSettings,
  type SettingChange,
} from './settings.js';
import {
  enforcePermissions,
  snapshotAccounts,
  writeSnapshot,
  type AccountInfo,
  type PermissionFix,
  type Snapshot,
} from './metadata.js';

export interface ProxyEndpoint {
  baseUrl: string;
  port: number;
  mode: ClientMode;
  version?: string;
  /** Environment to merge into the launched `claude` process. */
  env: Record<string, string>;
  /** true when this call started the server. */
  started: boolean;
}

export interface AccountManagerDeps {
  adapter: TeamClaudeAdapter;
  configuredPort: number;
  clientMode: ClientMode;
  logger?: Logger;
  /** Where metadata snapshots go before an account change (~/.csr/backups). */
  backupsDir?: string;
  /** accounts.allowImport: `teamclaude import` shares Claude Code's own login (RESEARCH R2). */
  allowImport?: boolean;
  /** Rotation settings CSR keeps TeamClaude's config in line with (accounts.yaml). Omitted = leave them alone. */
  rotation?: RotationSettings;
}

export interface SettingsSync {
  /** false when TeamClaude has no config yet (no account added): nothing to sync. */
  configExists: boolean;
  changes: SettingChange[];
  applied: boolean;
  /** Startup-only keys changed while the proxy runs: they apply after `csr proxy restart`. */
  restartNeeded: boolean;
  snapshot?: string;
}

/** An account as `csr accounts` shows it: config metadata plus the live proxy view when it runs. */
export interface AccountRow extends AccountInfo {
  live?: Pick<TeamClaudeAccountStatus, 'status' | 'errorReason' | 'unavailable' | 'sessions' | 'quota'>;
}

export interface AccountChange {
  output: string;
  snapshot?: Snapshot;
  permissionFixes: PermissionFix[];
  before: AccountInfo[];
  after: AccountInfo[];
}

export interface SwitchResult {
  output: string;
  /** The account switched or pinned to (resolved name); absent for a listing or --clear. */
  account?: string;
}

export class AccountOperationError extends CsrError {
  constructor(message: string, hint?: string) {
    super(message, 'ACCOUNT_OPERATION_FAILED', 5, hint);
    this.name = 'AccountOperationError';
  }
}

/**
 * Account Manager: proxy lifecycle and the account pool. Account changes are
 * thin wrappers over TeamClaude's CLI, which edits its config under its own
 * lock; CSR only reads non-secret metadata, snapshots it first and checks file
 * permissions after.
 */
export class AccountManager {
  private readonly log: Logger;
  readonly warnings: string[] = [];

  constructor(private readonly deps: AccountManagerDeps) {
    this.log = deps.logger ?? silentLogger();
  }

  /** Port the proxy listens on: TeamClaude's own config wins over CSR's, since the server reads that file. */
  resolvePort(): number {
    const summary = this.deps.adapter.readConfigSummary();
    if (summary.exists && summary.port !== this.deps.configuredPort) {
      this.warnings.push(
        `TeamClaude config sets port ${summary.port}; runtime.teamclaude.port (${this.deps.configuredPort}) is ignored.`,
      );
    }
    return summary.exists ? summary.port : this.deps.configuredPort;
  }

  async ensureProxy(): Promise<ProxyEndpoint> {
    const { adapter, clientMode } = this.deps;
    const summary = adapter.readConfigSummary();
    const port = this.resolvePort();

    const health = await adapter.health(port);
    if (summary.exists && summary.accountCount > 0) {
      const sync = await this.syncSettings({ proxyRunning: health.ok });
      if (sync.restartNeeded) {
        this.warnings.push(
          `TeamClaude settings changed (${sync.changes
            .filter((c) => c.startupOnly)
            .map((c) => c.key)
            .join(', ')}); they apply after \`csr proxy restart\`.`,
        );
      }
    }
    let started = false;
    let version = health.version;
    if (!health.ok) {
      if (!summary.exists || summary.accountCount === 0) {
        const csr = csrCommandName();
        throw new NoAccountsError(
          `No accounts in the pool yet (${adapter.configPath})`,
          `Add one with \`${csr} accounts add\` (signs in through your browser), ` +
            `or run Claude Code without the pool: \`${csr} --direct\`.`,
        );
      }
      if (summary.mode !== undefined && (summary.mode & 0o077) !== 0) {
        this.warnings.push(
          `TeamClaude config ${adapter.configPath} is readable by others (mode ${summary.mode.toString(8)}); expected 600.`,
        );
      }
      const res = await adapter.start(port);
      started = true;
      version = res.version;
    }
    const env = await adapter.clientEnv(port, clientMode);
    this.log.info({ port, mode: clientMode, started, version }, 'proxy ready');
    return {
      baseUrl: adapter.baseUrl(port),
      port,
      mode: clientMode,
      env,
      started,
      ...(version ? { version } : {}),
    };
  }

  /**
   * Bring TeamClaude's rotation settings in line with accounts.yaml. Uses
   * TeamClaude's CLI where a command exists (threshold, distribute; the running
   * server reloads them) and its atomicConfigUpdate for the rest. The previous
   * values are snapshotted first. `dryRun` only reports the differences.
   */
  async syncSettings(opts: { dryRun?: boolean; proxyRunning?: boolean } = {}): Promise<SettingsSync> {
    const { adapter, rotation, backupsDir } = this.deps;
    const raw = rotation ? adapter.readRotationSettings() : null;
    if (!rotation || !raw)
      return { configExists: raw !== null, changes: [], applied: false, restartNeeded: false };
    const actual = actualSettings(raw);
    const changes = diffSettings(actual, rotation);
    if (opts.dryRun || changes.length === 0) {
      return { configExists: true, changes, applied: false, restartNeeded: false };
    }

    const snapshot = backupsDir
      ? writeSnapshot(backupsDir, 'settings', 'sync', { settings: actual })
      : undefined;
    this.log.info({ keys: changes.map((c) => c.key), snapshot }, 'settings sync');
    const has = (k: keyof RotationSettings) => changes.some((c) => c.key === k);
    const cli = async (args: string[]) => {
      const res = await adapter.runCli(args, { timeoutMs: 30_000 });
      if (res.code !== 0) {
        throw new AccountOperationError(
          `teamclaude ${args.join(' ')} failed (exit ${res.code})${res.output ? `:\n${res.output}` : ''}`,
          snapshot ? `Settings before the change: ${snapshot}` : undefined,
        );
      }
    };
    if (has('switchThreshold')) await cli(['threshold', thresholdPercentArg(rotation.switchThreshold)]);
    if (has('distributeSessions')) await cli(['distribute', rotation.distributeSessions]);
    if (has('holdSeconds') || has('persistSessionAffinity') || has('usageHistory')) {
      await adapter.updateStartupSettings({
        ...(has('holdSeconds') ? { holdSeconds: rotation.holdSeconds } : {}),
        ...(has('persistSessionAffinity') ? { persistSessionAffinity: rotation.persistSessionAffinity } : {}),
        ...(has('usageHistory') ? { usageHistory: rotation.usageHistory } : {}),
      });
    }
    enforcePermissions(adapter.configPath);
    const proxyRunning = opts.proxyRunning ?? (await adapter.health(this.resolvePort())).ok;
    return {
      configExists: true,
      changes,
      applied: true,
      restartNeeded: proxyRunning && changes.some((c) => c.startupOnly),
      ...(snapshot ? { snapshot } : {}),
    };
  }

  /** Accounts in the pool, with live status and quota when the proxy is running. */
  async list(): Promise<AccountRow[]> {
    const { adapter } = this.deps;
    const rows: AccountRow[] = adapter.readAccounts();
    const port = this.resolvePort();
    if (rows.length === 0 || !(await adapter.health(port)).ok) return rows;
    const status = await adapter.status(port).catch(() => null);
    for (const row of rows) {
      const live = status?.accounts.find((a) => a.name === row.name);
      if (live) {
        row.live = {
          ...(live.status !== undefined ? { status: live.status } : {}),
          ...(live.errorReason != null ? { errorReason: live.errorReason } : {}),
          ...(live.unavailable != null ? { unavailable: live.unavailable } : {}),
          ...(live.sessions !== undefined ? { sessions: live.sessions } : {}),
          ...(live.quota !== undefined ? { quota: live.quota } : {}),
        };
      }
    }
    return rows;
  }

  /** Find one account by name or accountUuid (exact, case-insensitive name). */
  find(query: string): AccountInfo {
    const accounts = this.deps.adapter.readAccounts();
    const q = query.toLowerCase();
    const matches = accounts.filter((a) => a.name.toLowerCase() === q || a.accountUuid === query);
    if (matches.length === 1) return matches[0]!;
    if (matches.length === 0) {
      throw new AccountOperationError(
        `No account named "${query}"`,
        accounts.length
          ? `Known accounts: ${accounts.map((a) => a.name).join(', ')}`
          : 'The pool is empty: `csr accounts add`.',
      );
    }
    throw new AccountOperationError(`"${query}" matches ${matches.length} accounts; use its full name.`);
  }

  /** Sign a new Claude subscription account in through the browser (or by pasting a code). */
  async add(opts: { name?: string; paste?: boolean } = {}): Promise<AccountChange> {
    const args = ['login', opts.paste ? '--token' : '--oauth'];
    if (opts.name) args.push('--name', opts.name);
    return this.change(`add`, args, { interactive: true });
  }

  /** Sign an existing account in again (expired or revoked refresh token). */
  async relogin(name: string, opts: { paste?: boolean } = {}): Promise<AccountChange> {
    const account = this.find(name);
    return this.change(
      `relogin-${account.name}`,
      ['login', opts.paste ? '--token' : '--oauth', '--name', account.name],
      { interactive: true },
    );
  }

  async setDisabled(name: string, disabled: boolean): Promise<AccountChange> {
    const account = this.find(name);
    const verb = disabled ? 'disable' : 'enable';
    return this.change(`${verb}-${account.name}`, [verb, account.name]);
  }

  async setPriority(name: string, priority: number | 'first' | 'last'): Promise<AccountChange> {
    const account = this.find(name);
    const arg = typeof priority === 'number' ? String(priority) : `--${priority}`;
    return this.change(`priority-${account.name}`, ['priority', account.name, arg]);
  }

  async remove(name: string): Promise<AccountChange> {
    const account = this.find(name);
    return this.change(`remove-${account.name}`, ['remove', account.name]);
  }

  /**
   * `teamclaude switch`: which account the running proxy sends traffic to. No
   * account lists the pool with the current one marked; an account moves every
   * session that is not pinned; with a Claude Code session id it pins (or, with
   * `clear`, unpins) that one session only. The choice lives in the running
   * proxy, not in its config, so no snapshot is taken.
   */
  async switchAccount(
    opts: { name?: string; sessionId?: string; clear?: boolean } = {},
  ): Promise<SwitchResult> {
    const { adapter } = this.deps;
    if (opts.clear && !opts.sessionId) {
      throw new CsrError("--clear needs --session: it removes one session's pin.", 'BAD_ARGUMENT', 2);
    }
    if (opts.clear && opts.name) {
      throw new CsrError('Give an account or --clear, not both.', 'BAD_ARGUMENT', 2);
    }
    const account = opts.name ? this.find(opts.name) : undefined;
    const port = this.resolvePort();
    if (!(await adapter.health(port)).ok) {
      throw new AccountOperationError(
        `The proxy is not running on 127.0.0.1:${port}; switching applies to a running proxy.`,
        `Start it with \`${csrCommandName()} proxy start\` (or just run \`${csrCommandName()}\`).`,
      );
    }
    const args = ['switch'];
    if (opts.sessionId) {
      args.push('--session', opts.sessionId);
      if (opts.clear) args.push('--clear');
      else if (account) args.push('--to', account.name);
    } else if (account) {
      args.push(account.name);
    }
    // TeamClaude reads $CLAUDE_CODE_SESSION_ID to print its own `teamclaude …` hints; csr passes ids explicitly.
    const env = { ...process.env };
    delete env.CLAUDE_CODE_SESSION_ID;
    this.log.info({ action: 'switch', session: !!opts.sessionId, clear: !!opts.clear }, 'account switch');
    const res = await adapter.runCli(args, { timeoutMs: 30_000, env });
    if (res.code !== 0) {
      throw new AccountOperationError(
        `teamclaude switch failed (exit ${res.code})${res.output ? `:\n${res.output}` : ''}`,
      );
    }
    return { output: res.output, ...(account ? { account: account.name } : {}) };
  }

  /** `teamclaude import` copies Claude Code's own login; refused unless accounts.allowImport. */
  async importClaudeCodeLogin(): Promise<AccountChange> {
    if (!this.deps.allowImport) {
      throw new AccountOperationError(
        "Importing Claude Code's own login is disabled.",
        'It would share one refresh token between Claude Code and the proxy; when either renews it the other is ' +
          'signed out. Use `csr accounts add` to sign the account in separately. ' +
          '(Override at your own risk: accounts.allowImport: true.)',
      );
    }
    return this.change('import', ['import']);
  }

  private async change(
    action: string,
    args: string[],
    opts: { interactive?: boolean } = {},
  ): Promise<AccountChange> {
    const { adapter, backupsDir } = this.deps;
    const before = adapter.readAccounts();
    const snapshot = backupsDir && before.length ? snapshotAccounts(backupsDir, action, before) : undefined;
    this.log.info({ action, accounts: before.length, snapshot: snapshot?.path }, 'account change');
    const res = await adapter.runCli(args, {
      interactive: opts.interactive ?? false,
      ...(opts.interactive ? {} : { timeoutMs: 30_000 }),
    });
    const permissionFixes = enforcePermissions(adapter.configPath);
    const after = adapter.readAccounts();
    this.log.info({ action, code: res.code, accounts: after.length }, 'account change done');
    if (res.code !== 0) {
      throw new AccountOperationError(
        `teamclaude ${args[0]} failed (exit ${res.code})${res.output ? `:\n${res.output}` : ''}`,
        snapshot ? `Metadata before the change: ${snapshot.path}` : undefined,
      );
    }
    return { output: res.output, permissionFixes, before, after, ...(snapshot ? { snapshot } : {}) };
  }
}
