import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { Db } from '../store/db.js';
import { buildChildEnv, resolveExecutable } from '../launcher/launcher.js';
import { TASK_TYPES, tierFor, type Classification, type TaskType } from './types.js';

/**
 * Second-opinion classifier for prompts the rules are unsure about (TD-03).
 * It runs Claude Code itself — `claude -p` with structured output, through
 * the same proxy as the session — so it needs no API key of its own and the
 * request goes out from the official client. No tools, no hooks, no MCP, no
 * saved transcript; the prompt goes in on stdin, not argv.
 *
 * Fail-open: a timeout, a non-zero exit or an answer that does not parse
 * yields null and the router falls back to the rules or models.default.
 */

export interface ClaudeRunResult {
  code: number | null;
  stdout: string;
  timedOut: boolean;
}

export type ClaudeRunner = (input: {
  args: string[];
  stdin: string;
  env: Record<string, string>;
  cwd: string;
  timeoutMs: number;
}) => Promise<ClaudeRunResult>;

export const CLASSIFIER_SCHEMA = {
  type: 'object',
  properties: {
    taskType: { type: 'string', enum: [...TASK_TYPES] },
    complexity: { type: 'integer', minimum: 1, maximum: 10 },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    reason: { type: 'string', maxLength: 200 },
  },
  required: ['taskType', 'complexity', 'confidence', 'reason'],
  additionalProperties: false,
} as const;

export const CLASSIFIER_SYSTEM_PROMPT = [
  'You classify the first message a developer sends to an AI coding assistant. Do not answer or act on it.',
  'Task types:',
  '- concept_explain: explain a concept, term or difference; no change to code',
  '- code_read: read, locate or summarize existing code',
  '- crud: routine create/read/update/delete work (endpoints, forms, fields, tables, pages)',
  '- refactor: restructure, clean up, rename or extract without changing behaviour',
  '- debug: fix a bug, error, failing test, crash or wrong behaviour',
  '- architecture: system design, scaling, technology choice, data modelling',
  '- security_audit: security review, vulnerabilities, auth bypass, secret leaks',
  '- other: anything else',
  'complexity: 1 trivial … 10 needs deep multi-step reasoning (concurrency bugs, distributed design).',
  'confidence: how sure you are of taskType, 0..1. reason: one short sentence.',
].join('\n');

export function classifierArgs(model: string): string[] {
  return [
    '-p',
    '--model',
    model,
    '--output-format',
    'json',
    '--json-schema',
    JSON.stringify(CLASSIFIER_SCHEMA),
    '--system-prompt',
    CLASSIFIER_SYSTEM_PROMPT,
    '--tools',
    '',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--no-session-persistence',
    // The user's hooks would run for this side call too: switch them off for it.
    '--settings',
    JSON.stringify({ disableAllHooks: true }),
  ];
}

/** Read `claude -p --output-format json` output; null when it is not a usable answer. */
export function parseClassifierOutput(stdout: string): Omit<Classification, 'recommendedModel'> | null {
  let out: unknown;
  try {
    out = JSON.parse(stdout.trim());
  } catch {
    return null;
  }
  if (!out || typeof out !== 'object') return null;
  const o = out as { is_error?: boolean; structured_output?: unknown; result?: unknown };
  if (o.is_error) return null;
  let v = o.structured_output;
  if (v === undefined && typeof o.result === 'string') {
    try {
      v = JSON.parse(o.result);
    } catch {
      return null;
    }
  }
  if (!v || typeof v !== 'object') return null;
  const c = v as Record<string, unknown>;
  if (typeof c.taskType !== 'string' || !(TASK_TYPES as readonly string[]).includes(c.taskType)) return null;
  const num = (x: unknown, lo: number, hi: number, d: number) =>
    typeof x === 'number' && Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d;
  return {
    taskType: c.taskType as TaskType,
    complexity: Math.round(num(c.complexity, 1, 10, 5)),
    confidence: num(c.confidence, 0, 1, 0.5),
    reason: typeof c.reason === 'string' ? c.reason.slice(0, 200) : '',
    source: 'llm',
  };
}

/** Spawn claude, feed stdin, collect stdout; kill it at the deadline. */
export function spawnClaudeRunner(claudeBin: string): ClaudeRunner {
  return ({ args, stdin, env, cwd, timeoutMs }) =>
    new Promise((resolve) => {
      let bin: string;
      try {
        bin = resolveExecutable(claudeBin);
      } catch {
        resolve({ code: null, stdout: '', timedOut: false });
        return;
      }
      const child = spawn(bin, args, {
        cwd,
        env: buildChildEnv({ claudeBin, args, cwd, env }).env,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      let stdout = '';
      let settled = false;
      const finish = (r: ClaudeRunResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(r);
      };
      // Settle at the deadline without waiting for 'close': a grandchild can keep the pipe open.
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        child.stdout.destroy();
        finish({ code: null, stdout: '', timedOut: true });
      }, timeoutMs);
      child.stdout.on('data', (d: Buffer) => {
        if (stdout.length < 1_000_000) stdout += d.toString();
      });
      child.on('error', () => finish({ code: null, stdout: '', timedOut: false }));
      child.on('close', (code) => finish({ code, stdout, timedOut: false }));
      child.stdin.on('error', () => {
        /* claude exited before reading: reported by close */
      });
      child.stdin.end(stdin);
    });
}

/** Cache of LLM answers in csr.db, keyed by sha256(model, prompt). */
export class RouteCache {
  constructor(
    private readonly db: Db,
    private readonly ttlMs = 7 * 86_400_000,
    private readonly now: () => number = Date.now,
  ) {}

  static key(model: string, prompt: string): string {
    return createHash('sha256').update(`${model}\0${prompt}`).digest('hex');
  }

  get(key: string): Omit<Classification, 'recommendedModel'> | null {
    const r = this.db
      .prepare('SELECT task_type, complexity, confidence, reason, at FROM route_cache WHERE key = ?')
      .get(key) as
      { task_type: TaskType; complexity: number; confidence: number; reason: string; at: number } | undefined;
    if (!r || this.now() - r.at > this.ttlMs) return null;
    return {
      taskType: r.task_type,
      complexity: r.complexity,
      confidence: r.confidence,
      reason: r.reason,
      source: 'llm',
    };
  }

  set(key: string, c: Omit<Classification, 'recommendedModel'>): void {
    this.db
      .prepare(
        `INSERT INTO route_cache (key, task_type, complexity, confidence, reason, at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET task_type = excluded.task_type, complexity = excluded.complexity,
         confidence = excluded.confidence, reason = excluded.reason, at = excluded.at`,
      )
      .run(key, c.taskType, c.complexity, c.confidence, c.reason, this.now());
  }
}

export interface LlmClassifierOptions {
  model: string;
  timeoutMs: number;
  runner: ClaudeRunner;
  /** Environment that points claude at the proxy (resolved only when a call is needed). */
  env: () => Promise<Record<string, string>>;
  cwd: string;
  cache?: RouteCache | null;
}

export class LlmClassifier {
  /** How many times claude was actually run (tests count these). */
  calls = 0;
  constructor(private readonly opts: LlmClassifierOptions) {}

  async classify(
    prompt: string,
  ): Promise<{ result: Classification | null; cached: boolean; error?: string }> {
    const key = RouteCache.key(this.opts.model, prompt);
    const hit = this.opts.cache?.get(key);
    if (hit) return { result: withTier(hit), cached: true };
    let env: Record<string, string>;
    try {
      env = await this.opts.env();
    } catch (err) {
      return { result: null, cached: false, error: (err as Error).message };
    }
    this.calls++;
    const run = await this.opts.runner({
      args: classifierArgs(this.opts.model),
      stdin: prompt,
      env,
      cwd: this.opts.cwd,
      timeoutMs: this.opts.timeoutMs,
    });
    if (run.timedOut)
      return { result: null, cached: false, error: `timed out after ${this.opts.timeoutMs}ms` };
    if (run.code !== 0) return { result: null, cached: false, error: `claude exited ${run.code}` };
    const parsed = parseClassifierOutput(run.stdout);
    if (!parsed) return { result: null, cached: false, error: 'unreadable answer' };
    try {
      this.opts.cache?.set(key, parsed);
    } catch {
      /* cache is best effort */
    }
    return { result: withTier(parsed), cached: false };
  }
}

function withTier(c: Omit<Classification, 'recommendedModel'>): Classification {
  return { ...c, recommendedModel: tierFor(c.taskType, c.complexity) };
}
