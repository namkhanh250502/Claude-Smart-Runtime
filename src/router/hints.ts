import { TIER_AGENTS } from './agents.js';
import { classifyByRules } from './rules.js';
import { modelRank, type Tier } from './types.js';

export interface HintOptions {
  /** The session's model (the one csr launched it with). */
  model: string;
  threshold: number;
  /** Model behind each tier, as models.aliases resolved them at launch. */
  tiers: Record<Tier, string>;
}

/**
 * L3 of TD-03: advice for one prompt, added to the model's context by the
 * UserPromptSubmit hook. Rules only (no LLM: the hook must be fast), and only
 * when the prompt clearly fits a different tier than the session's model.
 * It never changes the model: it points at a csr-* subagent or /model.
 */
export function promptHint(prompt: string, opts: HintOptions): string | null {
  const text = prompt.trim();
  if (!text || text.startsWith('/')) return null;
  const c = classifyByRules(text);
  if (c.confidence < opts.threshold || !c.recommendedModel) return null;
  const tier = c.recommendedModel as Tier;
  const target = opts.tiers[tier];
  const agent = TIER_AGENTS[tier]?.name;
  const have = modelRank(opts.model);
  const want = modelRank(target);
  if (!agent || !target || have === null || want === null || have === want) return null;
  const what = c.taskType.replace('_', ' ');
  if (want < have) {
    return (
      `csr: this request looks like ${what} work that a smaller model handles well. ` +
      `Consider delegating it to the ${agent} subagent (${target}) to save quota.`
    );
  }
  return (
    `csr: this request looks like ${what} work (complexity ${c.complexity}/10) that may need a stronger model ` +
    `than ${opts.model}. Consider delegating it to the ${agent} subagent (${target}); ` +
    `the user can also switch the session with /model ${target}.`
  );
}

export function parseTiers(s: string | undefined): Record<Tier, string> | null {
  const parts = (s ?? '').split(',').map((x) => x.trim());
  if (parts.length !== 3 || parts.some((x) => !x)) return null;
  return { quick: parts[0]!, worker: parts[1]!, deep: parts[2]! };
}
