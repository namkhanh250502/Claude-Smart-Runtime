import { z } from 'zod';

/**
 * GET /teamclaude/quota, the parts CSR shows. Unknown fields are ignored and
 * missing ones stay null (shown as `—`): nothing is inferred.
 */
const windowSchema = z
  .object({
    utilization: z.number().nullable().optional(),
    remaining: z.number().nullable().optional(),
    resetAt: z.number().nullable().optional(),
  })
  .passthrough()
  .nullable()
  .optional();

const bucketsSchema = z
  .object({
    fiveHour: windowSchema,
    weeklyShared: windowSchema,
    weeklySonnet: windowSchema,
    weeklyFable: windowSchema,
  })
  .passthrough();

export const quotaSchema = z
  .object({
    accounts: z
      .array(
        z
          .object({
            name: z.string(),
            status: z.string().nullable().optional(),
            disabled: z.boolean().optional(),
            buckets: bucketsSchema.nullable().optional(),
          })
          .passthrough(),
      )
      .default([]),
    aggregate: bucketsSchema.nullable().optional(),
  })
  .passthrough();

export type QuotaSummary = z.infer<typeof quotaSchema>;

export interface Window {
  usedPct: number | null;
  resetsAt: number | null;
}

export interface QuotaRow {
  name: string;
  status: string | null;
  fiveHour: Window;
  sevenDay: Window;
  sevenDaySonnet: Window;
}

const toWindow = (w: z.infer<typeof windowSchema>): Window => ({
  usedPct: w?.utilization ?? null,
  resetsAt: w?.resetAt ?? null,
});

export function quotaRows(q: QuotaSummary): { accounts: QuotaRow[]; pool: QuotaRow | null } {
  const accounts = q.accounts.map((a) => ({
    name: a.name,
    status: a.disabled ? 'disabled' : (a.status ?? null),
    fiveHour: toWindow(a.buckets?.fiveHour),
    sevenDay: toWindow(a.buckets?.weeklyShared),
    sevenDaySonnet: toWindow(a.buckets?.weeklySonnet),
  }));
  const agg = q.aggregate;
  const pool =
    agg && (agg.fiveHour || agg.weeklyShared)
      ? {
          name: '(pool)',
          status: null,
          fiveHour: toWindow(agg.fiveHour),
          sevenDay: toWindow(agg.weeklyShared),
          sevenDaySonnet: toWindow(agg.weeklySonnet),
        }
      : null;
  return { accounts, pool };
}

const pct = (v: number | null) => (v == null ? '—' : `${Math.round(v * 100)}%`);

/** "in 2h05m" / "in 3d4h" until an epoch-ms reset, or `—`. */
export function untilReset(resetsAt: number | null, now: number = Date.now()): string {
  if (resetsAt == null) return '—';
  const ms = resetsAt - now;
  if (ms <= 0) return 'now';
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h}h${String(min % 60).padStart(2, '0')}m`;
  return `${Math.floor(h / 24)}d${h % 24}h`;
}

export function formatQuotaTable(
  data: { accounts: QuotaRow[]; pool: QuotaRow | null },
  now: number = Date.now(),
): string {
  if (data.accounts.length === 0) return 'No accounts in the pool.';
  const header = ['ACCOUNT', 'STATE', '5H', 'RESET', '7D', 'RESET', '7D SONNET'];
  const rows = [...data.accounts, ...(data.pool ? [data.pool] : [])].map((r) => [
    r.name,
    r.status ?? '—',
    pct(r.fiveHour.usedPct),
    untilReset(r.fiveHour.resetsAt, now),
    pct(r.sevenDay.usedPct),
    untilReset(r.sevenDay.resetsAt, now),
    pct(r.sevenDaySonnet.usedPct),
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  return [header, ...rows]
    .map((cells) =>
      cells
        .map((c, i) => c.padEnd(widths[i]!))
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
}
