import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { findTranscript } from '../session/transcript.js';
import { extractAnchors, formatAnchors, readTail } from './anchors.js';
import type { CompactLog, ReadLog } from './logs.js';
import { cap, loadTemplate, preCompactInstructions } from './template.js';

/** What the context-optimizer hooks need; given only when csr registered them. */
export interface OptimizerDeps {
  sessionsDir: string;
  compactLog: CompactLog;
  readLog: ReadLog;
  /** context.preCompactTemplate, already resolved to `default` or an absolute path. */
  template?: string | undefined;
  anchorsMaxChars: number;
  /** context.largeReadAdvisoryKB; 0 = off. */
  readAdvisoryKB: number;
}

export interface OptimizerInput {
  sessionId: string;
  csrId?: string | undefined;
  cwd?: string | undefined;
  transcriptPath?: string | undefined;
}

const SAFE_ID = /^[A-Za-z0-9-]+$/;

/** ~/.csr/sessions/<csrId or claude-<sid>>/anchors.md, or null for an id unsafe as a folder name. */
export function anchorsPath(sessionsDir: string, csrId: string | undefined, sid: string): string | null {
  const id = csrId && SAFE_ID.test(csrId) ? csrId : SAFE_ID.test(sid) ? `claude-${sid}` : null;
  return id ? join(sessionsDir, id, 'anchors.md') : null;
}

function transcriptText(input: OptimizerInput): string | null {
  const p =
    input.transcriptPath && isAbsolute(input.transcriptPath) && existsSync(input.transcriptPath)
      ? input.transcriptPath
      : input.cwd
        ? findTranscript(input.sessionId, input.cwd)
        : null;
  return p ? readTail(p) : null;
}

/**
 * PreCompact: collect anchors from the transcript, keep them for after the
 * compaction, log the event, and return the summary instructions (plain text
 * on stdout, which Claude Code adds to its summary prompt).
 */
export function onPreCompact(
  input: OptimizerInput,
  trigger: string | undefined,
  deps: OptimizerDeps,
): string {
  const text = transcriptText(input);
  const anchors = text ? extractAnchors(text) : null;
  const md = anchors ? formatAnchors(anchors, deps.anchorsMaxChars) : '';
  const path = anchorsPath(deps.sessionsDir, input.csrId, input.sessionId);
  if (path && md) {
    mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
    writeFileSync(path, `${md}\n`, { mode: 0o600 });
  }
  deps.compactLog.start({
    csrId: input.csrId,
    claudeSessionId: input.sessionId,
    trigger,
    anchorsChars: md.length,
    tokensBefore: anchors?.lastContextTokens ?? null,
  });
  return preCompactInstructions(loadTemplate(deps.template), md);
}

export function onPostCompact(sessionId: string, summary: unknown, deps: OptimizerDeps): void {
  deps.compactLog.finish(sessionId, typeof summary === 'string' ? summary.length : 0);
}

/** SessionStart after a compaction: the anchors go back into the context. */
export function reinjectAnchors(input: OptimizerInput, deps: OptimizerDeps): string | null {
  // After a manual /compact, Claude Code keeps the PreCompact output (which
  // holds the anchors) in the context as <local-command-stdout> (verified on
  // 2.1.334, e2e): injecting them again would only repeat them.
  const last = deps.compactLog.list({ claudeSessionId: input.sessionId, limit: 1 })[0];
  if (last?.trigger === 'manual') return null;
  const path = anchorsPath(deps.sessionsDir, input.csrId, input.sessionId);
  if (!path || !existsSync(path)) return null;
  const md = readFileSync(path, 'utf8').trim();
  if (!md) return null;
  return cap(
    'csr: facts recorded from this session just before it was compacted ' +
      '(the summary above may have dropped some of them):\n\n' +
      md,
    deps.anchorsMaxChars + 200,
  );
}

/** Stop: fill tokens_after of a compaction still waiting for it, from the first reply after it. */
export function measureAfterCompact(input: OptimizerInput, deps: OptimizerDeps): number | null {
  const pending = deps.compactLog.pending(input.sessionId, 'tokens_after');
  if (!pending) return null;
  const text = transcriptText(input);
  if (!text) return null;
  const tokens = extractAnchors(text, { since: pending.at }).lastContextTokens;
  if (tokens === null) return null;
  deps.compactLog.setTokensAfter(pending.id, tokens);
  return tokens;
}

interface WholeRead {
  path: string;
  mtimeMs: number;
  size: number;
}

/** A Read of a whole file (no offset/limit) at least `minKB` big, or null. */
function largeWholeRead(toolInput: unknown, cwd: string | undefined, minKB: number): WholeRead | null {
  if (minKB <= 0 || typeof toolInput !== 'object' || toolInput === null) return null;
  const i = toolInput as Record<string, unknown>;
  if (typeof i.file_path !== 'string' || i.offset !== undefined || i.limit !== undefined) return null;
  const path = isAbsolute(i.file_path) ? i.file_path : resolve(cwd ?? '.', i.file_path);
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size < minKB * 1024) return null;
    return { path, mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

/** The last compaction of the session: reads before it are no longer in the context. */
function lastCompactAt(sessionId: string, deps: OptimizerDeps): number {
  return deps.compactLog.list({ claudeSessionId: sessionId, limit: 1 })[0]?.at ?? 0;
}

/** PreToolUse(Read): advice when the same unchanged large file was already read whole. */
export function readAdvisory(input: OptimizerInput, toolInput: unknown, deps: OptimizerDeps): string | null {
  const r = largeWholeRead(toolInput, input.cwd, deps.readAdvisoryKB);
  if (!r) return null;
  const n = deps.readLog.timesRead(input.sessionId, r.path, r.mtimeMs, lastCompactAt(input.sessionId, deps));
  if (n === 0) return null;
  return (
    `csr: this file (${Math.round(r.size / 1024)} KB) is unchanged since you read it in full ` +
    `${n === 1 ? 'earlier' : `${n} times`} in this session. If its content is still in your context, ` +
    `use that; otherwise read only the part you need with offset/limit, or Grep for it.`
  );
}

export function recordRead(input: OptimizerInput, toolInput: unknown, deps: OptimizerDeps): boolean {
  const r = largeWholeRead(toolInput, input.cwd, deps.readAdvisoryKB);
  if (!r) return false;
  deps.readLog.record(input.sessionId, r.path, r.mtimeMs, r.size);
  return true;
}
