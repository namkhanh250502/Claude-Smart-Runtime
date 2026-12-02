/**
 * Secret redaction. Applied to every log line and every error message CSR
 * prints, because the adapter shells out to TeamClaude whose output or config
 * could in principle contain Anthropic tokens.
 */

const PATTERNS: RegExp[] = [
  // Anthropic OAuth access/refresh tokens, API keys, admin keys: sk-ant-oat01-…, sk-ant-ort01-…, sk-ant-api03-…
  /sk-ant-[a-z]+\d*-[A-Za-z0-9_-]+/g,
  // TeamClaude proxy keys: tc-…
  /\btc-[A-Za-z0-9_-]{8,}/g,
  // Authorization headers rendered as text
  /(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
];

export const REDACTED = '[REDACTED]';

export function redactString(input: string): string {
  let out = input;
  for (const re of PATTERNS) {
    out = out.replace(re, (_m, prefix?: string) =>
      typeof prefix === 'string' && /bearer/i.test(prefix) ? `${prefix}${REDACTED}` : REDACTED,
    );
  }
  return out;
}

/** Object keys whose values are always dropped, whatever they contain. */
export const SECRET_KEYS = [
  'authorization',
  'accessToken',
  'refreshToken',
  'apiKey',
  'adminKey',
  'x-api-key',
  'proxy-authorization',
  'password',
  'token',
];

export function redactDeep(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[depth]';
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_KEYS.some((s) => s.toLowerCase() === k.toLowerCase())
        ? REDACTED
        : redactDeep(v, depth + 1);
    }
    return out;
  }
  return value;
}
