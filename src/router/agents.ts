import type { Tier } from './types.js';

/**
 * L2 of TD-03: subagents on cheaper or stronger models that the main session
 * can hand work to. Passed per run with `claude --agents <json>`, so nothing
 * is written to ~/.claude/agents.
 */
export const TIER_AGENTS: Record<Tier, { name: string; description: string }> = {
  quick: {
    name: 'csr-quick',
    description:
      'Fast, low-cost helper for simple self-contained jobs: explaining a concept, finding where something is in the code, summarizing a file, small mechanical edits. Use it for easy work to save quota.',
  },
  worker: {
    name: 'csr-worker',
    description:
      'Capable helper for routine implementation: CRUD endpoints, forms, fields, straightforward refactors and bug fixes whose cause is clear.',
  },
  deep: {
    name: 'csr-deep',
    description:
      'Strongest model, for hard reasoning: architecture and design trade-offs, security review, concurrency or hard-to-reproduce bugs. Costs the most quota.',
  },
};

const AGENT_PROMPT =
  'You are a helper the main Claude Code session handed one task to. Do the task completely, then report back concisely: what you found or changed, with file paths and anything the main session must check.';

export function buildTierAgents(resolve: (tier: Tier) => string): Record<string, object> {
  const out: Record<string, object> = {};
  for (const [tier, a] of Object.entries(TIER_AGENTS) as [Tier, (typeof TIER_AGENTS)[Tier]][]) {
    out[a.name] = { description: a.description, prompt: AGENT_PROMPT, model: resolve(tier) };
  }
  return out;
}
