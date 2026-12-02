import { readFileSync } from 'node:fs';

/**
 * Instructions the PreCompact hook prints: Claude Code appends them to its own
 * summary prompt ("Additional Instructions", verified on 2.1.334). The
 * sections follow Hermes' compressor template (RESEARCH §6): what tends to be
 * lost in a summary is the exact constraints, the decisions and why, and
 * which files were touched.
 */
export const DEFAULT_TEMPLATE = `Structure the summary with these sections, and keep each one short and concrete:
1. Task snapshot — what the user is trying to achieve, in one or two sentences.
2. Constraints — rules and requirements the user stated, quoted verbatim.
3. Completed actions — what was done, as "[tool] target: result".
4. Active state — branch, running processes, what is half-done right now.
5. Blocked / open questions — anything waiting on the user or failing.
6. Key decisions — each decision and the reason for it.
7. Errors and fixes — errors met and how each was resolved (or not yet).
8. Relevant files — paths created, changed or important to read, with one line each.
9. Critical context — values, ids, commands or facts that must not be lost.
10. Unverified hypotheses — guesses not yet confirmed, marked as such.`;

/** Claude Code caps PreCompact output used as instructions at 10,000 characters. */
export const PRECOMPACT_MAX_CHARS = 10_000;

/** `default`, or a path to the user's own template. Unreadable ⇒ the default (fail-open). */
export function loadTemplate(nameOrPath: string | undefined): string {
  if (!nameOrPath || nameOrPath === 'default') return DEFAULT_TEMPLATE;
  try {
    const text = readFileSync(nameOrPath, 'utf8').trim();
    return text || DEFAULT_TEMPLATE;
  } catch {
    return DEFAULT_TEMPLATE;
  }
}

export function cap(text: string, max: number): string {
  if (text.length <= max) return text;
  const marker = '\n…(trimmed by csr)';
  return text.slice(0, Math.max(0, max - marker.length)) + marker;
}

/** What PreCompact prints: the template, then the anchors csr gathered, within Claude Code's limit. */
export function preCompactInstructions(template: string, anchors: string): string {
  const head = cap(template, PRECOMPACT_MAX_CHARS);
  if (!anchors.trim()) return head;
  const intro =
    '\n\nFacts csr collected from this session (keep the ones still relevant in the summary, ' +
    'especially user requests and changed files):\n';
  return head + cap(intro + anchors, PRECOMPACT_MAX_CHARS - head.length);
}
