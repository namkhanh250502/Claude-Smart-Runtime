import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, parse as parsePath, resolve } from 'node:path';
import { homedir } from 'node:os';
import YAML from 'yaml';
import { ConfigError } from '../errors.js';
import {
  CONFIG_SECTIONS,
  configSchema,
  SCHEMA_VERSION,
  type ConfigSection,
  type ResolvedConfig,
} from './schema.js';

export type ConfigSource = 'default' | 'global' | 'project' | 'env' | 'cli';

export interface ConfigProvenance {
  key: string;
  value: unknown;
  source: ConfigSource;
  file?: string;
}

export interface LoadOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Global config dir (~/.csr/config). */
  configDir: string;
  /** Overrides from CLI flags, as a partial config tree. */
  cli?: DeepPartial<RawConfig>;
}

export type RawConfig = Record<ConfigSection, Record<string, unknown>>;
type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };

export interface LoadedConfig {
  config: ResolvedConfig;
  provenance: Map<string, ConfigProvenance>;
  files: string[];
  warnings: string[];
}

/** Environment variables that override single config keys. */
export const ENV_OVERRIDES: Record<string, { key: string; parse: (v: string) => unknown }> = {
  CSR_CLIENT_MODE: { key: 'runtime.clientMode', parse: (v) => v },
  CSR_PROXY_DOWN_POLICY: { key: 'runtime.proxyDownPolicy', parse: (v) => v },
  CSR_CLAUDE_BIN: { key: 'runtime.claudeBin', parse: (v) => v },
  CSR_PROXY_PORT: { key: 'runtime.teamclaude.port', parse: (v) => Number(v) },
  CSR_TEAMCLAUDE_CONFIG: { key: 'runtime.teamclaude.configPath', parse: (v) => v },
  CSR_DEFAULT_MODEL: { key: 'models.default', parse: (v) => v },
  CSR_ROUTING_ENABLED: { key: 'routing.enabled', parse: (v) => v === '1' || v.toLowerCase() === 'true' },
};

/**
 * Keys a project `.csr/` directory may not set: a cloned repository would
 * otherwise choose the program `csr` executes or where OAuth tokens are
 * written. They come only from the global config, env or CLI. A key listed
 * here also covers everything below it.
 */
export const PROJECT_FORBIDDEN_KEYS = ['runtime.claudeBin', 'runtime.teamclaude', 'accounts.allowImport'];

/** Remove forbidden keys from one project section file; returns the dotted keys removed. */
function stripForbidden(section: string, data: Record<string, unknown>): string[] {
  const removed: string[] = [];
  for (const forbidden of PROJECT_FORBIDDEN_KEYS) {
    const [sec, ...rest] = forbidden.split('.');
    if (sec !== section || rest.length === 0) continue;
    let cur: Record<string, unknown> = data;
    for (const p of rest.slice(0, -1)) {
      const next = cur[p];
      if (!isPlainObject(next)) {
        cur = {};
        break;
      }
      cur = next;
    }
    const last = rest[rest.length - 1]!;
    if (Object.prototype.hasOwnProperty.call(cur, last)) {
      delete cur[last];
      removed.push(forbidden);
    }
  }
  return removed;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Deep merge where objects merge and arrays/scalars replace; records the source of each leaf. */
function mergeInto(
  target: Record<string, unknown>,
  src: Record<string, unknown>,
  prefix: string,
  source: ConfigSource,
  file: string | undefined,
  prov: Map<string, ConfigProvenance>,
): void {
  for (const [k, v] of Object.entries(src)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (isPlainObject(v) && isPlainObject(target[k])) {
      mergeInto(target[k] as Record<string, unknown>, v, key, source, file, prov);
    } else if (isPlainObject(v)) {
      target[k] = {};
      mergeInto(target[k] as Record<string, unknown>, v, key, source, file, prov);
    } else {
      target[k] = v;
      prov.set(key, { key, value: v, source, ...(file ? { file } : {}) });
    }
  }
}

function setPath(obj: Record<string, unknown>, dotted: string, value: unknown): void {
  const parts = dotted.split('.');
  let cur = obj;
  for (const p of parts.slice(0, -1)) {
    if (!isPlainObject(cur[p])) cur[p] = {};
    cur = cur[p] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]!] = value;
}

function readYaml(file: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = YAML.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new ConfigError(`Cannot parse ${file}: ${(err as Error).message}`);
  }
  if (parsed == null) return {};
  if (!isPlainObject(parsed)) throw new ConfigError(`${file} must contain a YAML mapping at the top level`);
  const version = parsed.schemaVersion;
  if (version !== undefined && version !== SCHEMA_VERSION) {
    throw new ConfigError(
      `${file} has schemaVersion ${String(version)}, this csr understands ${SCHEMA_VERSION}`,
      'Upgrade csr, or run `csr config migrate` once a migration exists.',
    );
  }
  return parsed;
}

/** Nearest `.csr/` directory from cwd upwards, stopping at the home directory or filesystem root. */
export function findProjectConfigDir(cwd: string, home: string = homedir()): string | null {
  let dir = resolve(cwd);
  const root = parsePath(dir).root;
  while (true) {
    const candidate = join(dir, '.csr');
    if (dir !== home && existsSync(candidate)) return candidate;
    if (dir === home || dir === root) return null;
    dir = dirname(dir);
  }
}

function collectDefaults(prov: Map<string, ConfigProvenance>): RawConfig {
  const defaults = configSchema.parse({
    runtime: {},
    accounts: {},
    models: {},
    routing: {},
    context: {},
  }) as unknown as RawConfig;
  const walk = (obj: Record<string, unknown>, prefix: string) => {
    for (const [k, v] of Object.entries(obj)) {
      const key = `${prefix}.${k}`;
      if (isPlainObject(v) && Object.keys(v).length > 0) walk(v, key);
      else prov.set(key, { key, value: v, source: 'default' });
    }
  };
  for (const s of CONFIG_SECTIONS) walk(defaults[s], s);
  return defaults;
}

export function loadConfig(opts: LoadOptions): LoadedConfig {
  const env = opts.env ?? process.env;
  const prov = new Map<string, ConfigProvenance>();
  const files: string[] = [];
  const warnings: string[] = [];
  const merged = collectDefaults(prov);

  const projectDir = findProjectConfigDir(opts.cwd);
  const layers: { dir: string | null; source: ConfigSource }[] = [
    { dir: opts.configDir, source: 'global' },
    {
      dir: projectDir && resolve(projectDir) !== resolve(opts.configDir) ? projectDir : null,
      source: 'project',
    },
  ];
  for (const { dir, source } of layers) {
    if (!dir) continue;
    for (const section of CONFIG_SECTIONS) {
      const file = join(dir, `${section}.yaml`);
      if (!existsSync(file)) continue;
      files.push(file);
      const data = readYaml(file);
      if (source === 'project') {
        for (const key of stripForbidden(section, data)) {
          warnings.push(
            `${file}: ignoring ${key} — a project config cannot set it; put it in ${opts.configDir} instead.`,
          );
        }
      }
      mergeInto(merged[section], data, section, source, file, prov);
    }
  }

  const envTree: Record<string, unknown> = {};
  for (const [name, { key, parse }] of Object.entries(ENV_OVERRIDES)) {
    const raw = env[name];
    if (raw === undefined || raw === '') continue;
    setPath(envTree, key, parse(raw));
  }
  mergeInto(merged as unknown as Record<string, unknown>, envTree, '', 'env', undefined, prov);
  if (opts.cli) mergeInto(merged as unknown as Record<string, unknown>, opts.cli, '', 'cli', undefined, prov);

  const result = configSchema.safeParse(merged);
  if (!result.success) {
    const lines = result.error.issues.map((issue) => {
      const key = issue.path.join('.');
      const p = prov.get(key);
      const where = p ? ` (from ${p.source}${p.file ? `: ${p.file}` : ''})` : '';
      return `  - ${key || '(root)'}: ${issue.message}${where}`;
    });
    throw new ConfigError(
      `Invalid configuration:\n${lines.join('\n')}`,
      'Fix the listed keys, then run `csr config validate`.',
    );
  }
  return { config: result.data, provenance: prov, files, warnings };
}

export function explainKey(loaded: LoadedConfig, key: string): ConfigProvenance | undefined {
  return loaded.provenance.get(key);
}
