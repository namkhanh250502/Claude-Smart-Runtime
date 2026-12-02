import type { AccountChange, AccountRow } from './manager.js';

const pct = (v: number | null | undefined): string => (v == null ? '—' : `${Math.round(v * 100)}%`);

function state(a: AccountRow): string {
  if (a.disabled) return 'disabled';
  if (a.cordoned) return 'cordoned';
  if (a.live?.unavailable) return `unavailable`;
  return a.live?.status ?? 'enabled';
}

function plan(a: AccountRow): string {
  if (a.type === 'api') return 'api-key';
  if (a.provider !== 'anthropic') return a.provider;
  return a.tier ?? (a.longLived ? 'long-lived' : '—');
}

/** Table for `csr accounts list`. Quota columns show `—` while the proxy is down or has no reading yet. */
export function formatAccountTable(rows: AccountRow[], proxyRunning: boolean): string {
  if (rows.length === 0) return 'No accounts in the pool. Add one with: csr accounts add';
  const header = ['NAME', 'PLAN', 'PRIO', 'STATE', '5H', '7D', 'SESSIONS'];
  const body = rows.map((a) => [
    a.name,
    plan(a),
    String(a.priority),
    state(a),
    pct(a.live?.quota?.unified5h),
    pct(a.live?.quota?.unified7d),
    a.live?.sessions == null ? '—' : String(a.live.sessions),
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...body.map((r) => r[i]!.length)));
  const line = (cells: string[]) =>
    cells
      .map((c, i) => c.padEnd(widths[i]!))
      .join('  ')
      .trimEnd();
  const out = [line(header), ...body.map(line)];
  const reasons = rows.filter((a) => a.live?.errorReason || a.live?.unavailable);
  for (const a of reasons) out.push(`  ${a.name}: ${a.live?.errorReason ?? a.live?.unavailable}`);
  for (const a of rows.filter((r) => r.live?.status === 'error')) {
    out.push(`  ${a.name} needs a new sign-in: csr accounts relogin ${a.name}`);
  }
  if (!proxyRunning)
    out.push('', 'proxy not running: live status and quota appear once it is (csr proxy start).');
  return out.join('\n');
}

/** Lines describing what an account change did, beyond TeamClaude's own output. */
export function describeChange(change: AccountChange): string[] {
  const lines: string[] = [];
  const beforeNames = new Set(change.before.map((a) => a.name));
  const afterNames = new Set(change.after.map((a) => a.name));
  const added = change.after.filter((a) => !beforeNames.has(a.name)).map((a) => a.name);
  const removed = change.before.filter((a) => !afterNames.has(a.name)).map((a) => a.name);
  if (added.length) lines.push(`added: ${added.join(', ')}`);
  if (removed.length) lines.push(`removed: ${removed.join(', ')}`);
  for (const f of change.permissionFixes) {
    lines.push(`fixed permissions: ${f.path} ${f.from.toString(8)} → ${f.to.toString(8)}`);
  }
  if (change.snapshot) lines.push(`metadata snapshot (no tokens): ${change.snapshot.path}`);
  lines.push(`pool: ${change.after.length} account(s)`);
  return lines;
}
