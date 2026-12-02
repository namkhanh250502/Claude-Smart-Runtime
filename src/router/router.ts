import type { ModelsConfig, RoutingConfig } from '../config/schema.js';
import type { LlmClassifier } from './llm.js';
import { classifyByRules, type RuleClassification } from './rules.js';
import type { Classification, DecisionSource, Tier } from './types.js';

/** An LLM answer below this is ignored (the model said it was unsure). */
export const LLM_MIN_CONFIDENCE = 0.5;

export interface RouteDecision {
  /** Model passed with --model; null = let Claude Code pick its own default. */
  model: string | null;
  /** Passed with --fallback-model (models.fallbacks minus the model chosen). */
  fallbacks: string[];
  source: DecisionSource;
  /** What the classifier said, when it ran. */
  classification: Classification | null;
  /** Rule scores, when the rules ran. */
  scores?: RuleClassification['scores'];
  llm?: { called: boolean; cached: boolean; error?: string };
  /** One line for the user: why this model. */
  explanation: string;
}

export interface RouterOptions {
  models: ModelsConfig;
  routing: RoutingConfig;
  /**
   * models.default was set by the project (.csr/), CSR_DEFAULT_MODEL or a CLI
   * flag, not just the global config: it then wins over the classifier.
   */
  pinnedDefault?: boolean;
  /** Only used when routing.llmClassifier.enabled and the rules are unsure. */
  llm?: LlmClassifier | null;
}

/**
 * L1 of TD-03: pick the session's model at launch. Policy, first match wins:
 * manual override > routing.taskOverrides > project-pinned models.default >
 * classifier (when confident) > models.default.
 */
export class ModelRouter {
  constructor(private readonly opts: RouterOptions) {}

  /** A tier name (quick/worker/deep) or alias from models.aliases → model name. */
  resolve(name: string): string {
    return this.opts.models.aliases[name] ?? name;
  }

  fallbacksFor(model: string | null): string[] {
    const out: string[] = [];
    for (const f of this.opts.models.fallbacks.map((m) => this.resolve(m))) {
      if (f !== model && !out.includes(f)) out.push(f);
    }
    return out;
  }

  async route(input: {
    prompt?: string | undefined;
    override?: string | null | undefined;
  }): Promise<RouteDecision> {
    const { models, routing } = this.opts;
    const fallbackDefault = models.default ? this.resolve(models.default) : null;
    const done = (
      model: string | null,
      source: DecisionSource,
      explanation: string,
      extra: Partial<RouteDecision> = {},
    ): RouteDecision => ({
      model,
      fallbacks: this.fallbacksFor(model),
      source,
      classification: null,
      explanation,
      ...extra,
    });

    if (input.override) {
      const m = this.resolve(input.override);
      return done(m, 'override', `--model ${input.override}${m !== input.override ? ` (${m})` : ''}`);
    }
    const prompt = input.prompt?.trim();
    if (!routing.enabled || !prompt) {
      const why = !routing.enabled ? 'routing disabled' : 'no initial prompt to classify';
      return done(
        fallbackDefault,
        this.opts.pinnedDefault && fallbackDefault ? 'project' : 'default',
        fallbackDefault ? `models.default (${why})` : `Claude Code's default (${why})`,
      );
    }

    const { scores, ruleModel: _ruleModel, ...rules } = classifyByRules(prompt, routing.rules);
    let cls: Classification = rules;
    let llm: RouteDecision['llm'];
    if (rules.confidence < routing.confidenceThreshold && routing.llmClassifier.enabled && this.opts.llm) {
      const before = this.opts.llm.calls;
      const res = await this.opts.llm.classify(prompt);
      llm = {
        called: this.opts.llm.calls > before,
        cached: res.cached,
        ...(res.error ? { error: res.error } : {}),
      };
      if (res.result) cls = res.result;
    }
    const extra = { classification: cls, scores, ...(llm ? { llm } : {}) };
    // The threshold decides when to ask the LLM; once asked, its answer stands unless it is itself unsure.
    const bar = cls.source === 'llm' ? LLM_MIN_CONFIDENCE : routing.confidenceThreshold;
    const confident = cls.confidence >= bar;
    const label = `${cls.taskType}, confidence ${cls.confidence.toFixed(2)} by ${cls.source}`;

    const taskOverride = routing.taskOverrides[cls.taskType];
    if (confident && taskOverride) {
      return done(
        this.resolve(taskOverride),
        'task-override',
        `routing.taskOverrides.${cls.taskType} (${label})`,
        extra,
      );
    }
    if (this.opts.pinnedDefault && fallbackDefault) {
      return done(fallbackDefault, 'project', `models.default set for this project (${label})`, extra);
    }
    if (confident && cls.recommendedModel) {
      const m = this.resolve(cls.recommendedModel);
      const tier = isTier(cls.recommendedModel) ? ` → ${cls.recommendedModel}` : '';
      return done(m, cls.source, `${label}${tier}`, extra);
    }
    const why = confident ? `${label}: no model preference` : `${label} is below ${bar}`;
    return done(
      fallbackDefault,
      'default',
      fallbackDefault ? `models.default (${why})` : `Claude Code's default (${why})`,
      extra,
    );
  }
}

function isTier(name: string): name is Tier {
  return name === 'quick' || name === 'worker' || name === 'deep';
}
