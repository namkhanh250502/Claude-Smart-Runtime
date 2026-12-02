import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildClaudeArgs } from '../../src/cli/program.js';
import { modelsSchema, routingSchema, type RoutingConfig } from '../../src/config/schema.js';
import { handleHook } from '../../src/hooks/handler.js';
import { buildTierAgents } from '../../src/router/agents.js';
import { parseTiers, promptHint } from '../../src/router/hints.js';
import { passthroughModel } from '../../src/router/launch.js';
import {
  classifierArgs,
  LlmClassifier,
  parseClassifierOutput,
  RouteCache,
  spawnClaudeRunner,
  type ClaudeRunner,
} from '../../src/router/llm.js';
import { ModelRouter } from '../../src/router/router.js';
import { classifyByRules, fold } from '../../src/router/rules.js';
import { tierFor, type TaskType } from '../../src/router/types.js';
import { ToolLedger } from '../../src/session/ledger.js';
import { SessionRegistry } from '../../src/session/registry.js';
import { buildSessionSettings } from '../../src/session/settings.js';
import { openDb } from '../../src/store/db.js';

interface Case {
  task: TaskType;
  prompt: string;
}
const load = (name: string): Case[] =>
  JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8')) as Case[];
const golden = load('router-golden.json');
const heldout = load('router-heldout.json');

function accuracy(cases: Case[]): { taskAcc: number; tierAcc: number; misses: string[] } {
  let task = 0;
  let tier = 0;
  const misses: string[] = [];
  for (const c of cases) {
    const r = classifyByRules(c.prompt);
    if (r.taskType === c.task) task++;
    else misses.push(`${c.task} → ${r.taskType}: ${c.prompt}`);
    if (r.recommendedModel === tierFor(c.task, r.complexity)) tier++;
  }
  return { taskAcc: task / cases.length, tierAcc: tier / cases.length, misses };
}

const models = modelsSchema.parse({ fallbacks: ['sonnet'] });
const routing = (over: Partial<RoutingConfig> = {}): RoutingConfig =>
  ({ ...routingSchema.parse({ enabled: true }), ...over }) as RoutingConfig;

/** A runner that counts calls and answers like `claude -p --output-format json`. */
function fakeRunner(answer: object | string, opts: { code?: number; timedOut?: boolean } = {}) {
  const calls: Parameters<ClaudeRunner>[0][] = [];
  const runner: ClaudeRunner = async (input) => {
    calls.push(input);
    return {
      code: opts.code ?? 0,
      timedOut: opts.timedOut ?? false,
      stdout:
        typeof answer === 'string' ? answer : JSON.stringify({ type: 'result', structured_output: answer }),
    };
  };
  return { runner, calls };
}

function llmFor(runner: ClaudeRunner, cache: RouteCache | null = null) {
  return new LlmClassifier({
    model: 'haiku',
    timeoutMs: 8000,
    runner,
    env: async () => ({}),
    cwd: '/',
    cache,
  });
}

describe('rule classifier', () => {
  it(`golden set: ≥85% task accuracy, rules only (${golden.length} prompts, VI + EN)`, () => {
    expect(golden.length).toBeGreaterThanOrEqual(100);
    const { taskAcc, tierAcc, misses } = accuracy(golden);
    expect(misses).toEqual([]);
    expect(taskAcc).toBeGreaterThanOrEqual(0.85);
    expect(tierAcc).toBeGreaterThanOrEqual(0.85);
  });

  it(`held-out set written separately from the rules: ≥85% (${heldout.length} prompts)`, () => {
    const { taskAcc } = accuracy(heldout);
    expect(taskAcc).toBeGreaterThanOrEqual(0.85);
  });

  it('matches Vietnamese with or without diacritics', () => {
    expect(fold('Giải thích ĐƠN GIẢN')).toBe('giai thich don gian');
    expect(classifyByRules('closure là gì').taskType).toBe('concept_explain');
    expect(classifyByRules('closure la gi').taskType).toBe('concept_explain');
  });

  it('turns the margin into confidence: a clear prompt beats a mixed one', () => {
    const clear = classifyByRules('Do a security audit of the authentication flow');
    const mixed = classifyByRules('fix the architecture');
    expect(clear.confidence).toBeGreaterThan(0.8);
    expect(mixed.confidence).toBeLessThan(clear.confidence);
    expect(classifyByRules('hello').taskType).toBe('other');
  });

  it('sends hard debugging to the deep tier and plain debugging to the worker', () => {
    expect(classifyByRules('fix the typo bug in the footer').recommendedModel).toBe('worker');
    const race = classifyByRules('there is a race condition when two workers update an order, fix it');
    expect(race.taskType).toBe('debug');
    expect(race.recommendedModel).toBe('deep');
  });

  it('applies user rules (routing.rules) with their model and maxPromptChars', () => {
    const rules = [{ taskType: 'crud', match: ['nestjs (controller|service|module)'], model: 'haiku' }];
    const r = classifyByRules('generate a nestjs controller for invoices', rules);
    expect(r).toMatchObject({ taskType: 'crud', recommendedModel: 'haiku' });
    const capped = [{ taskType: 'concept_explain', match: ['what is'], model: 'opus', maxPromptChars: 10 }];
    expect(classifyByRules('what is a closure in JavaScript', capped).recommendedModel).toBe('quick');
    // A broken regex in config is skipped, not fatal.
    expect(() => classifyByRules('x', [{ taskType: 'crud', match: ['('], model: 'haiku' }])).not.toThrow();
  });

  it('a long prompt with a stack trace is debugging, not a concept question', () => {
    const r = classifyByRules(`what is this?\nTypeError: x is undefined\n    at run (src/a.ts:10:5)`);
    expect(r.taskType).toBe('debug');
  });
});

describe('model router policy', () => {
  it('manual override > task override > project default > classifier > models.default', async () => {
    const r = (o: Partial<ConstructorParameters<typeof ModelRouter>[0]>) =>
      new ModelRouter({ models, routing: routing(), ...o });
    const prompt = 'Design the architecture for a billing system';

    expect((await r({}).route({ prompt, override: 'haiku' })).source).toBe('override');
    const task = await r({ routing: routing({ taskOverrides: { architecture: 'sonnet' } }) }).route({
      prompt,
    });
    expect(task).toMatchObject({ model: 'sonnet', source: 'task-override' });
    const pinned = await r({ models: { ...models, default: 'sonnet' }, pinnedDefault: true }).route({
      prompt,
    });
    expect(pinned).toMatchObject({ model: 'sonnet', source: 'project' });
    const cls = await r({ models: { ...models, default: 'sonnet' } }).route({ prompt });
    expect(cls).toMatchObject({ model: 'opus', source: 'rules' });
    const weak = await r({ models: { ...models, default: 'sonnet' } }).route({ prompt: 'hmm, the thing' });
    expect(weak).toMatchObject({ model: 'sonnet', source: 'default' });
  });

  it('does nothing when routing is off or there is no prompt', async () => {
    const off = new ModelRouter({ models, routing: routing({ enabled: false }) });
    expect(await off.route({ prompt: 'Design the architecture' })).toMatchObject({
      model: null,
      source: 'default',
      classification: null,
    });
    const on = new ModelRouter({ models: { ...models, default: 'sonnet' }, routing: routing() });
    expect((await on.route({})).model).toBe('sonnet');
  });

  it('resolves tiers and aliases, and leaves the chosen model out of the fallbacks (TEST #13)', async () => {
    const m = modelsSchema.parse({
      fallbacks: ['deep', 'sonnet', 'opus'],
      aliases: { deep: 'opus', fast: 'haiku' },
    });
    const router = new ModelRouter({ models: m, routing: routing() });
    const d = await router.route({ prompt: 'Design the architecture for a billing system' });
    expect(d.model).toBe('opus');
    expect(d.fallbacks).toEqual(['sonnet']);
    expect((await router.route({ override: 'fast' })).model).toBe('haiku');
    expect(buildClaudeArgs({ model: d.model, fallbacks: d.fallbacks, passthrough: [] })).toEqual([
      '--model',
      'opus',
      '--fallback-model',
      'sonnet',
    ]);
  });

  it('never calls the LLM when the rules are confident (counted over the whole golden set)', async () => {
    const { runner, calls } = fakeRunner({ taskType: 'other', complexity: 3, confidence: 0.9, reason: '' });
    const llm = llmFor(runner);
    const rc = routing({ llmClassifier: { enabled: true, model: 'haiku', timeoutMs: 8000 } });
    const router = new ModelRouter({ models, routing: rc, llm });
    let expected = 0;
    for (const c of golden) {
      const rules = classifyByRules(c.prompt);
      if (rules.confidence < rc.confidenceThreshold) expected++;
      const d = await router.route({ prompt: c.prompt });
      expect(d.llm?.called ?? false).toBe(rules.confidence < rc.confidenceThreshold);
    }
    expect(calls).toHaveLength(expected);
    expect(llm.calls).toBe(expected);
    expect(expected).toBeLessThan(golden.length / 5);
  });

  it('uses the LLM answer below the threshold, and caches it by hash', async () => {
    const { runner, calls } = fakeRunner({
      taskType: 'security_audit',
      complexity: 8,
      confidence: 0.9,
      reason: 'r',
    });
    const cache = new RouteCache(openDb(':memory:'));
    const rc = routing({
      confidenceThreshold: 0.99,
      llmClassifier: { enabled: true, model: 'haiku', timeoutMs: 8000 },
    });
    const router = new ModelRouter({ models, routing: rc, llm: llmFor(runner, cache) });
    const first = await router.route({ prompt: 'look at the login flow' });
    expect(first).toMatchObject({ model: 'opus', source: 'llm', llm: { called: true, cached: false } });
    const second = await router.route({ prompt: 'look at the login flow' });
    expect(second).toMatchObject({ model: 'opus', source: 'llm', llm: { called: false, cached: true } });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.stdin).toBe('look at the login flow');
    expect(calls[0]!.args.join(' ')).not.toContain('login flow');
  });

  it('fails open: timeout, error exit or a bad answer fall back to the default', async () => {
    const rc = routing({
      confidenceThreshold: 0.99,
      llmClassifier: { enabled: true, model: 'haiku', timeoutMs: 50 },
    });
    const m = { ...models, default: 'sonnet' };
    for (const [runner, err] of [
      [fakeRunner('', { timedOut: true, code: null as unknown as number }).runner, /timed out/],
      [fakeRunner('', { code: 1 }).runner, /exited 1/],
      [fakeRunner('not json').runner, /unreadable/],
      [fakeRunner({ taskType: 'nonsense' }).runner, /unreadable/],
    ] as const) {
      const d = await new ModelRouter({ models: m, routing: rc, llm: llmFor(runner) }).route({
        prompt: 'hmm',
      });
      expect(d).toMatchObject({ model: 'sonnet', source: 'default' });
      expect(d.llm?.error).toMatch(err);
    }
  });

  it('ignores an LLM answer the LLM itself is unsure of', async () => {
    const { runner } = fakeRunner({ taskType: 'architecture', complexity: 8, confidence: 0.3, reason: '' });
    const rc = routing({
      confidenceThreshold: 0.99,
      llmClassifier: { enabled: true, model: 'haiku', timeoutMs: 8000 },
    });
    const d = await new ModelRouter({ models, routing: rc, llm: llmFor(runner) }).route({ prompt: 'hmm' });
    expect(d.source).toBe('default');
  });
});

describe('LLM classifier plumbing', () => {
  it('runs claude -p with structured output, no tools, no hooks, no saved session', () => {
    const a = classifierArgs('haiku');
    expect(a.slice(0, 3)).toEqual(['-p', '--model', 'haiku']);
    for (const f of [
      '--json-schema',
      '--strict-mcp-config',
      '--no-session-persistence',
      '--disable-slash-commands',
    ]) {
      expect(a).toContain(f);
    }
    expect(a[a.indexOf('--tools') + 1]).toBe('');
    expect(JSON.parse(a[a.indexOf('--settings') + 1]!)).toEqual({ disableAllHooks: true });
  });

  it('parses structured_output, or a JSON result string, and clamps numbers', () => {
    expect(
      parseClassifierOutput(
        JSON.stringify({
          structured_output: { taskType: 'debug', complexity: 42, confidence: 2, reason: 'x' },
        }),
      ),
    ).toMatchObject({ taskType: 'debug', complexity: 10, confidence: 1 });
    expect(parseClassifierOutput(JSON.stringify({ result: '{"taskType":"crud"}' }))).toMatchObject({
      taskType: 'crud',
    });
    expect(
      parseClassifierOutput(JSON.stringify({ is_error: true, structured_output: { taskType: 'crud' } })),
    ).toBeNull();
  });

  it('the spawn runner kills claude at the timeout and passes stdin', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'csr-llm-'));
    const bin = join(dir, 'claude');
    writeFileSync(bin, '#!/bin/sh\nif [ "$1" = slow ]; then sleep 5; fi\ncat\n');
    chmodSync(bin, 0o755);
    const run = spawnClaudeRunner(bin);
    const fast = await run({ args: ['fast'], stdin: 'hello', env: {}, cwd: dir, timeoutMs: 3000 });
    expect(fast).toEqual({ code: 0, stdout: 'hello', timedOut: false });
    const t0 = Date.now();
    const slow = await run({ args: ['slow'], stdin: '', env: {}, cwd: dir, timeoutMs: 200 });
    expect(slow.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(3000);
    const missing = await spawnClaudeRunner(join(dir, 'nope'))({
      args: [],
      stdin: '',
      env: {},
      cwd: dir,
      timeoutMs: 100,
    });
    expect(missing.code).toBeNull();
  });

  it('cache entries expire', () => {
    let t = 0;
    const cache = new RouteCache(openDb(':memory:'), 1000, () => t);
    const k = RouteCache.key('haiku', 'p');
    cache.set(k, { taskType: 'crud', complexity: 3, confidence: 0.8, reason: '', source: 'llm' });
    expect(cache.get(k)?.taskType).toBe('crud');
    t = 2000;
    expect(cache.get(k)).toBeNull();
  });
});

describe('launch arguments', () => {
  it('adds the tier subagents with --agents, unless claude was given its own', () => {
    const agents = buildTierAgents((t) => ({ quick: 'haiku', worker: 'sonnet', deep: 'opus' })[t]);
    expect(Object.keys(agents)).toEqual(['csr-quick', 'csr-worker', 'csr-deep']);
    expect(agents['csr-deep']).toMatchObject({ model: 'opus' });
    const args = buildClaudeArgs({ model: 'sonnet', passthrough: ['-p'], prompt: 'hi', agents });
    expect(args[args.indexOf('--agents') + 1]).toBe(JSON.stringify(agents));
    expect(args.at(-1)).toBe('hi');
  });

  it('reads a --model given to claude after --', () => {
    expect(passthroughModel(['-p', '--model', 'opus'])).toBe('opus');
    expect(passthroughModel(['--model=haiku'])).toBe('haiku');
    expect(passthroughModel(['-p'])).toBeUndefined();
  });
});

describe('per-prompt hints (L3)', () => {
  const tiers = { quick: 'haiku', worker: 'sonnet', deep: 'opus' };

  it('points at a stronger or cheaper subagent only when the prompt clearly fits another tier', () => {
    const up = promptHint('Design the architecture for a billing system', {
      model: 'haiku',
      threshold: 0.7,
      tiers,
    });
    expect(up).toContain('csr-deep');
    expect(up).toContain('/model opus');
    const down = promptHint('What is a closure in JavaScript?', { model: 'opus', threshold: 0.7, tiers });
    expect(down).toContain('csr-quick');
    expect(promptHint('Design the architecture', { model: 'opus', threshold: 0.7, tiers })).toBeNull();
    expect(promptHint('hello', { model: 'haiku', threshold: 0.7, tiers })).toBeNull();
    expect(promptHint('/compact', { model: 'haiku', threshold: 0.7, tiers })).toBeNull();
    expect(promptHint('Design the architecture', { model: 'my-custom', threshold: 0.7, tiers })).toBeNull();
    expect(parseTiers('haiku,sonnet,opus')).toEqual(tiers);
    expect(parseTiers('haiku,,opus')).toBeNull();
  });

  it('the hook returns additionalContext for UserPromptSubmit, and nothing without hint options', () => {
    const db = openDb(':memory:');
    const deps = { registry: new SessionRegistry(db), ledger: new ToolLedger(db), repeatWindowMs: 0 };
    const input = { session_id: 's', prompt: 'Design the architecture for a billing system' };
    expect(handleHook('user-prompt-submit', input, deps).stdout).toBe('');
    const out = handleHook('user-prompt-submit', input, {
      ...deps,
      promptHints: { model: 'haiku', threshold: 0.7, tiers },
    });
    const json = JSON.parse(out.stdout) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string };
    };
    expect(json.hookSpecificOutput.hookEventName).toBe('UserPromptSubmit');
    expect(json.hookSpecificOutput.additionalContext).toContain('csr-deep');
  });

  it('settings register UserPromptSubmit only when hints are on, with quoted arguments', () => {
    const base = { csrCommand: ['/usr/bin/node', "/a b/cli's.js"], repeatWindowMinutes: 30 };
    expect(buildSessionSettings(base).hooks).not.toHaveProperty('UserPromptSubmit');
    const s = buildSessionSettings({
      ...base,
      promptHints: { model: 'claude-opus-5-5', threshold: 0.7, tiers: ['haiku', 'sonnet', 'opus'] },
    }) as { hooks: Record<string, { hooks: { command: string }[] }[]> };
    expect(s.hooks.UserPromptSubmit![0]!.hooks[0]!.command).toBe(
      `'/usr/bin/node' '/a b/cli'\\''s.js' hook user-prompt-submit '--model' 'claude-opus-5-5' '--threshold' '0.7' '--tiers' 'haiku,sonnet,opus'`,
    );
  });
});
