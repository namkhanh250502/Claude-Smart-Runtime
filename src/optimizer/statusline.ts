/**
 * `csr statusline`: one line for Claude Code's status bar, from the JSON it
 * passes on stdin (RESEARCH §3: model, context_window.used_percentage,
 * rate_limits.five_hour/seven_day.used_percentage — the latter only on
 * subscription plans and after the first reply). Missing fields are left out,
 * never guessed.
 */
type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Json) : undefined;
const pct = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function renderStatusLine(input: unknown, suggestPct: number): string {
  const i = obj(input) ?? {};
  const parts: string[] = [];
  const model = obj(i.model);
  const name = model?.display_name ?? model?.id;
  if (typeof name === 'string' && name) parts.push(name.replace(/[\r\n]/g, ' '));

  const used = pct(obj(i.context_window)?.used_percentage);
  if (used !== null) {
    const p = Math.round(used);
    parts.push(p >= suggestPct ? `ctx ${p}% · /compact suggested` : `ctx ${p}%`);
  }

  const limits = obj(i.rate_limits);
  const five = pct(obj(limits?.five_hour)?.used_percentage);
  const seven = pct(obj(limits?.seven_day)?.used_percentage);
  const quota = [
    five !== null ? `5h ${Math.round(five)}%` : '',
    seven !== null ? `7d ${Math.round(seven)}%` : '',
  ]
    .filter(Boolean)
    .join(' ');
  if (quota) parts.push(quota);
  return parts.length ? `csr · ${parts.join(' · ')}` : 'csr';
}
