import { readFileSync } from 'node:fs';

/** Version from package.json, found relative to this module in both src/ (tsx) and dist/ (bundle). */
export function csrVersion(): string {
  for (const rel of ['../package.json', '../../package.json']) {
    try {
      const pkg = JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8')) as {
        name?: string;
        version?: string;
      };
      if (pkg.name === 'claude-smart-runtime' && pkg.version) return pkg.version;
    } catch {
      /* try next */
    }
  }
  return '0.0.0';
}
