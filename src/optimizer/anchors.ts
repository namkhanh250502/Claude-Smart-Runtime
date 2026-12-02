import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { redactString } from '../logging/redact.js';

/**
 * Anchors: the facts of a session that a compaction summary tends to lose,
 * pulled deterministically from Claude Code's transcript (Hermes' fallback
 * extractor, RESEARCH §6). They are fed to the summary (PreCompact) and put
 * back into the context after it (SessionStart source=compact).
 *
 * The transcript format is Claude Code's internal one: every field is read
 * defensively and a line that does not parse is skipped.
 */

export interface Anchors {
  userRequests: string[];
  filesChanged: string[];
  filesRead: string[];
  errors: string[];
  /**
   * Without `since`: the conversation's size after its newest reply — what that
   * request sent (input + cache read + cache write) plus the reply itself (output).
   * With `since`: what the first request after that time sent (no output), i.e.
   * the context right after a compaction.
   */
  lastContextTokens: number | null;
}

/** Read at most the last `maxBytes` of a file, starting at a line boundary. */
export function readTail(path: string, maxBytes = 4 * 1024 * 1024): string {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString('utf8');
    if (start === 0) return text;
    const nl = text.indexOf('\n');
    return nl === -1 ? '' : text.slice(nl + 1);
  } finally {
    closeSync(fd);
  }
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

function oneLine(s: string, max: number): string {
  const flat = redactString(s).replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function pushUnique(list: string[], v: string): void {
  const i = list.indexOf(v);
  if (i !== -1) list.splice(i, 1);
  list.push(v);
}

/** Text the user typed, or null for tool results, command wrappers and injected context. */
function userText(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const parts = content
    .filter((b): b is Json => isObj(b) && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string);
  return parts.length ? parts.join('\n') : null;
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((b): b is Json => isObj(b) && typeof b.text === 'string')
      .map((b) => b.text as string)
      .join('\n');
  }
  return '';
}

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

export interface ExtractOptions {
  /**
   * Measure the first reply newer than this (ms) instead of the newest one:
   * the context size right after a compaction.
   */
  since?: number;
  maxRequests?: number;
  maxFiles?: number;
  maxErrors?: number;
}

export function extractAnchors(jsonl: string, opts: ExtractOptions = {}): Anchors {
  const a: Anchors = {
    userRequests: [],
    filesChanged: [],
    filesRead: [],
    errors: [],
    lastContextTokens: null,
  };
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObj(entry) || !isObj(entry.message)) continue;
    const msg = entry.message;

    if (entry.type === 'user' && !entry.isMeta && !entry.isCompactSummary) {
      const text = userText(msg.content);
      // Slash commands and hook output arrive wrapped in tags; they are not requests.
      if (text && !/^\s*</.test(text)) a.userRequests.push(oneLine(text, 300));
      if (Array.isArray(msg.content)) {
        for (const b of msg.content) {
          if (isObj(b) && b.type === 'tool_result' && b.is_error === true) {
            const first = resultText(b.content)
              .split('\n')
              .find((l) => l.trim());
            if (first) a.errors.push(oneLine(first, 200));
          }
        }
      }
    }

    if (entry.type === 'assistant') {
      if (Array.isArray(msg.content)) {
        for (const b of msg.content) {
          if (!isObj(b) || b.type !== 'tool_use' || !isObj(b.input)) continue;
          const name = String(b.name ?? '');
          const path = b.input.file_path ?? b.input.notebook_path;
          if (typeof path !== 'string') continue;
          if (WRITE_TOOLS.has(name)) pushUnique(a.filesChanged, path);
          else if (name === 'Read') pushUnique(a.filesRead, path);
        }
      }
      const at = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : NaN;
      const counts =
        opts.since === undefined || (a.lastContextTokens === null && Number.isFinite(at) && at > opts.since);
      if (isObj(msg.usage) && counts) {
        const u = msg.usage;
        const n = (k: string) => (typeof u[k] === 'number' ? (u[k] as number) : 0);
        const sent = n('input_tokens') + n('cache_read_input_tokens') + n('cache_creation_input_tokens');
        if (sent > 0) a.lastContextTokens = opts.since === undefined ? sent + n('output_tokens') : sent;
      }
    }
  }
  a.userRequests = a.userRequests.slice(-(opts.maxRequests ?? 6));
  a.filesChanged = a.filesChanged.slice(-(opts.maxFiles ?? 25));
  a.filesRead = a.filesRead.filter((f) => !a.filesChanged.includes(f)).slice(-(opts.maxFiles ?? 25));
  a.errors = a.errors.slice(-(opts.maxErrors ?? 5));
  return a;
}

/** Markdown for the summary and for re-injection, within `maxChars` (whole lines are dropped, oldest first). */
export function formatAnchors(a: Anchors, maxChars: number): string {
  const sections: [string, string[]][] = [
    ['Recent user requests (oldest first)', a.userRequests],
    ['Files changed in this session', a.filesChanged],
    ['Files read', a.filesRead],
    ['Recent tool errors', a.errors],
  ];
  const render = (secs: [string, string[]][]) =>
    secs
      .filter(([, items]) => items.length)
      .map(([title, items]) => `### ${title}\n${items.map((i) => `- ${i}`).join('\n')}`)
      .join('\n\n');
  // Trim the least important first: files read, then older requests, changed files, errors.
  const work = sections.map(([t, items]) => [t, [...items]] as [string, string[]]);
  const order = [2, 0, 1, 3];
  let text = render(work);
  for (const idx of order) {
    while (text.length > maxChars && work[idx]![1].length) {
      work[idx]![1].shift();
      text = render(work);
    }
  }
  return text.length > maxChars ? text.slice(0, maxChars) : text;
}
