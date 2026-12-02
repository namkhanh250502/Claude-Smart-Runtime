import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { TeamClaudeAdapter } from '../../src/adapters/teamclaude.js';
import { resolveCsrPaths, type CsrPaths } from '../../src/paths.js';

/** Vendored TeamClaude used by integration tests (installed by `csr proxy install`). */
export const VENDOR_DIR = process.env.CSR_TEST_VENDOR_DIR ?? join(homedir(), '.csr', 'vendor');
export const PINNED_VERSION = '1.1.32';
export const hasVendoredTeamClaude = existsSync(
  join(VENDOR_DIR, 'node_modules', '@karpeleslab', 'teamclaude', 'src', 'index.js'),
);

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
  });
}

/**
 * Test-only accounts. The tokens are fake values understood only by the mock
 * upstream; no request in these tests leaves 127.0.0.1.
 */
export function fakeAccount(id: string) {
  const hex = id.padStart(12, '0').slice(-12);
  return {
    name: `acct-${id}`,
    type: 'oauth',
    accessToken: `sk-ant-oat01-test-token-${id.toUpperCase()}`,
    refreshToken: `sk-ant-ort01-test-refresh-${id}`,
    expiresAt: 4102444800000,
    accountUuid: `00000000-0000-4000-8000-${hex}`,
    orgUuid: `00000000-0000-4000-9000-${hex}`,
  };
}

export interface Sandbox {
  root: string;
  paths: CsrPaths;
  env: NodeJS.ProcessEnv;
  tcConfig: string;
  port: number;
  adapter: TeamClaudeAdapter;
  cleanup(): Promise<void>;
}

export async function createSandbox(opts: { upstream: string; accounts: object[] }): Promise<Sandbox> {
  const root = mkdtempSync(join(tmpdir(), 'csr-it-'));
  const env: NodeJS.ProcessEnv = { ...process.env, CSR_HOME: join(root, 'csr'), HOME: join(root, 'home') };
  mkdirSync(env.HOME!, { recursive: true });
  const paths = resolveCsrPaths(env);
  mkdirSync(paths.home, { recursive: true, mode: 0o700 });
  symlinkSync(VENDOR_DIR, paths.vendorDir);
  const port = await freePort();
  const tcConfig = join(paths.teamclaudeDir, 'teamclaude.json');
  mkdirSync(paths.teamclaudeDir, { recursive: true, mode: 0o700 });
  if (opts.accounts.length) {
    writeFileSync(
      tcConfig,
      JSON.stringify(
        { proxy: { port }, upstream: opts.upstream, autoUpdate: false, accounts: opts.accounts },
        null,
        2,
      ),
      { mode: 0o600 },
    );
  }
  const adapter = new TeamClaudeAdapter({
    paths,
    version: PINNED_VERSION,
    configPath: tcConfig,
    port,
    startTimeoutMs: 20_000,
    baseEnv: env,
  });
  return {
    root,
    paths,
    env,
    tcConfig,
    port,
    adapter,
    async cleanup() {
      await adapter.stop().catch(() => undefined);
      rmSync(root, { recursive: true, force: true });
    },
  };
}
