import { z } from 'zod';

/**
 * Configuration schema, one section per YAML file under ~/.csr/config/
 * (runtime.yaml, accounts.yaml, models.yaml, routing.yaml, context.yaml).
 * No section holds secrets: account tokens stay with TeamClaude.
 * Every field is documented in docs/CONFIGURATION.md.
 */

export const SCHEMA_VERSION = 1 as const;

const schemaVersion = z.literal(SCHEMA_VERSION).default(SCHEMA_VERSION);

export const modelAlias = z.string().min(1);

export const runtimeSchema = z
  .object({
    schemaVersion,
    /** How `claude` reaches the proxy. base-url = ANTHROPIC_BASE_URL only (TD-05); mitm = HTTPS_PROXY. */
    clientMode: z.enum(['base-url', 'mitm']).default('base-url'),
    /** What `csr` does when the proxy cannot be started: fail, or run `claude` directly (no rotation). */
    proxyDownPolicy: z.enum(['fail', 'direct']).default('fail'),
    /** What happens when every account is spent. notify = Claude Code gets the 429 with the reset time. */
    onAllExhausted: z.enum(['notify', 'hold']).default('notify'),
    /** How often (ms) `csr` polls the proxy during a session to record account switches; 0 = off. */
    statusPollMs: z.number().int().min(0).default(5000),
    /** Register csr's Claude Code hooks (session registry, tool ledger) for each run via --settings. */
    sessionHooks: z.boolean().default(true),
    /** Warn the model when the same side-effecting tool call repeats within this many minutes; 0 = off. */
    repeatWarnMinutes: z.number().int().min(0).max(1440).default(30),
    /** Path to the `claude` executable; resolved on PATH when omitted. */
    claudeBin: z.string().min(1).default('claude'),
    teamclaude: z
      .object({
        /** Pinned TeamClaude version installed under ~/.csr/vendor (TD-01). */
        version: z.string().default('1.1.32'),
        /** Port the proxy listens on (written into a new TeamClaude config; read from an existing one). */
        port: z.number().int().min(1024).max(65535).default(3456),
        /**
         * TeamClaude config file. null = <CSR_HOME>/teamclaude/teamclaude.json, which keeps
         * CSR's pool apart from any standalone teamclaude install and follows CSR_HOME.
         */
        configPath: z
          .string()
          .refine((p) => p.startsWith('/') || p.startsWith('~/'), {
            message: 'must be an absolute path or start with ~/ (it holds OAuth tokens)',
          })
          .nullable()
          .default(null),
        /** Milliseconds to wait for a started proxy to answer its status endpoint. */
        startTimeoutMs: z.number().int().positive().default(15_000),
      })
      .default({
        version: '1.1.32',
        port: 3456,
        configPath: null,
        startTimeoutMs: 15_000,
      }),
  })
  .strict();

export const accountsSchema = z
  .object({
    schemaVersion,
    /** Utilization (0.01–1) at which TeamClaude moves new requests off an account. */
    switchThreshold: z.number().min(0.01).max(1).default(0.98),
    /** Spread new sessions over equal-priority accounts. `true`/`false` mean on/off. */
    distributeSessions: z
      .preprocess(
        (v) => (v === true ? 'on' : v === false ? 'off' : v),
        z.enum(['off', 'on', 'adaptive', 'load']),
      )
      .default('off'),
    /** Keep conversation→account pins across proxy restarts (prompt-cache reuse). */
    persistSessionAffinity: z.boolean().default(true),
    /** With runtime.onAllExhausted: hold, how long a request waits for an account to free up. */
    holdSeconds: z.number().int().min(1).max(3600).default(120),
    /** `teamclaude import` shares Claude Code's own login and can break it (RESEARCH R2). */
    allowImport: z.boolean().default(false),
    /** TeamClaude's own per-account usage history (proxy.usageHistory), read by `csr usage`. */
    usageHistory: z.boolean().default(false),
  })
  .strict();

export const modelsSchema = z
  .object({
    schemaVersion,
    /** Model used when nothing else decides. null = let Claude Code use its own default. */
    default: modelAlias.nullable().default(null),
    fallbacks: z.array(modelAlias).max(3).default([]),
    aliases: z.record(z.string(), modelAlias).default({ quick: 'haiku', worker: 'sonnet', deep: 'opus' }),
  })
  .strict();

export const routingRuleSchema = z
  .object({
    taskType: z.string().min(1),
    match: z.array(z.string().min(1)).min(1),
    model: modelAlias,
    maxPromptChars: z.number().int().positive().optional(),
  })
  .strict();

export const routingSchema = z
  .object({
    schemaVersion,
    enabled: z.boolean().default(false),
    confidenceThreshold: z.number().min(0).max(1).default(0.7),
    perPromptHints: z.boolean().default(false),
    /** With routing on: pass the csr-quick/worker/deep subagents with `claude --agents`. */
    subagents: z.boolean().default(true),
    llmClassifier: z
      .object({
        enabled: z.boolean().default(false),
        model: modelAlias.default('haiku'),
        timeoutMs: z.number().int().positive().default(8000),
      })
      .default({ enabled: false, model: 'haiku', timeoutMs: 8000 }),
    rules: z.array(routingRuleSchema).default([]),
    taskOverrides: z.record(z.string(), modelAlias).default({}),
  })
  .strict();

export const contextSchema = z
  .object({
    schemaVersion,
    autoCompactPct: z.number().int().min(1).max(100).nullable().default(null),
    suggestCompactPct: z.number().int().min(1).max(100).default(70),
    preCompactTemplate: z.string().default('default'),
    anchorsMaxChars: z.number().int().positive().default(4000),
    claudeMdWarnBytes: z.number().int().positive().default(20_000),
    largeReadAdvisoryKB: z.number().int().min(0).default(0),
    compactHooks: z.boolean().default(true),
    statusLine: z.boolean().default(false),
  })
  .strict();

export const configSchema = z.object({
  runtime: runtimeSchema,
  accounts: accountsSchema,
  models: modelsSchema,
  routing: routingSchema,
  context: contextSchema,
});

export type RuntimeConfig = z.infer<typeof runtimeSchema>;
export type AccountsConfig = z.infer<typeof accountsSchema>;
export type ModelsConfig = z.infer<typeof modelsSchema>;
export type RoutingConfig = z.infer<typeof routingSchema>;
export type ContextConfig = z.infer<typeof contextSchema>;
export type ResolvedConfig = z.infer<typeof configSchema>;
export type ConfigSection = keyof ResolvedConfig;
export const CONFIG_SECTIONS: ConfigSection[] = ['runtime', 'accounts', 'models', 'routing', 'context'];
