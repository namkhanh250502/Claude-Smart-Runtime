import type { TeamClaudeAdapter, ClientMode } from '../adapters/teamclaude.js';
import { ProxyUnavailableError } from '../errors.js';
import type { Logger } from '../logging/logger.js';
import { silentLogger } from '../logging/logger.js';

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
}

/**
 * Account Manager (Phase 1 scope): proxy lifecycle. Account add/list/priority
 * arrive in Phase 2 and are thin wrappers over TeamClaude's CLI.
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
    let started = false;
    let version = health.version;
    if (!health.ok) {
      if (!summary.exists || summary.accountCount === 0) {
        throw new ProxyUnavailableError(
          `No accounts configured for TeamClaude (${adapter.configPath})`,
          'Add an account first: `csr accounts add` (Phase 2). The proxy refuses to start with an empty pool.',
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
}
