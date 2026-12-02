import type { AccountsConfig, RuntimeConfig } from '../config/schema.js';

/** TeamClaude's spellings for distributeSessions, as `teamclaude distribute` takes them. */
export type DistributeMode = 'off' | 'on' | 'adaptive' | 'load';

/**
 * The rotation settings CSR owns in TeamClaude's config. Everything else in
 * that file (accounts, tokens, routes, proxy key) is TeamClaude's.
 */
export interface RotationSettings {
  /** Ratio 0–1, one decimal of a percent (TeamClaude rounds to 0.1%). */
  switchThreshold: number;
  distributeSessions: DistributeMode;
  /** Seconds a request waits for an account when every one is spent; 0 = answer 429 at once. */
  holdSeconds: number;
  persistSessionAffinity: boolean;
  /** TeamClaude `proxy.usageHistory`: per-account usage in its own SQLite file, served at /teamclaude/usage. */
  usageHistory: boolean;
}

/** Keys TeamClaude reads only when the server starts. */
export const STARTUP_ONLY_KEYS: (keyof RotationSettings)[] = [
  'holdSeconds',
  'persistSessionAffinity',
  'usageHistory',
];

export function roundThreshold(ratio: number): number {
  return Math.round(ratio * 1000) / 1000;
}

/** The settings CSR's configuration asks for. */
export function desiredSettings(accounts: AccountsConfig, runtime: RuntimeConfig): RotationSettings {
  return {
    switchThreshold: roundThreshold(accounts.switchThreshold),
    distributeSessions: accounts.distributeSessions,
    holdSeconds: runtime.onAllExhausted === 'hold' ? accounts.holdSeconds : 0,
    persistSessionAffinity: accounts.persistSessionAffinity,
    usageHistory: accounts.usageHistory,
  };
}

/**
 * Read the same settings from TeamClaude's raw config, the way TeamClaude
 * itself interprets them. A value CSR cannot express (a per-bucket threshold
 * table) comes back as null, so it reads as different and is replaced.
 */
export function actualSettings(raw: Record<string, unknown>): {
  [K in keyof RotationSettings]: RotationSettings[K] | null;
} {
  const t = raw.switchThreshold;
  const d = raw.distributeSessions;
  let distribute: DistributeMode | null;
  if (d === undefined || d === null || d === false) distribute = 'off';
  else if (d === true) distribute = 'on';
  else if (typeof d === 'string') {
    const v = d.trim().toLowerCase();
    distribute =
      v === 'adaptive' || v === 'load' ? v : ['off', 'false', 'no', '0'].includes(v) ? 'off' : 'on';
  } else distribute = null;
  return {
    switchThreshold: typeof t === 'number' ? roundThreshold(t) : t === undefined ? 0.98 : null,
    distributeSessions: distribute,
    holdSeconds: typeof raw.holdSeconds === 'number' ? raw.holdSeconds : 0,
    persistSessionAffinity: raw.persistSessionAffinity === true,
    usageHistory: raw.usageHistory === true,
  };
}

export interface SettingChange<K extends keyof RotationSettings = keyof RotationSettings> {
  key: K;
  from: RotationSettings[K] | null;
  to: RotationSettings[K];
  /** Takes effect only after the proxy restarts. */
  startupOnly: boolean;
}

export function diffSettings(
  actual: ReturnType<typeof actualSettings>,
  desired: RotationSettings,
): SettingChange[] {
  const out: SettingChange[] = [];
  for (const key of Object.keys(desired) as (keyof RotationSettings)[]) {
    if (actual[key] !== desired[key]) {
      out.push({ key, from: actual[key], to: desired[key], startupOnly: STARTUP_ONLY_KEYS.includes(key) });
    }
  }
  return out;
}

/** `teamclaude threshold` takes a percentage, 1–100, to 0.1. */
export function thresholdPercentArg(ratio: number): string {
  return String(Math.round(ratio * 1000) / 10);
}

export function formatSettingValue(v: unknown): string {
  if (v === null) return '(custom)';
  return typeof v === 'string' ? v : JSON.stringify(v);
}
