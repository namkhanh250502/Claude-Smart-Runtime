import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, parse, relative } from 'node:path';
import type { CheckResult, CheckStatus } from '../doctor/doctor.js';
import { claudeConfigDir } from '../session/transcript.js';
import type { CompactEvent } from './logs.js';

/**
 * `csr doctor context`: what Claude Code loads into every request before the
 * first prompt, from files only. Read-only: file sizes (stat), the project's
 * .mcp.json server names, and folder listings. ~/.claude.json is not read, so
 * user-scope MCP servers and plugins are not counted (the output says so).
 */
export interface ContextReportInput {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  claudeMdWarnBytes: number;
  compactions?: CompactEvent[];
}

const kb = (n: number) => `${(n / 1024).toFixed(1)} KB`;

function fileSize(p: string): number | null {
  try {
    const st = statSync(p);
    return st.isFile() ? st.size : null;
  } catch {
    return null;
  }
}

/** cwd and its parents, up to and including the filesystem root. */
function ancestors(cwd: string): string[] {
  const out: string[] = [];
  let dir = cwd;
  const root = parse(cwd).root;
  for (;;) {
    out.push(dir);
    if (dir === root) break;
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return out;
}

function countEntries(dir: string, pick: (name: string, isDir: boolean) => boolean): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => pick(d.name, d.isDirectory()))
      .map((d) => d.name);
  } catch {
    return [];
  }
}

export function contextReport(input: ContextReportInput): CheckResult[] {
  const out: CheckResult[] = [];
  const add = (name: string, status: CheckStatus, detail: string) => out.push({ name, status, detail });
  const cfg = claudeConfigDir(input.env);
  const warnAt = input.claudeMdWarnBytes;

  // Memory files Claude Code loads at startup: the user's, then from the root down to cwd.
  const memory: { path: string; size: number }[] = [];
  const g = fileSize(join(cfg, 'CLAUDE.md'));
  if (g !== null) memory.push({ path: join(cfg, 'CLAUDE.md'), size: g });
  for (const dir of ancestors(input.cwd).reverse()) {
    for (const f of ['CLAUDE.md', 'CLAUDE.local.md', join('.claude', 'CLAUDE.md')]) {
      const p = join(dir, f);
      if (p === join(cfg, 'CLAUDE.md')) continue;
      const s = fileSize(p);
      if (s !== null) memory.push({ path: p, size: s });
    }
  }
  const total = memory.reduce((n, m) => n + m.size, 0);
  for (const m of memory) {
    const rel = relative(input.cwd, m.path);
    const shown = rel && !rel.startsWith('..') ? rel : m.path;
    add('CLAUDE.md', m.size > warnAt ? 'warn' : 'ok', `${shown} ${kb(m.size)}`);
  }
  if (memory.length === 0) add('CLAUDE.md', 'info', 'none found');
  else
    add(
      'CLAUDE.md total',
      total > warnAt ? 'warn' : 'ok',
      `${kb(total)} in ${memory.length} file(s), sent with every request` +
        (total > warnAt
          ? ` (above context.claudeMdWarnBytes ${kb(warnAt)}: move rarely needed parts to files read on demand)`
          : '') +
        '; @imports inside them are not counted',
    );

  // Project MCP servers: names only, nothing else is read out of the file (it can hold env secrets).
  const mcpFile = ancestors(input.cwd)
    .map((d) => join(d, '.mcp.json'))
    .find((p) => existsSync(p));
  if (mcpFile) {
    try {
      const parsed = JSON.parse(readFileSync(mcpFile, 'utf8')) as { mcpServers?: Record<string, unknown> };
      const names = Object.keys(parsed.mcpServers ?? {});
      add(
        'mcp (project)',
        names.length > 5 ? 'warn' : 'ok',
        `${names.length} server(s) in ${mcpFile}${names.length ? `: ${names.join(', ')}` : ''}` +
          (names.length > 5 ? ' — each adds its tool definitions to the context' : ''),
      );
    } catch (err) {
      add('mcp (project)', 'warn', `${mcpFile} does not parse: ${(err as Error).message}`);
    }
  } else add('mcp (project)', 'info', 'no .mcp.json');
  add(
    'mcp (user)',
    'info',
    'not counted: they live in ~/.claude.json, which csr does not read (see `/context` in Claude Code)',
  );

  const projectClaude = ancestors(input.cwd)
    .map((d) => join(d, '.claude'))
    .find((p) => existsSync(p) && p !== cfg);
  const skillDirs = [join(cfg, 'skills'), ...(projectClaude ? [join(projectClaude, 'skills')] : [])];
  const agentDirs = [join(cfg, 'agents'), ...(projectClaude ? [join(projectClaude, 'agents')] : [])];
  const skills = skillDirs.flatMap((d) => countEntries(d, (_n, isDir) => isDir));
  const agents = agentDirs.flatMap((d) => countEntries(d, (n, isDir) => !isDir && n.endsWith('.md')));
  add(
    'skills',
    'info',
    `${skills.length} (user + project; only their descriptions load up front; plugins not counted)`,
  );
  add('agents', 'info', `${agents.length} (user + project; descriptions load up front)`);

  const events = input.compactions ?? [];
  if (events.length === 0) add('compactions', 'info', 'none recorded yet');
  for (const e of events) {
    const when = new Date(e.at).toISOString().replace('T', ' ').slice(0, 16);
    const before = e.tokensBefore ?? null;
    const after = e.tokensAfter ?? null;
    const delta =
      before !== null && after !== null
        ? `${before} → ${after} tokens (${before > 0 ? Math.round((1 - after / before) * 100) : 0}% smaller)`
        : `${before ?? '?'} → ${after ?? '?'} tokens`;
    add(
      'compaction',
      'info',
      `${when} ${e.trigger ?? '?'} session ${e.claudeSessionId.slice(0, 8)}: ${delta}, ` +
        `anchors ${e.anchorsChars ?? 0} chars, summary ${e.summaryChars ?? '?'} chars`,
    );
  }
  return out;
}
