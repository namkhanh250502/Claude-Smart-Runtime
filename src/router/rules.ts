import { TASK_TYPES, tierFor, type Classification, type TaskType } from './types.js';

/**
 * Rule-based task classifier (TD-03): weighted patterns per task type plus a
 * few signals (length, file paths, stack traces). Runs in well under a
 * millisecond and needs nothing outside the process.
 *
 * Patterns are written without Vietnamese diacritics and matched against a
 * folded copy of the prompt, so "là gì", "la gi" and "LÀ GÌ" all match.
 */

/** Lower-case, strip diacritics (đ → d) and collapse whitespace. */
export function fold(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

interface Pattern {
  re: RegExp;
  w: number;
  /** Added to complexity when the pattern matches. */
  hard?: number;
}

const p = (source: string, w: number, hard?: number): Pattern => ({
  re: new RegExp(source, 'i'),
  w,
  ...(hard ? { hard } : {}),
});

const BUILTIN: Record<Exclude<TaskType, 'other'>, Pattern[]> = {
  concept_explain: [
    p(String.raw`\bwhat(?: is|'s| are| does)\b`, 2.5),
    p(String.raw`\bexplain\b`, 3),
    p(String.raw`\bdifference between\b|\bdifferences? of\b`, 3),
    p(String.raw`\bhow does\b|\bhow do\b`, 2),
    p(String.raw`\bwhen should (?:i|we|you) use\b|\bwhen to use\b`, 3),
    p(String.raw`\b\w+ vs\.? \w+`, 2),
    p(String.raw`\beli5\b`, 3),
    p(String.raw`\bin simple terms\b|\blike i'?m five\b|\bused for\b|\bmeaning of\b|\bmean\b`, 1.5),
    p(String.raw`\bla gi\b`, 3.5),
    p(String.raw`\bgiai thich\b`, 3),
    p(String.raw`\bkhac (?:nhau|gi)\b|\bkhac biet\b|\bso sanh\b`, 3),
    p(String.raw`\b(?:hoat dong|chay) (?:nhu the nao|ra sao|the nao)\b`, 2.5),
    p(String.raw`\bkhi nao (?:nen )?(?:dung|su dung)\b`, 3),
    p(String.raw`\bkhai niem\b|\bnghia la\b|\by nghia\b`, 2),
    p(String.raw`\btai sao\b`, 1),
  ],
  code_read: [
    p(String.raw`\bwalk (?:me )?through\b|\bgo through\b|\bread (?:through|the|this)\b`, 3),
    p(String.raw`\bsummari[sz]e\b|\boverview of\b`, 3),
    p(String.raw`\bwhere (?:is|are|do|does)\b|\bwhere we\b`, 3),
    p(String.raw`\bfind (?:where|all|the|every)\b|\bwhich files?\b|\bwho calls\b`, 3),
    p(
      String.raw`\bwhat does (?:this|the|that) (?:\w+ )?(?:code|function|file|module|class|method|script)\b`,
      4,
    ),
    p(String.raw`\bhow (?:is|are) .{1,60}\b(?:implemented|handled|wired|configured|used|structured)\b`, 3),
    p(String.raw`\btrace\b|\bflow from\b|\bproject structure\b|\bcodebase\b|\bin this repo\b`, 2),
    p(
      String.raw`\bdoc (?:code|file|ham|module|qua)\b|\bdoc hieu\b|\bdoc\b.{0,30}\b(?:file|code|module)\b`,
      3,
    ),
    p(String.raw`\btom tat\b`, 3),
    p(String.raw`\b(?:o|nam o) dau\b|\bcho nao\b|\bcho xu ly\b`, 3),
    p(String.raw`\btim (?:giup|cho|xem|noi)\b`, 2),
    p(String.raw`\bluong (?:xu ly|chay|du lieu)\b|\bcau truc (?:thu muc|du an|project)\b`, 2),
    p(String.raw`\bcho (?:minh|toi|em) biet\b`, 1),
  ],
  crud: [
    p(String.raw`\bcrud\b`, 4.5),
    p(
      String.raw`\b(?:add|create|build|implement|make|generate|write)\b(?: \S+){0,5} (?:endpoints?|routes?|controllers?|forms?|pages?|tables?|migrations?|fields?|columns?|dtos?|entit(?:y|ies)|resources?|screens?|apis?)\b`,
      3.5,
    ),
    p(String.raw`\b(?:endpoint|api) (?:to|for) (?:create|list|update|delete|get|fetch)\b`, 2),
    p(
      String.raw`\bnew\b(?: \S+){0,3} (?:page|endpoint|form|screen|table|field|column)\b|\b(?:get|post|put|patch|delete) /\S+`,
      2.5,
    ),
    p(String.raw`\bpaginat\w*\b|\blist all\b|\bcreate and edit\b`, 1.5),
    p(String.raw`\b(?:nestjs|express|django|rails|laravel|spring)\b`, 1),
    p(
      String.raw`\b(?:them|tao|viet|lam)\b(?: \w+){0,3} (?:api|endpoint|controller|service|form|trang|bang|man hinh|truong|cot|chuc nang)\b`,
      3.5,
    ),
    p(String.raw`\bthem moi\b|\bdanh sach\b|\bphan trang\b`, 1.5),
  ],
  refactor: [
    p(String.raw`\brefactor\w*\b`, 5),
    p(
      String.raw`\bclean ?up\b|\brestructure\b|\breorgani[sz]e\b|\bsimplify\b|\bdeduplicat\w*\b|\bduplicated\b`,
      3.5,
    ),
    p(String.raw`\bextract\b|\brename\b|\bsplit\b.{0,40}\b(?:into|modules?|files?)\b`, 3.5),
    p(
      String.raw`\bconvert\b.{0,70}\b(?:to|into)\b|\bmigrate\b.{0,40}\bto async\b|\bwithout changing (?:the )?behaviou?r\b`,
      3,
    ),
    p(
      String.raw`\btech(?:nical)? debt\b|\bcode smells?\b|\breadab\w*\b|\bit'?s a mess\b|\bnested ifs?\b`,
      2.5,
    ),
    p(String.raw`\btai cau truc\b|\bviet lai\b|\bdon dep\b|\blam gon\b|\bcho gon\b|\bde doc\b`, 3.5),
    p(String.raw`\btach\b.{0,30}\b(?:ham|file|module|component|class|lop)\b|\bdoi ten\b|\bcode thua\b`, 3.5),
    p(String.raw`\bchuyen\b.{0,60}\bsang\b|\bgiu nguyen (?:chuc nang|hanh vi|logic)\b`, 3),
  ],
  debug: [
    p(String.raw`\bfix\w*\b|\bdebug\w*\b`, 3),
    p(
      String.raw`\bbugs?\b|\berrors?\b|\bexceptions?\b|\bcrash\w*\b|\bfail\w*\b|\bbroken\b|\bnot working\b|\b(?:isn'?t|doesn'?t|won'?t|don'?t) (?:work|run|start|load)\w*\b`,
      2.5,
    ),
    p(String.raw`\bstack ?trace\b|\btraceback\b|\bsegfault\b|\bpanic\b|\bundefined\b|\bnull pointer\b`, 2),
    p(String.raw`\b(?:type|reference|syntax)error\b|\bcannot read propert\w*\b|\b500\b`, 2.5),
    p(String.raw`\bnot found\b`, 1),
    p(String.raw`\bwhy (?:does|is|do|did)\b.{0,60}\b(?:return|fail|break|throw|crash|hang)\w*\b`, 2),
    p(String.raw`\boff by one\b|\bregression\b|\bflaky\b|\bhangs?\b|\bfreez\w*\b|\btimeouts?\b`, 2),
    p(
      String.raw`\brace condition\b|\bdeadlock\w*\b|\bmemory leak\w*\b|\bintermittent\w*\b|\bdata corruption\b`,
      2.5,
      4,
    ),
    p(String.raw`\b(?:sua|fix) loi\b|\bbi loi\b|\bbao loi\b|\bloi\b`, 3),
    p(
      String.raw`\bkhong (?:chay|hoat dong|dang nhap|ket noi|load|build) duoc\b|\bkhong (?:chay|hoat dong)\b`,
      3,
    ),
    p(String.raw`\bbi (?:treo|crash|dung|sap)\b|\bsao\b.{0,40}\b(?:khong|tra ve|bi)\b|\bsua giup\b`, 2.5),
    p(String.raw`\b(?:returns?|tra ve) (?:null|undefined|nan|sai)\b`, 2),
    p(String.raw`\bro ri bo nho\b|\btranh chap\b|\bthinh thoang\b`, 2.5, 4),
  ],
  architecture: [
    p(String.raw`\barchitect\w*\b`, 5),
    p(
      String.raw`\bsystem design\b|\bdesign (?:a|the|our) (?:\w+ )?(?:system|service|platform|schema|database)\b`,
      4,
    ),
    p(String.raw`\bmicroservices?\b|\bmonolith\b|\bevent[- ](?:driven|sourcing)\b|\bcqrs\b|\bddd\b`, 3.5),
    p(String.raw`\bscal(?:e|ing|ability|able)\b|\bshard\w*\b|\bhigh availability\b|\bmulti-tenant\b`, 3),
    p(String.raw`\btrade-?offs?\b|\bmigration strategy\b|\bdomain model\b|\breal-time\b`, 2.5),
    p(
      String.raw`\bshould (?:we|i)\b|\bwhich (?:database|db|framework|queue|approach)\b|\bpropose\b|\bplan a\b`,
      2,
    ),
    p(String.raw`\bkien truc\b|\bthiet ke (?:he thong|kien truc)\b`, 5),
    p(String.raw`\bthiet ke (?:database|co so du lieu|db|schema|csdl)\b`, 4),
    p(String.raw`\bmo rong he thong\b|\btai cao\b|\bchia (?:he thong|service|module)\b|\bdanh doi\b`, 3),
    p(String.raw`\bnen (?:dung|chon|chia)\b|\bde xuat\b|\bchien luoc\b|\bnhieu chi nhanh\b|\brealtime\b`, 2),
  ],
  security_audit: [
    p(String.raw`\bsecurity\b|\bsecure\b|\bvulnerab\w*\b|\bpentest\w*\b|\bpenetration\b`, 4.5),
    p(String.raw`\bexploit\w*\b|\bcves?\b|\bowasp\b|\bxss\b|\bcsrf\b|\bssrf\b|\b(?:sql )?injection\b`, 4),
    p(String.raw`\bbypass\b|\bthreat model\w*\b|\bprivilege escalation\b|\baudit\b`, 3.5),
    p(String.raw`\bsecrets?\b|\bcredentials?\b|\bapi keys?\b|\bjwt\b`, 1.5),
    p(String.raw`\b(?:leak\w*|committed|exposed)\b`, 2),
    p(
      String.raw`\bphan quyen\b|\bxac thuc\b|\btruy cap (?:trai phep|du lieu)\b|\bpermission check\w*\b|\baccess control\b`,
      3.5,
    ),
    p(String.raw`\bbao mat\b|\blo hong\b|\btan cong\b|\ban ninh\b`, 4.5),
    p(String.raw`\bro ri (?:token|du lieu|thong tin|secret|mat khau)\b|\bra soat\b`, 3),
  ],
};

const BASE_COMPLEXITY: Record<TaskType, number> = {
  concept_explain: 2,
  code_read: 3,
  crud: 3,
  refactor: 5,
  debug: 4,
  architecture: 8,
  security_audit: 8,
  other: 3,
};

export interface UserRule {
  taskType: string;
  match: string[];
  model: string;
  maxPromptChars?: number | undefined;
}

export interface RuleClassification extends Classification {
  /** Score of every task type, for `csr route --json` and tuning. */
  scores: Record<TaskType, number>;
  /** Model from a matching user rule (routing.rules), if one decided it. */
  ruleModel?: string;
}

const USER_RULE_WEIGHT = 6;

function compileUserRule(source: string): RegExp | null {
  try {
    return new RegExp(source, 'iu');
  } catch {
    return null;
  }
}

/** Score the prompt and turn the margin between the top two task types into a confidence. */
export function classifyByRules(prompt: string, userRules: UserRule[] = []): RuleClassification {
  const raw = prompt.toLowerCase();
  const text = fold(prompt);
  const scores = Object.fromEntries(TASK_TYPES.map((t) => [t, 0])) as Record<TaskType, number>;
  const hits: Partial<Record<TaskType, string[]>> = {};
  let hard = 0;

  for (const [task, patterns] of Object.entries(BUILTIN) as [TaskType, Pattern[]][]) {
    for (const pat of patterns) {
      const m = pat.re.exec(text);
      if (!m) continue;
      scores[task] += pat.w;
      (hits[task] ??= []).push(m[0]);
      if (pat.hard) hard = Math.max(hard, pat.hard);
    }
  }

  // User rules (routing.rules) win over built-ins for their task type.
  let ruleModel: { task: TaskType; model: string } | undefined;
  for (const rule of userRules) {
    if (!(TASK_TYPES as readonly string[]).includes(rule.taskType)) continue;
    if (rule.maxPromptChars !== undefined && prompt.length > rule.maxPromptChars) continue;
    const matched = rule.match.find((m) => {
      const re = compileUserRule(m);
      return re ? re.test(raw) || re.test(text) : false;
    });
    if (!matched) continue;
    const task = rule.taskType as TaskType;
    scores[task] += USER_RULE_WEIGHT;
    (hits[task] ??= []).push(`rule:${matched}`);
    ruleModel ??= { task, model: rule.model };
  }

  // Signals.
  const paths =
    text.match(
      /[\w.-]+\/[\w./-]+|\b[\w-]+\.(?:ts|tsx|js|jsx|py|go|rs|java|kt|rb|php|cs|sql|ya?ml|json)\b/g,
    ) ?? [];
  if (paths.length > 0) scores.code_read += 0.5;
  if (/\n\s+at .+:\d+:\d+\)?|traceback \(most recent call last\)|^\s*(?:error|exception):/im.test(prompt)) {
    scores.debug += 3;
    (hits.debug ??= []).push('stack trace');
  }
  // A long prompt is rarely "just explain this term".
  if (prompt.length > 600) scores.concept_explain *= 0.5;

  const ranked = (Object.entries(scores) as [TaskType, number][])
    .filter(([t]) => t !== 'other')
    .sort((a, b) => b[1] - a[1]);
  const [top, second] = [ranked[0]!, ranked[1]!];
  const [taskType, s1] = top[1] >= 2 ? top : (['other', 0] as [TaskType, number]);
  const s2 = taskType === 'other' ? 0 : second[1];

  let confidence: number;
  if (taskType === 'other') {
    // Nothing matched well: confident only when nothing matched at all.
    confidence = top[1] === 0 ? 0.75 : 0.4;
  } else {
    const margin = (s1 - s2) / s1;
    confidence = 0.6 * margin + 0.4 * Math.min(1, s1 / 6);
  }
  confidence = Math.round(Math.min(1, Math.max(0, confidence)) * 100) / 100;

  let complexity = BASE_COMPLEXITY[taskType] + hard;
  if (prompt.length > 1500) complexity += 2;
  else if (prompt.length > 500) complexity += 1;
  if (paths.length >= 4) complexity += 1;
  complexity = Math.min(10, Math.max(1, complexity));

  const fromRule = ruleModel && ruleModel.task === taskType ? ruleModel.model : undefined;
  const recommendedModel = fromRule ?? tierFor(taskType, complexity);
  const why = hits[taskType]
    ?.slice(0, 3)
    .map((h) => `"${h}"`)
    .join(', ');
  const reason =
    taskType === 'other'
      ? top[1] === 0
        ? 'no task keywords'
        : `weak signals only (best: ${top[0]} ${top[1]})`
      : `${taskType}: ${why}${s2 > 0 ? ` (next: ${second[0]} ${second[1]})` : ''}`;

  return {
    taskType,
    complexity,
    recommendedModel,
    confidence,
    reason,
    source: 'rules',
    scores,
    ...(fromRule ? { ruleModel: fromRule } : {}),
  };
}
