import { createHash } from 'node:crypto';
import type { Db } from '../store/db.js';

/**
 * Side-effect ledger (ARCHITECTURE §3.4): which tool calls a session already
 * ran, to notice a repeat — e.g. a command re-issued after a retry or a
 * resume. Only a hash of the input is kept; the input itself (a command line,
 * file content) may hold secrets and is never stored. Detection only: nothing
 * is replayed or blocked.
 */

/** JSON with object keys sorted, so the same input always hashes the same. */
export function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .filter((k) => o[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/**
 * Fields that describe a call without changing what it does (Bash's
 * human-readable `description`, timeouts): left out so two runs of the same
 * command count as the same.
 */
const IGNORED_FIELDS: Record<string, string[]> = {
  Bash: ['description', 'timeout', 'run_in_background'],
};

export function hashToolInput(tool: string, input: unknown): string {
  let value = input;
  const ignored = IGNORED_FIELDS[tool];
  if (ignored && input && typeof input === 'object' && !Array.isArray(input)) {
    value = Object.fromEntries(Object.entries(input).filter(([k]) => !ignored.includes(k)));
  }
  return createHash('sha256')
    .update(`${tool}\0${stableStringify(value)}`)
    .digest('hex');
}

/** Tools whose repeat is worth a warning: they act outside the conversation. */
export const DEFAULT_WATCHED_TOOLS = /^(Bash|Write|Edit|MultiEdit|NotebookEdit|mcp__.+)$/;

export interface LedgerEntry {
  tool: string;
  toolUseId: string | null;
  at: number;
}

export class ToolLedger {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  record(sessionId: string, tool: string, input: unknown, toolUseId?: string | null): void {
    this.db
      .prepare(
        'INSERT INTO tool_ledger (claude_session_id, tool_use_id, tool, input_hash, at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(sessionId, toolUseId ?? null, tool, hashToolInput(tool, input), this.now());
  }

  /** Earlier successful runs of the same call in this session within `windowMs`. */
  previous(sessionId: string, tool: string, input: unknown, windowMs: number): LedgerEntry[] {
    const rows = this.db
      .prepare(
        `SELECT tool, tool_use_id, at FROM tool_ledger
         WHERE claude_session_id = ? AND tool = ? AND input_hash = ? AND at >= ? ORDER BY at`,
      )
      .all(sessionId, tool, hashToolInput(tool, input), this.now() - windowMs) as {
      tool: string;
      tool_use_id: string | null;
      at: number;
    }[];
    return rows.map((r) => ({ tool: r.tool, toolUseId: r.tool_use_id, at: r.at }));
  }

  count(sessionId: string): number {
    return (
      this.db.prepare('SELECT COUNT(*) AS n FROM tool_ledger WHERE claude_session_id = ?').get(sessionId) as {
        n: number;
      }
    ).n;
  }
}
