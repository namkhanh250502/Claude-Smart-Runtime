import { mkdirSync } from 'node:fs';
import type { AppContext } from '../context.js';
import { buildTierAgents } from './agents.js';
import { LlmClassifier, RouteCache, spawnClaudeRunner, type ClaudeRunner } from './llm.js';
import { ModelRouter, type RouteDecision } from './router.js';

/** `--model x` / `--model=x` given to claude after `--`. */
export function passthroughModel(passthrough: string[]): string | undefined {
  for (let i = 0; i < passthrough.length; i++) {
    const a = passthrough[i]!;
    if (a === '--model') return passthrough[i + 1];
    if (a.startsWith('--model=')) return a.slice('--model='.length);
  }
  return undefined;
}

/** models.default came from somewhere more specific than the global config. */
export function defaultIsPinned(app: AppContext): boolean {
  const src = app.loaded.provenance.get('models.default')?.source;
  return src === 'project' || src === 'env' || src === 'cli';
}

export function createRouter(
  app: AppContext,
  opts: { direct?: boolean | undefined; runner?: ClaudeRunner; llm?: boolean } = {},
): { router: ModelRouter; llm: LlmClassifier | null } {
  const { config } = app.loaded;
  const lc = config.routing.llmClassifier;
  let llm: LlmClassifier | null = null;
  if (config.routing.enabled && lc.enabled && opts.llm !== false) {
    const cwd = app.paths.runDir;
    mkdirSync(cwd, { recursive: true, mode: 0o700 });
    let cache: RouteCache | null = null;
    try {
      cache = new RouteCache(app.db());
    } catch {
      /* no cache: classify anyway */
    }
    llm = new LlmClassifier({
      model: config.models.aliases[lc.model] ?? lc.model,
      timeoutMs: lc.timeoutMs,
      runner: opts.runner ?? spawnClaudeRunner(config.runtime.claudeBin),
      // The classifier goes through the pool like the session does.
      env: async () => (opts.direct ? {} : (await app.accounts.ensureProxy()).env),
      cwd,
      cache,
    });
  }
  const router = new ModelRouter({
    models: config.models,
    routing: config.routing,
    pinnedDefault: defaultIsPinned(app),
    llm,
  });
  return { router, llm };
}

export interface LaunchRouting {
  decision: RouteDecision;
  /** `--agents` JSON for claude, when routing.subagents applies. */
  agents: Record<string, object> | null;
  /** For the UserPromptSubmit hook, when routing.perPromptHints applies. */
  promptHints: { model: string; threshold: number; tiers: [string, string, string] } | undefined;
}

/** Everything routing adds to one launch: the model (L1), subagents (L2), per-prompt hints (L3). */
export async function routeLaunch(
  app: AppContext,
  input: {
    prompt?: string | undefined;
    override?: string | null | undefined;
    direct?: boolean | undefined;
    passthrough: string[];
  },
  runner?: ClaudeRunner,
): Promise<LaunchRouting> {
  const { routing } = app.loaded.config;
  const { router } = createRouter(app, { direct: input.direct, ...(runner ? { runner } : {}) });
  const decision = await router.route({
    prompt: input.prompt,
    override: input.override ?? passthroughModel(input.passthrough),
  });
  const tiers: [string, string, string] = [
    router.resolve('quick'),
    router.resolve('worker'),
    router.resolve('deep'),
  ];
  const agents =
    routing.enabled && routing.subagents && !input.passthrough.some((a) => a.split('=')[0] === '--agents')
      ? buildTierAgents((t) => router.resolve(t))
      : null;
  const promptHints =
    routing.enabled && routing.perPromptHints && decision.model
      ? { model: decision.model, threshold: routing.confidenceThreshold, tiers }
      : undefined;
  app.logger.info(
    {
      model: decision.model,
      source: decision.source,
      taskType: decision.classification?.taskType,
      confidence: decision.classification?.confidence,
      llm: decision.llm,
    },
    'route',
  );
  return { decision, agents, promptHints };
}
