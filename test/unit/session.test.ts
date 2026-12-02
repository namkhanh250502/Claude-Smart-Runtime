import { mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { handleHook, repeatWarning } from '../../src/hooks/handler.js';
import { formatSessionTable } from '../../src/cli/program.js';
import { hashToolInput, stableStringify, ToolLedger } from '../../src/session/ledger.js';
import { SessionRegistry } from '../../src/session/registry.js';
import { csrArgv, passthroughPicksSession, resolveResumeTarget } from '../../src/session/runner.js';
import { buildSessionSettings, shellQuote, writeSessionSettings } from '../../src/session/settings.js';
import { findTranscript, projectDirName } from '../../src/session/transcript.js';
import { openDb, schemaVersion } from '../../src/store/db.js';

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'csr-sess-')));

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe('csr.db', () => {
  it('creates the file at 600 with WAL, migrates once, and reopens cleanly', () => {
    const path = join(tmp(), 'home', 'csr.db');
    const db = openDb(path);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect((db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode).toBe('wal');
    expect(schemaVersion(db)).toBe(4);
    db.close();
    const again = openDb(path);
    expect(schemaVersion(again)).toBe(4);
    again.close();
  });

  it('refuses a database from a newer csr', () => {
    const path = join(tmp(), 'csr.db');
    const db = openDb(path);
    db.exec('PRAGMA user_version = 99');
    db.close();
    expect(() => openDb(path)).toThrow(/newer than this csr/);
  });
});

describe('session registry', () => {
  it('creates sessions whose Claude id starts equal to the csr id', () => {
    const r = new SessionRegistry(openDb(':memory:'));
    const s = r.create({ cwd: '/w', model: 'opus', pid: 42 });
    expect(s.claudeSessionId).toBe(s.csrId);
    expect(s.csrId).toMatch(/^[0-9a-f-]{36}$/);
    expect(s).toMatchObject({ status: 'running', model: 'opus', pid: 42, turns: 0 });
  });

  it('marks exits: code 0 exited, a signal or a signal-style code crashed', () => {
    const r = new SessionRegistry(openDb(':memory:'));
    const a = r.create({ cwd: '/w' });
    const b = r.create({ cwd: '/w' });
    const c = r.create({ cwd: '/w' });
    r.markExited(a.csrId, 0);
    r.markExited(b.csrId, null, 'SIGKILL');
    r.markExited(c.csrId, 137);
    expect(r.get(a.csrId)?.status).toBe('exited');
    expect(r.get(b.csrId)).toMatchObject({ status: 'crashed', exitSignal: 'SIGKILL' });
    expect(r.get(c.csrId)?.status).toBe('crashed');
  });

  it('finds by id, unique prefix or name, and explains ambiguity', () => {
    const r = new SessionRegistry(openDb(':memory:'));
    const a = r.create({ cwd: '/w', id: 'aaaa1111-0000-4000-8000-000000000001', name: 'feature-x' });
    r.create({ cwd: '/w', id: 'aaaa2222-0000-4000-8000-000000000002' });
    expect(r.find('aaaa1').csrId).toBe(a.csrId);
    expect(r.find('feature-x').csrId).toBe(a.csrId);
    expect(() => r.find('aaaa')).toThrow(/matches 2 sessions/);
    expect(() => r.find('zzz')).toThrow(/No session matches/);
    expect(() => r.find('%')).toThrow(/No session matches/); // LIKE wildcards are literal
  });

  it('returns the last session in a directory, else overall', () => {
    const c = clock();
    const r = new SessionRegistry(openDb(':memory:'), c.now);
    const here = r.create({ cwd: '/here' });
    c.advance(1000);
    const there = r.create({ cwd: '/there' });
    expect(r.last('/here')?.csrId).toBe(here.csrId);
    expect(r.last()?.csrId).toBe(there.csrId);
    expect(r.list({ cwd: '/here' })).toHaveLength(1);
  });

  it('follows /clear to a new Claude id and counts turns', () => {
    const r = new SessionRegistry(openDb(':memory:'));
    const s = r.create({ cwd: '/w' });
    r.touch(s.claudeSessionId, { turn: true });
    r.touch(s.claudeSessionId, { csrId: s.csrId, newClaudeSessionId: 'new-claude-id' });
    r.touch('new-claude-id', { turn: true });
    expect(r.get(s.csrId)).toMatchObject({ claudeSessionId: 'new-claude-id', turns: 2 });
    expect(r.byClaudeSessionId('new-claude-id')?.csrId).toBe(s.csrId);
  });

  it('marks sessions whose csr process is gone as crashed', () => {
    const r = new SessionRegistry(openDb(':memory:'));
    const dead = r.create({ cwd: '/w', pid: 111 });
    const alive = r.create({ cwd: '/w', pid: 222 });
    const gone = r.reconcile((pid) => pid === 222);
    expect(gone.map((s) => s.csrId)).toEqual([dead.csrId]);
    expect(r.get(dead.csrId)).toMatchObject({ status: 'crashed', endReason: 'csr-gone' });
    expect(r.get(alive.csrId)?.status).toBe('running');
  });
});

describe('tool ledger', () => {
  it('hashes inputs independent of key order and of Bash descriptions', () => {
    expect(stableStringify({ b: 1, a: [{ d: 2, c: 3 }] })).toBe('{"a":[{"c":3,"d":2}],"b":1}');
    expect(hashToolInput('Bash', { command: 'make deploy', description: 'ship it' })).toBe(
      hashToolInput('Bash', { description: 'deploy again', command: 'make deploy' }),
    );
    expect(hashToolInput('Bash', { command: 'a' })).not.toBe(hashToolInput('Bash', { command: 'b' }));
    expect(hashToolInput('Write', { x: 1 })).not.toBe(hashToolInput('Edit', { x: 1 }));
  });

  it('stores hashes only, never the input, and looks back within a window per session', () => {
    const c = clock();
    const db = openDb(':memory:');
    const l = new ToolLedger(db, c.now);
    l.record('s1', 'Bash', { command: 'curl -H "Authorization: Bearer sk-ant-secret" x' }, 'toolu_1');
    const dump = JSON.stringify(db.prepare('SELECT * FROM tool_ledger').all());
    expect(dump).not.toMatch(/curl|secret/);
    c.advance(5 * 60_000);
    const input = { command: 'curl -H "Authorization: Bearer sk-ant-secret" x' };
    expect(l.previous('s1', 'Bash', input, 10 * 60_000)).toHaveLength(1);
    expect(l.previous('s1', 'Bash', input, 60_000)).toHaveLength(0);
    expect(l.previous('s2', 'Bash', input, 10 * 60_000)).toHaveLength(0);
  });
});

describe('hook handler', () => {
  function deps(windowMin = 30) {
    const c = clock();
    const db = openDb(':memory:');
    const registry = new SessionRegistry(db, c.now);
    const ledger = new ToolLedger(db, c.now);
    return { c, registry, ledger, d: { registry, ledger, repeatWindowMs: windowMin * 60_000, now: c.now } };
  }

  it('warns before a repeated side-effecting call, without blocking it (TEST #16)', () => {
    const { c, d } = deps();
    const call = {
      session_id: 's1',
      tool_name: 'Bash',
      tool_input: { command: 'make deploy' },
      tool_use_id: 't1',
    };
    expect(handleHook('pre-tool-use', call, d).stdout).toBe('');
    handleHook('post-tool-use', call, d);
    c.advance(2 * 60_000);
    const out = JSON.parse(handleHook('pre-tool-use', { ...call, tool_use_id: 't2' }, d).stdout) as {
      hookSpecificOutput: Record<string, string>;
    };
    expect(out.hookSpecificOutput.hookEventName).toBe('PreToolUse');
    expect(out.hookSpecificOutput.additionalContext).toMatch(/already ran successfully once .*2 minutes ago/);
    expect(out.hookSpecificOutput).not.toHaveProperty('permissionDecision');
  });

  it('ignores read-only tools and other sessions', () => {
    const { d } = deps();
    const read = { session_id: 's1', tool_name: 'Read', tool_input: { file_path: '/x' } };
    handleHook('post-tool-use', read, d);
    expect(handleHook('pre-tool-use', read, d).stdout).toBe('');
    handleHook('post-tool-use', { session_id: 's1', tool_name: 'Write', tool_input: { file_path: '/x' } }, d);
    expect(
      handleHook('pre-tool-use', { session_id: 's2', tool_name: 'Write', tool_input: { file_path: '/x' } }, d)
        .stdout,
    ).toBe('');
    expect(
      handleHook('pre-tool-use', { session_id: 's1', tool_name: 'mcp__db__query', tool_input: {} }, d).stdout,
    ).toBe('');
  });

  it('updates the registry on start/stop/end and tolerates input without a session', () => {
    const { registry, d } = deps();
    const s = registry.create({ cwd: '/w' });
    handleHook(
      'session-start',
      { session_id: 'after-clear', source: 'clear' },
      { ...d, csrSessionId: s.csrId },
    );
    handleHook('stop', { session_id: 'after-clear' }, d);
    handleHook('session-end', { session_id: 'after-clear', reason: 'prompt_input_exit' }, d);
    expect(registry.get(s.csrId)).toMatchObject({
      claudeSessionId: 'after-clear',
      turns: 1,
      endReason: 'prompt_input_exit',
    });
    expect(handleHook('stop', {}, d)).toEqual({ stdout: '', note: 'no session_id' });
  });

  it('words the warning for several repeats', () => {
    expect(repeatWarning('Bash', 3, 0, 20_000)).toMatch(/3 times .*less than a minute ago/);
  });
});

describe('per-run settings', () => {
  it('quotes paths for the shell, including spaces and apostrophes', () => {
    expect(shellQuote("/Users/a/Khanhnn's Mac/cli.js")).toBe(`'/Users/a/Khanhnn'\\''s Mac/cli.js'`);
  });

  it('registers the five hooks with matchers and timeouts; no pre-tool hook when the window is 0', () => {
    const s = buildSessionSettings({ csrCommand: ['/n/node', '/p/cli.js'], repeatWindowMinutes: 30 }) as {
      hooks: Record<string, { matcher?: string; hooks: { command: string; timeout: number }[] }[]>;
    };
    expect(Object.keys(s.hooks).sort()).toEqual([
      'PostToolUse',
      'PreToolUse',
      'SessionEnd',
      'SessionStart',
      'Stop',
    ]);
    expect(s.hooks.PreToolUse![0]!.matcher).toBe('Bash|Write|Edit|MultiEdit|NotebookEdit|mcp__.*');
    expect(s.hooks.PreToolUse![0]!.hooks[0]!.command).toBe(
      `'/n/node' '/p/cli.js' hook pre-tool-use --window 30`,
    );
    expect(s.hooks.Stop![0]!.hooks[0]!.timeout).toBe(10);
    const off = buildSessionSettings({ csrCommand: ['csr'], repeatWindowMinutes: 0 }) as { hooks: object };
    expect(off.hooks).not.toHaveProperty('PreToolUse');
  });

  it('writes ~/.csr/sessions/<id>/settings.json at 600', () => {
    const p = writeSessionSettings(join(tmp(), 'sessions'), 'abc', { hooks: {} });
    expect(p).toMatch(/sessions\/abc\/settings\.json$/);
    expect(statSync(p).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(p, 'utf8'))).toEqual({ hooks: {} });
  });

  it('lets CSR_HOOK_ARGV override how hooks call csr', () => {
    expect(csrArgv({ CSR_HOOK_ARGV: '["/x/node","/y/cli.js"]' })).toEqual(['/x/node', '/y/cli.js']);
  });

  it("leaves the session to claude's own --resume/--continue/--session-id", () => {
    expect(passthroughPicksSession(['--resume', 'x'])).toBe(true);
    expect(passthroughPicksSession(['--session-id=abc'])).toBe(true);
    expect(passthroughPicksSession(['--verbose'])).toBe(false);
  });
});

describe('transcripts and resume (TEST #10)', () => {
  it('encodes the directory the way Claude Code does', () => {
    expect(projectDirName("/no/such/Khanhnn's MacBook Pro/x.y")).toBe('-no-such-Khanhnn-s-MacBook-Pro-x-y');
  });

  function claudeHome(cwd: string, id: string, where?: string) {
    const home = tmp();
    const dir = join(home, '.claude', 'projects', where ?? projectDirName(cwd));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${id}.jsonl`), '{}\n');
    return { HOME: home };
  }

  it('finds a transcript where Claude Code puts it, or anywhere under projects/', () => {
    const cwd = tmp();
    expect(findTranscript('abc', cwd, claudeHome(cwd, 'abc'))).toMatch(/abc\.jsonl$/);
    expect(findTranscript('abc', cwd, claudeHome(cwd, 'abc', 'renamed-dir'))).toMatch(
      /renamed-dir\/abc\.jsonl$/,
    );
    expect(findTranscript('../etc', cwd, claudeHome(cwd, 'abc'))).toBeNull();
  });

  it('resumes the last session here, refusing one without a transcript or still running', () => {
    const cwd = tmp();
    const r = new SessionRegistry(openDb(':memory:'));
    const s = r.create({ cwd, pid: 999_999 });
    r.markExited(s.csrId, 0);
    expect(() => resolveResumeTarget(r, undefined, cwd, { HOME: tmp() })).toThrow(
      /no transcript for session/,
    );
    const env = claudeHome(cwd, s.claudeSessionId);
    expect(resolveResumeTarget(r, undefined, cwd, env).csrId).toBe(s.csrId);
    r.markRunning(s.csrId, process.ppid); // a live process that is not this one
    expect(() => resolveResumeTarget(r, s.csrId.slice(0, 8), cwd, env)).toThrow(/still running/);
  });

  it('renders the session table', () => {
    const r = new SessionRegistry(openDb(':memory:'), () => 0);
    const s = r.create({ cwd: '/w', model: 'opus' });
    r.markExited(s.csrId, 2);
    expect(formatSessionTable(r.list(), 90_000)).toMatch(
      new RegExp(`${s.csrId.slice(0, 8)}\\s+exited 2\\s+2m ago\\s+0\\s+opus\\s+—\\s+/w`),
    );
    expect(formatSessionTable([])).toMatch(/Start one with: csr/);
  });
});
