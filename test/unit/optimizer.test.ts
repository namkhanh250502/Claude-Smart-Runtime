import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { handleHook, type HookDeps } from '../../src/hooks/handler.js';
import { contextReport } from '../../src/optimizer/doctor-context.js';
import { extractAnchors, formatAnchors, readTail } from '../../src/optimizer/anchors.js';
import { anchorsPath } from '../../src/optimizer/hooks.js';
import { CompactLog, ReadLog } from '../../src/optimizer/logs.js';
import { renderStatusLine } from '../../src/optimizer/statusline.js';
import {
  cap,
  DEFAULT_TEMPLATE,
  loadTemplate,
  PRECOMPACT_MAX_CHARS,
  preCompactInstructions,
} from '../../src/optimizer/template.js';
import { ToolLedger } from '../../src/session/ledger.js';
import { SessionRegistry } from '../../src/session/registry.js';
import { optimizerSettings } from '../../src/session/runner.js';
import { buildSessionSettings } from '../../src/session/settings.js';
import { openDb } from '../../src/store/db.js';
import { configSchema } from '../../src/config/schema.js';

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'csr-opt-')));
const SID = '11111111-2222-3333-4444-555555555555';
const FAKE_TOKEN = 'sk-ant-oat01-' + 'x'.repeat(40);

const line = (o: object) => JSON.stringify(o);
function transcript(at: (n: number) => string): string {
  return [
    line({
      type: 'user',
      message: { role: 'user', content: 'Fix the login bug in auth.ts' },
      timestamp: at(0),
    }),
    line({
      type: 'user',
      isMeta: true,
      message: { role: 'user', content: 'injected caveat' },
      timestamp: at(1),
    }),
    line({
      type: 'user',
      message: { role: 'user', content: '<command-name>/model</command-name>' },
      timestamp: at(1),
    }),
    line({
      type: 'assistant',
      timestamp: at(2),
      message: {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/w/src/auth.ts' } },
          { type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: '/w/src/auth.ts' } },
          { type: 'tool_use', id: 't3', name: 'Read', input: { file_path: '/w/README.md' } },
        ],
        usage: { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 },
      },
    }),
    line({
      type: 'user',
      timestamp: at(3),
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 't4',
            is_error: true,
            content: `\nnpm test failed: token ${FAKE_TOKEN} rejected\nmore`,
          },
        ],
      },
    }),
    'not json {',
    line({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: `Use key ${FAKE_TOKEN}` }] },
    }),
    line({
      type: 'assistant',
      timestamp: at(5),
      message: { role: 'assistant', content: [], usage: { input_tokens: 5, cache_read_input_tokens: 3000 } },
    }),
  ].join('\n');
}
const iso = (n: number) => new Date(1_700_000_000_000 + n * 1000).toISOString();

describe('anchors', () => {
  it('extracts user requests, changed/read files, errors and context size; redacts tokens', () => {
    const a = extractAnchors(transcript(iso));
    expect(a.userRequests).toEqual(['Fix the login bug in auth.ts', expect.stringMatching(/^Use key /)]);
    expect(a.filesChanged).toEqual(['/w/src/auth.ts']);
    expect(a.filesRead).toEqual(['/w/README.md']); // auth.ts is listed as changed
    expect(a.errors).toEqual([expect.stringMatching(/^npm test failed/)]);
    expect(a.lastContextTokens).toBe(3005);
    expect(JSON.stringify(a)).not.toContain('sk-ant');
  });

  it('with `since`, measures the first reply after it', () => {
    const a = extractAnchors(transcript(iso), { since: Date.parse(iso(1)) });
    expect(a.lastContextTokens).toBe(1210);
  });

  it('formats within the limit, dropping files read first', () => {
    const a = extractAnchors(transcript(iso));
    const full = formatAnchors(a, 10_000);
    expect(full).toContain('### Files changed in this session\n- /w/src/auth.ts');
    expect(full).toContain('### Files read');
    const small = formatAnchors(a, full.length - 5);
    expect(small.length).toBeLessThanOrEqual(full.length - 5);
    expect(small).not.toContain('README.md');
    expect(small).toContain('auth.ts');
    expect(formatAnchors(a, 20).length).toBeLessThanOrEqual(20);
  });

  it('reads only the tail of a big transcript, from a line boundary', () => {
    const p = join(tmp(), 't.jsonl');
    writeFileSync(p, `${'a'.repeat(100)}\n${'b'.repeat(10)}\nlast\n`);
    expect(readTail(p, 20)).toBe(`${'b'.repeat(10)}\nlast\n`);
    expect(readTail(p)).toContain('aaa');
  });
});

describe('PreCompact template', () => {
  it('loads default or a file, falling back to default', () => {
    const d = tmp();
    writeFileSync(join(d, 't.md'), 'Custom sections');
    expect(loadTemplate('default')).toBe(DEFAULT_TEMPLATE);
    expect(loadTemplate(join(d, 't.md'))).toBe('Custom sections');
    expect(loadTemplate(join(d, 'missing.md'))).toBe(DEFAULT_TEMPLATE);
  });

  it('keeps instructions under Claude Code’s 10k limit', () => {
    const out = preCompactInstructions(DEFAULT_TEMPLATE, 'x'.repeat(50_000));
    expect(out.length).toBeLessThanOrEqual(PRECOMPACT_MAX_CHARS);
    expect(out.startsWith(DEFAULT_TEMPLATE)).toBe(true);
    expect(out).toContain('trimmed by csr');
    expect(preCompactInstructions('T', '')).toBe('T');
    expect(cap('abc', 10)).toBe('abc');
  });
});

function setup() {
  const dir = tmp();
  const db = openDb(join(dir, 'csr.db'));
  let t = Date.parse(iso(10));
  const now = () => t;
  const deps: HookDeps = {
    registry: new SessionRegistry(db, now),
    ledger: new ToolLedger(db, now),
    repeatWindowMs: 0,
    now,
    optimizer: {
      sessionsDir: join(dir, 'sessions'),
      compactLog: new CompactLog(db, now),
      readLog: new ReadLog(db, now),
      template: 'default',
      anchorsMaxChars: 4000,
      readAdvisoryKB: 1,
    },
  };
  return { dir, db, deps, advance: (ms: number) => (t += ms), now };
}

describe('compaction hooks (TEST #14, #15)', () => {
  it('PreCompact prints template + anchors, saves them; SessionStart(compact) re-injects; tokens measured', () => {
    const { dir, deps, advance, db } = setup();
    const tp = join(dir, 't.jsonl');
    writeFileSync(tp, transcript(iso));
    const base = { session_id: SID, cwd: dir, transcript_path: tp };

    const pre = handleHook('pre-compact', { ...base, trigger: 'auto' }, deps);
    expect(pre.stdout.startsWith(DEFAULT_TEMPLATE)).toBe(true);
    expect(pre.stdout).toContain('Fix the login bug in auth.ts');
    expect(pre.stdout).not.toContain('sk-ant');
    const saved = anchorsPath(deps.optimizer!.sessionsDir, undefined, SID)!;
    expect(statSync(saved).mode & 0o777).toBe(0o600);
    expect(readFileSync(saved, 'utf8')).toContain('/w/src/auth.ts');

    handleHook('post-compact', { ...base, trigger: 'auto', compact_summary: 'S'.repeat(321) }, deps);

    const start = handleHook('session-start', { ...base, source: 'compact' }, deps);
    const ctx = JSON.parse(start.stdout) as { hookSpecificOutput: { additionalContext: string } };
    expect(ctx.hookSpecificOutput.additionalContext).toContain('/w/src/auth.ts');
    expect(handleHook('session-start', { ...base, source: 'startup' }, deps).stdout).toBe('');

    // After a manual /compact the anchors are already in the context (the PreCompact output stays as its stdout).
    const SID2 = '99999999-2222-3333-4444-555555555555';
    const manual = { ...base, session_id: SID2 };
    handleHook('pre-compact', { ...manual, trigger: 'manual' }, deps);
    expect(handleHook('session-start', { ...manual, source: 'compact' }, deps).stdout).toBe('');

    // First reply after the compaction: smaller context.
    advance(60_000);
    writeFileSync(
      tp,
      `${transcript(iso)}\n${line({
        type: 'assistant',
        timestamp: new Date(deps.now!()).toISOString(),
        message: {
          role: 'assistant',
          content: [],
          usage: { input_tokens: 7, cache_creation_input_tokens: 400 },
        },
      })}\n`,
    );
    expect(handleHook('stop', base, deps).note).toBe('tokens after compact: 407');
    const [e] = new CompactLog(db).list({ claudeSessionId: SID });
    expect(e).toMatchObject({
      trigger: 'auto',
      tokensBefore: 3005,
      tokensAfter: 407,
      summaryChars: 321,
      claudeSessionId: SID,
    });
    expect(e!.anchorsChars).toBeGreaterThan(0);
    // Already measured: the next Stop does nothing.
    expect(handleHook('stop', base, deps).note).toBeUndefined();
  });

  it('does nothing without optimizer deps, and survives a missing transcript', () => {
    const { deps, dir } = setup();
    const { optimizer, ...plain } = deps;
    expect(handleHook('pre-compact', { session_id: SID, trigger: 'auto' }, plain).stdout).toBe('');
    const out = handleHook(
      'pre-compact',
      { session_id: SID, cwd: dir, transcript_path: join(dir, 'nope.jsonl'), trigger: 'auto' },
      { ...plain, optimizer: optimizer! },
    );
    expect(out.stdout).toBe(DEFAULT_TEMPLATE);
  });

  it('rejects unsafe ids as folder names', () => {
    expect(anchorsPath('/s', '../x', '../y')).toBeNull();
    expect(anchorsPath('/s', 'abc-1', SID)).toBe('/s/abc-1/anchors.md');
  });
});

describe('large-Read advisory', () => {
  it('advises on a whole re-read of the same unchanged file, not after a change or a compaction', () => {
    const { dir, deps, advance } = setup();
    const f = join(dir, 'big.txt');
    writeFileSync(f, 'x'.repeat(2048));
    const read = { session_id: SID, cwd: dir, tool_name: 'Read', tool_input: { file_path: f } };

    expect(handleHook('pre-tool-use', read, deps).stdout).toBe('');
    expect(handleHook('post-tool-use', read, deps).note).toBe('large read');
    advance(1000);
    const again = JSON.parse(handleHook('pre-tool-use', read, deps).stdout) as {
      hookSpecificOutput: { additionalContext: string };
    };
    expect(again.hookSpecificOutput.additionalContext).toMatch(/unchanged since you read it/);
    expect(again.hookSpecificOutput.additionalContext).not.toContain(f); // no path echoed back

    // A partial read is fine.
    const partial = { ...read, tool_input: { file_path: f, offset: 10, limit: 5 } };
    expect(handleHook('pre-tool-use', partial, deps).stdout).toBe('');

    // Changed file: no advice.
    utimesSync(f, new Date(), new Date(Date.now() + 5000));
    expect(handleHook('pre-tool-use', read, deps).stdout).toBe('');

    // Read again, then compacted: the content left the context, so re-reading is right.
    handleHook('post-tool-use', read, deps);
    advance(1000);
    handleHook('pre-compact', { session_id: SID, cwd: dir, trigger: 'auto' }, deps);
    advance(1000);
    expect(handleHook('pre-tool-use', read, deps).stdout).toBe('');

    // Small files are ignored.
    const small = join(dir, 'small.txt');
    writeFileSync(small, 'tiny');
    const s = { ...read, tool_input: { file_path: small } };
    handleHook('post-tool-use', s, deps);
    expect(handleHook('pre-tool-use', s, deps).stdout).toBe('');
  });

  it('stores only a hash of the path', () => {
    const { dir, deps, db } = setup();
    const f = join(dir, 'secret-project-name.txt');
    writeFileSync(f, 'x'.repeat(2048));
    handleHook(
      'post-tool-use',
      { session_id: SID, cwd: dir, tool_name: 'Read', tool_input: { file_path: f } },
      deps,
    );
    const rows = db.prepare('SELECT * FROM read_log').all();
    expect(JSON.stringify(rows)).not.toContain('secret-project-name');
    expect(rows).toHaveLength(1);
  });
});

describe('settings for the optimizer', () => {
  const config = configSchema.parse({ runtime: {}, accounts: {}, models: {}, routing: {}, context: {} });

  it('registers PreCompact/PostCompact with their arguments; Read hooks only when the advisory is on', () => {
    const opt = optimizerSettings(config.context, '/w')!;
    expect(opt).toEqual({ template: 'default', anchorsMaxChars: 4000, readAdvisoryKB: 0 });
    const s = buildSessionSettings({ csrCommand: ['csr'], repeatWindowMinutes: 30, optimizer: opt }) as {
      hooks: Record<string, { matcher?: string; hooks: { command: string }[] }[]>;
      statusLine?: unknown;
    };
    expect(s.hooks.PreCompact![0]!.hooks[0]!.command).toBe(
      "'csr' hook pre-compact --anchors-max 4000 --read-kb 0 --template 'default'",
    );
    expect(s.hooks.PostCompact![0]!.hooks[0]!.command).toContain('hook post-compact --anchors-max 4000');
    expect(s.hooks.SessionStart![0]!.hooks[0]!.command).toContain('--anchors-max 4000');
    expect(s.hooks.PreToolUse!.map((h) => h.matcher)).not.toContain('Read');
    expect(s.statusLine).toBeUndefined();

    const on = buildSessionSettings({
      csrCommand: ['csr'],
      repeatWindowMinutes: 0,
      optimizer: { ...opt, readAdvisoryKB: 64 },
      statusLine: { suggestPct: 80 },
    }) as typeof s;
    expect(on.hooks.PreToolUse!.map((h) => h.matcher)).toEqual(['Read']);
    expect(on.hooks.PostToolUse!.map((h) => h.matcher)).toContain('Read');
    expect(on.statusLine).toMatchObject({ type: 'command', command: "'csr' statusline --suggest-pct 80" });
  });

  it('resolves a template path against the launch directory, and is off with compactHooks: false', () => {
    expect(optimizerSettings({ ...config.context, preCompactTemplate: 'tpl.md' }, '/w')!.template).toBe(
      '/w/tpl.md',
    );
    expect(optimizerSettings({ ...config.context, compactHooks: false }, '/w')).toBeUndefined();
    const plain = buildSessionSettings({ csrCommand: ['csr'], repeatWindowMinutes: 30 }) as {
      hooks: Record<string, unknown>;
    };
    expect(plain.hooks.PreCompact).toBeUndefined();
  });
});

describe('statusline', () => {
  it('shows model, context % with a /compact suggestion, and quota when present', () => {
    expect(
      renderStatusLine(
        {
          model: { id: 'claude-opus-5-5', display_name: 'Opus' },
          context_window: { used_percentage: 72.4 },
          rate_limits: { five_hour: { used_percentage: 41.6 }, seven_day: { used_percentage: 12 } },
        },
        70,
      ),
    ).toBe('csr · Opus · ctx 72% · /compact suggested · 5h 42% 7d 12%');
    expect(renderStatusLine({ model: { id: 'm' }, context_window: { used_percentage: 10 } }, 70)).toBe(
      'csr · m · ctx 10%',
    );
    expect(renderStatusLine({ context_window: { used_percentage: null } }, 70)).toBe('csr');
    expect(renderStatusLine('garbage', 70)).toBe('csr');
  });
});

describe('doctor context', () => {
  it('sizes CLAUDE.md files, names project MCP servers without their config, counts skills/agents', () => {
    const root = tmp();
    const cfg = join(root, 'claude-config');
    const work = join(root, 'repo', 'pkg');
    mkdirSync(join(cfg, 'skills', 'one'), { recursive: true });
    mkdirSync(join(cfg, 'agents'), { recursive: true });
    writeFileSync(join(cfg, 'agents', 'a.md'), 'x');
    writeFileSync(join(cfg, 'CLAUDE.md'), 'global');
    mkdirSync(join(root, 'repo', '.claude', 'skills', 'two'), { recursive: true });
    mkdirSync(work, { recursive: true });
    writeFileSync(join(root, 'repo', 'CLAUDE.md'), 'y'.repeat(3000));
    writeFileSync(join(work, 'CLAUDE.local.md'), 'z');
    writeFileSync(
      join(root, 'repo', '.mcp.json'),
      JSON.stringify({ mcpServers: { db: { env: { PASSWORD: 'hunter2' } }, web: {} } }),
    );

    const checks = contextReport({
      cwd: work,
      env: { CLAUDE_CONFIG_DIR: cfg },
      claudeMdWarnBytes: 2000,
      compactions: [
        {
          id: 1,
          at: 0,
          csrId: null,
          claudeSessionId: SID,
          trigger: 'auto',
          anchorsChars: 100,
          summaryChars: 900,
          tokensBefore: 150_000,
          tokensAfter: 30_000,
        },
      ],
    });
    const text = JSON.stringify(checks);
    expect(text).not.toContain('hunter2');
    expect(checks.filter((c) => c.name === 'CLAUDE.md')).toHaveLength(3);
    expect(checks.find((c) => c.name === 'CLAUDE.md total')).toMatchObject({ status: 'warn' });
    expect(checks.find((c) => c.name === 'mcp (project)')!.detail).toMatch(/2 server\(s\).*db, web/);
    expect(checks.find((c) => c.name === 'skills')!.detail).toMatch(/^2 /);
    expect(checks.find((c) => c.name === 'agents')!.detail).toMatch(/^1 /);
    expect(checks.find((c) => c.name === 'compaction')!.detail).toMatch(
      /150000 → 30000 tokens \(80% smaller\)/,
    );
  });
});
