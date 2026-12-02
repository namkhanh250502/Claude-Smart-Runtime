import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

/**
 * What CSR knows about one account in the TeamClaude pool. Built from an
 * allowlist of fields: tokens, keys and routing URLs (which may carry
 * proxy credentials) never enter this object.
 */
export interface AccountInfo {
  index: number;
  name: string;
  type: string;
  provider: string;
  source?: string;
  orgName?: string;
  accountUuid?: string;
  orgUuid?: string;
  tier?: 'max' | 'pro';
  rateLimitTier?: string;
  priority: number;
  disabled: boolean;
  cordoned: boolean;
  longLived: boolean;
  hasRouting: boolean;
  /** Access-token expiry (epoch ms). Informational: the proxy renews it. */
  expiresAt?: number;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** Map raw TeamClaude account rows to AccountInfo, copying only allowlisted fields. */
export function toAccountInfos(rows: unknown[]): AccountInfo[] {
  return rows.map((row, index) => {
    const a = (row && typeof row === 'object' ? row : {}) as Record<string, unknown>;
    const info: AccountInfo = {
      index,
      name: str(a.name) ?? `#${index}`,
      type: str(a.type) ?? 'unknown',
      provider: str(a.provider) ?? (a.type === 'oauth' || a.type === 'api' ? 'anthropic' : 'unknown'),
      priority: num(a.priority) ?? 0,
      disabled: a.disabled === true,
      cordoned: a.cordoned === true,
      longLived: a.longLived === true,
      hasRouting: typeof a.routing === 'string' && a.routing.length > 0,
    };
    const optional: Partial<AccountInfo> = {
      source: str(a.source),
      orgName: str(a.orgName),
      accountUuid: str(a.accountUuid),
      orgUuid: str(a.orgUuid),
      rateLimitTier: str(a.rateLimitTier),
      expiresAt: num(a.expiresAt),
      tier: a.hasClaudeMax === true ? 'max' : a.hasClaudePro === true ? 'pro' : undefined,
    };
    for (const [k, v] of Object.entries(optional)) {
      if (v !== undefined) (info as unknown as Record<string, unknown>)[k] = v;
    }
    return info;
  });
}

/** Files TeamClaude keeps next to its config that hold credentials or session state. */
export function credentialFiles(configPath: string): string[] {
  const dir = dirname(configPath);
  if (!existsSync(dir)) return [];
  const stem = basename(configPath).replace(/\.json$/, '');
  return readdirSync(dir)
    .filter((f) => f === basename(configPath) || (f.startsWith(`${stem}.`) && f.endsWith('.json')))
    .map((f) => join(dir, f));
}

export interface PermissionFix {
  path: string;
  from: number;
  to: number;
}

/**
 * Make the TeamClaude directory 0700 and its credential files 0600.
 * Returns what was changed so the caller can tell the user.
 */
export function enforcePermissions(configPath: string): PermissionFix[] {
  const fixes: PermissionFix[] = [];
  const fix = (path: string, want: number) => {
    if (!existsSync(path)) return;
    const mode = statSync(path).mode & 0o777;
    if (mode !== want) {
      chmodSync(path, want);
      fixes.push({ path, from: mode, to: want });
    }
  };
  fix(dirname(configPath), 0o700);
  for (const f of credentialFiles(configPath)) fix(f, 0o600);
  return fixes;
}

export interface Snapshot {
  path: string;
  accounts: number;
}

/**
 * Write non-secret state to ~/.csr/backups before a change, so what was there
 * can be read back. Keeps the newest `keep` snapshots of the same kind.
 */
export function writeSnapshot(
  backupsDir: string,
  kind: 'accounts' | 'settings',
  action: string,
  data: Record<string, unknown>,
  keep = 20,
  now: Date = new Date(),
): string {
  mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const safeAction = action.replace(/[^a-z0-9-]/gi, '_');
  const path = join(backupsDir, `${kind}-${stamp}-${safeAction}.json`);
  writeFileSync(
    path,
    `${JSON.stringify({ takenAt: now.toISOString(), before: action, ...data }, null, 2)}\n`,
    {
      mode: 0o600,
    },
  );
  const old = readdirSync(backupsDir)
    .filter((f) => f.startsWith(`${kind}-`) && f.endsWith('.json'))
    .sort();
  for (const f of old.slice(0, Math.max(0, old.length - keep))) rmSync(join(backupsDir, f), { force: true });
  return path;
}

/** Snapshot the pool's metadata (no tokens) before an account change. */
export function snapshotAccounts(
  backupsDir: string,
  action: string,
  accounts: AccountInfo[],
  keep = 20,
  now: Date = new Date(),
): Snapshot {
  const path = writeSnapshot(backupsDir, 'accounts', action, { accounts }, keep, now);
  return { path, accounts: accounts.length };
}
