export const TASK_TYPES = [
  'concept_explain',
  'code_read',
  'crud',
  'refactor',
  'debug',
  'architecture',
  'security_audit',
  'other',
] as const;
export type TaskType = (typeof TASK_TYPES)[number];

/** Who decided the model in the end. */
export type DecisionSource = 'override' | 'task-override' | 'project' | 'rules' | 'llm' | 'default';

export interface Classification {
  taskType: TaskType;
  /** 1 (trivial) … 10 (hard). */
  complexity: number;
  /** Tier or model the classification points to; null = no opinion. */
  recommendedModel: string | null;
  /** 0..1, from the margin between the best and second-best task type. */
  confidence: number;
  reason: string;
  source: 'rules' | 'llm';
}

/** The model tiers CSR names (resolved through models.aliases). */
export type Tier = 'quick' | 'worker' | 'deep';

/** Tier a task type runs on by default; `null` leaves the choice to models.default. */
export function tierFor(taskType: TaskType, complexity: number): Tier | null {
  switch (taskType) {
    case 'concept_explain':
      return 'quick';
    case 'code_read':
    case 'crud':
    case 'refactor':
      return 'worker';
    case 'debug':
      return complexity >= 7 ? 'deep' : 'worker';
    case 'architecture':
    case 'security_audit':
      return 'deep';
    case 'other':
      return null;
  }
}

/** Rough capability rank of a model name: haiku < sonnet < opus/fable. null = unknown. */
export function modelRank(model: string | null | undefined): number | null {
  if (!model) return null;
  const m = model.toLowerCase();
  if (m.includes('haiku')) return 1;
  if (m.includes('sonnet')) return 2;
  if (m.includes('opus')) return 3;
  if (m.includes('fable')) return 4;
  return null;
}
