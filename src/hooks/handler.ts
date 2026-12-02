import {
  measureAfterCompact,
  onPostCompact,
  onPreCompact,
  readAdvisory,
  recordRead,
  reinjectAnchors,
  type OptimizerDeps,
  type OptimizerInput,
} from '../optimizer/hooks.js';
import { promptHint, type HintOptions } from '../router/hints.js';
import type { ToolLedger } from '../session/ledger.js';
import { DEFAULT_WATCHED_TOOLS } from '../session/ledger.js';
import type { SessionRegistry } from '../session/registry.js';
import { findTranscript } from '../session/transcript.js';
import type { UsageStore } from '../usage/tracker.js';
import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';

/** Claude Code hook events CSR registers, by the name `csr hook <name>` takes. */
export const HOOK_EVENTS = {
  'session-start': 'SessionStart',
  stop: 'Stop',
  'session-end': 'SessionEnd',
  'pre-tool-use': 'PreToolUse',
  'post-tool-use': 'PostToolUse',
  'user-prompt-submit': 'UserPromptSubmit',
  'pre-compact': 'PreCompact',
  'post-compact': 'PostCompact',
} as const;
export type HookName = keyof typeof HOOK_EVENTS;

/** The fields CSR reads from a hook's stdin JSON. Everything else is ignored. */
export interface HookInput {
  session_id?: string;
  cwd?: string;
  hook_event_name?: string;
  source?: string;
  reason?: string;
  tool_name?: string;
  tool_input?: unknown;
  tool_use_id?: string;
  prompt?: string;
  transcript_path?: string;
  /** PreCompact/PostCompact: manual or auto. */
  trigger?: string;
  /** PostCompact: the summary Claude Code produced. */
  compact_summary?: string;
}

export interface HookDeps {
  registry: SessionRegistry;
  ledger: ToolLedger;
  /** CSR_SESSION_ID from the environment csr gave claude: ties the hook to its csr session. */
  csrSessionId?: string;
  /** How far back a repeated call counts (ms). */
  repeatWindowMs: number;
  /** routing.perPromptHints: what the user-prompt-submit hook compares against. */
  promptHints?: HintOptions;
  /** Usage tracker (Phase 7): Stop and SessionEnd read new replies' token counts from the transcript. */
  usage?: UsageStore;
  /** Context optimizer (Phase 6): compaction anchors and the large-Read advisory. */
  optimizer?: OptimizerDeps;
  now?: () => number;
}

export interface HookResult {
  /** JSON for Claude Code on stdout, or empty. */
  stdout: string;
  note?: string;
}

function minutesAgo(at: number, now: number): string {
  const m = Math.max(0, Math.round((now - at) / 60_000));
  return m === 0 ? 'less than a minute ago' : m === 1 ? '1 minute ago' : `${m} minutes ago`;
}

export function repeatWarning(tool: string, count: number, lastAt: number, now: number): string {
  return (
    `csr: this exact ${tool} call already ran successfully ${count === 1 ? 'once' : `${count} times`} ` +
    `in this session (last ${minutesAgo(lastAt, now)}). If you are retrying after an error or a resume, ` +
    `check the earlier result first: running it again may repeat its side effects.`
  );
}

/** Read the transcript's new replies into usage_events. Returns how many were added. */
function ingestUsage(input: HookInput, deps: HookDeps): number {
  const sid = input.session_id;
  if (!deps.usage || !sid) return 0;
  const path =
    input.transcript_path && isAbsolute(input.transcript_path) && existsSync(input.transcript_path)
      ? input.transcript_path
      : input.cwd
        ? findTranscript(sid, input.cwd)
        : null;
  return path ? deps.usage.ingestSession(path, sid, deps.csrSessionId ?? null) : 0;
}

/**
 * Handle one hook call. Never throws for bad input: a hook must not break
 * Claude Code (fail-open), so unknown or partial input yields no output.
 */
export function handleHook(name: HookName, input: HookInput, deps: HookDeps): HookResult {
  const now = (deps.now ?? Date.now)();
  const sid = input.session_id;
  if (!sid) return { stdout: '', note: 'no session_id' };
  const { registry, ledger } = deps;
  const csrId = deps.csrSessionId;
  const opt = deps.optimizer;
  const optIn: OptimizerInput = {
    sessionId: sid,
    csrId,
    cwd: input.cwd,
    transcriptPath: input.transcript_path,
  };

  switch (name) {
    case 'session-start': {
      // After /clear Claude Code starts a new session id inside the same csr run.
      const s = csrId ? registry.get(csrId) : null;
      if (s) registry.touch(s.claudeSessionId, { csrId, newClaudeSessionId: sid });
      else registry.touch(sid);
      const note = `start (${input.source ?? '?'})`;
      const context = opt && input.source === 'compact' ? reinjectAnchors(optIn, opt) : null;
      if (!context) return { stdout: '', note };
      return {
        stdout: JSON.stringify({
          hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context },
        }),
        note: `${note}, anchors re-injected`,
      };
    }
    case 'stop': {
      registry.touch(sid, { turn: true, ...(csrId ? { csrId } : {}) });
      const read = ingestUsage(input, deps);
      const after = opt ? measureAfterCompact(optIn, opt) : null;
      const notes = [read ? `usage +${read}` : '', after === null ? '' : `tokens after compact: ${after}`];
      const note = notes.filter(Boolean).join(', ');
      return note ? { stdout: '', note } : { stdout: '' };
    }
    case 'pre-compact': {
      if (!opt) return { stdout: '' };
      return {
        stdout: onPreCompact(optIn, input.trigger, opt),
        note: `pre-compact (${input.trigger ?? '?'})`,
      };
    }
    case 'post-compact':
      if (opt) onPostCompact(sid, input.compact_summary, opt);
      return { stdout: '' };
    case 'session-end': {
      registry.touch(sid, { endReason: input.reason ?? 'other', ...(csrId ? { csrId } : {}) });
      const read = ingestUsage(input, deps);
      return read ? { stdout: '', note: `usage +${read}` } : { stdout: '' };
    }
    case 'post-tool-use': {
      const tool = input.tool_name;
      if (tool === 'Read') {
        const recorded = opt ? recordRead(optIn, input.tool_input, opt) : false;
        return recorded ? { stdout: '', note: 'large read' } : { stdout: '' };
      }
      if (!tool || !DEFAULT_WATCHED_TOOLS.test(tool)) return { stdout: '' };
      ledger.record(sid, tool, input.tool_input, input.tool_use_id ?? null);
      return { stdout: '' };
    }
    case 'user-prompt-submit': {
      if (!deps.promptHints || typeof input.prompt !== 'string') return { stdout: '' };
      const hint = promptHint(input.prompt, deps.promptHints);
      if (!hint) return { stdout: '' };
      return {
        stdout: JSON.stringify({
          hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: hint },
        }),
        note: 'route hint',
      };
    }
    case 'pre-tool-use': {
      const tool = input.tool_name;
      if (tool === 'Read') {
        const advice = opt ? readAdvisory(optIn, input.tool_input, opt) : null;
        if (!advice) return { stdout: '' };
        return {
          stdout: JSON.stringify({
            hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: advice },
          }),
          note: 'large re-read',
        };
      }
      if (!tool || !DEFAULT_WATCHED_TOOLS.test(tool)) return { stdout: '' };
      const prev = ledger.previous(sid, tool, input.tool_input, deps.repeatWindowMs);
      if (prev.length === 0) return { stdout: '' };
      // Advice to the model only: no permission decision, so the call is neither blocked nor asked about.
      return {
        stdout: JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            additionalContext: repeatWarning(tool, prev.length, prev.at(-1)!.at, now),
          },
        }),
        note: `repeat x${prev.length}`,
      };
    }
  }
}
