import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CompactLog } from '../../src/optimizer/logs.js';
import { ToolLedger } from '../../src/session/ledger.js';
import type { UsageReport } from '../../src/usage/report.js';
import { UsageStore } from '../../src/usage/tracker.js';
import { SessionRegistry } from '../../src/session/registry.js';
import { findTranscript } from '../../src/session/transcript.js';
import { openDb } from '../../src/store/db.js';
import { FAKE_API_KEY, startMockClaudeApi, type MockClaudeApi } from '../helpers/mock-claude-api.js';
import { fakeAccount, freePort, hasVendoredTeamClaude, VENDOR_DIR } from '../helpers/sandbox.js';

/**
 * End to end with the real Claude Code CLI. Isolation: a temporary HOME and
 * CLAUDE_CONFIG_DIR (the user's ~/.claude is never read), a made-up API key,
 * and every request goes to a mock on 127.0.0.1 — the mock records any other
 * credential, and each test asserts there was none.
 */
const CLI = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
const MCP_SERVER = fileURLToPath(new URL('../helpers/mock-mcp-server.mjs', import.meta.url));
const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');
const hasClaude = spawnSync('claude', ['--version'], { stdio: 'ignore' }).status === 0;

interface Env {
  root: string;
  home: string;
  work: string;
  csrHome: string;
  env: NodeJS.ProcessEnv;
}

function makeEnv(apiUrl: string): Env {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'csr-e2e-')));
  const home = join(root, 'home');
  const work = join(root, "work dir's");
  const csrHome = join(home, '.csr');
  mkdirSync(work, { recursive: true });
  mkdirSync(join(csrHome, 'config'), { recursive: true, mode: 0o700 });
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    CSR_HOME: csrHome,
    TERM: 'dumb',
    ANTHROPIC_API_KEY: FAKE_API_KEY,
    ANTHROPIC_BASE_URL: apiUrl,
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
  return { root, home, work, csrHome, env };
}

function csr(
  e: Env,
  args: string[],
  cwd = e.work,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      env: e.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    const timer = setTimeout(() => child.kill('SIGKILL'), 100_000);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

const msgText = (r: { text: string }) => r.text;

/** What the mock reported, summed the way `csr usage` sums it. */
function sumUsage(
  reqs: { usage?: { input: number; output: number; cacheRead: number; cacheWrite: number } }[],
) {
  const done = reqs.filter((r) => r.usage);
  const t = { requests: done.length, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tokens: 0 };
  for (const { usage: u } of done) {
    t.input += u!.input;
    t.output += u!.output;
    t.cacheRead += u!.cacheRead;
    t.cacheWrite += u!.cacheWrite;
    t.tokens += u!.input + u!.output + u!.cacheRead + u!.cacheWrite;
  }
  return t;
}

describe.skipIf(!hasClaude)('real Claude Code through csr (mock API, temp HOME)', () => {
  let api: MockClaudeApi;
  let e: Env;

  beforeEach(async () => {
    api = await startMockClaudeApi();
    e = makeEnv(api.url);
  });
  afterEach(async () => {
    await csr(e, ['proxy', 'stop']).catch(() => undefined);
    expect(api.foreignCredentials).toEqual([]);
    await api.close();
    rmSync(e.root, { recursive: true, force: true });
  });

  it('registers the session, then `csr resume --last` reopens the same conversation in its directory (TEST #9, #10)', async () => {
    api.script = (n) => ({ kind: 'text', text: n === 1 ? 'first answer' : 'second answer' });
    const first = await csr(e, ['--direct', '--', '-p', 'remember the word avocado']);
    expect(first.stderr).not.toMatch(/error/i);
    expect(first.code).toBe(0);
    expect(first.stdout).toContain('first answer');

    const db = openDb(join(e.csrHome, 'csr.db'));
    const registry = new SessionRegistry(db);
    const [s] = registry.list({ limit: 5 });
    expect(s).toMatchObject({ status: 'exited', exitCode: 0, cwd: e.work, turns: 1 });
    expect(findTranscript(s!.claudeSessionId, e.work, e.env)).not.toBeNull();

    // Resume from another directory: csr goes back to the session's own.
    const second = await csr(e, ['resume', '--last', '--direct', '--', '-p', 'what was the word?'], e.home);
    expect(second.code).toBe(0);
    expect(second.stdout).toContain('second answer');
    expect(second.stderr).toContain(`resuming ${s!.csrId.slice(0, 8)}`);
    const resumedReq = api.mainRequests().at(-1)!;
    expect(msgText(resumedReq)).toContain('remember the word avocado');
    const after = new SessionRegistry(openDb(join(e.csrHome, 'csr.db'))).get(s!.csrId)!;
    expect(after).toMatchObject({ status: 'exited', turns: 2, claudeSessionId: s!.claudeSessionId });
    expect(registry.list({ limit: 5 })).toHaveLength(1);

    const missing = await csr(e, ['resume', 'zzzz', '--direct']);
    expect(missing.code).toBe(6);
    expect(missing.stderr).toMatch(/No session matches "zzzz"/);
  });

  it('warns the model when it repeats a side-effecting command (TEST #16)', async () => {
    api.script = (n) =>
      n <= 2
        ? { kind: 'tool_use', name: 'Bash', input: { command: 'echo side-effect', description: `run ${n}` } }
        : { kind: 'text', text: 'done' };
    const res = await csr(e, ['--direct', '--', '-p', 'run it', '--allowedTools', 'Bash(echo:*)']);
    expect(res.code).toBe(0);
    const main = api.mainRequests();
    expect(main).toHaveLength(3);
    // After the first run: no warning. Before the second identical run: the warning reached the model.
    expect(msgText(main[1]!)).not.toContain('already ran successfully');
    expect(msgText(main[2]!)).toContain('this exact Bash call already ran successfully once');
    const db = openDb(join(e.csrHome, 'csr.db'));
    const [s] = new SessionRegistry(db).list();
    expect(new ToolLedger(db).count(s!.claudeSessionId)).toBe(2);
    // The ledger keeps hashes only.
    expect(JSON.stringify(db.prepare('SELECT * FROM tool_ledger').all())).not.toContain('side-effect');
  });

  it('usage: hooks record every reply from the transcript, and `csr usage` matches what the API reported', async () => {
    // A port nothing listens on: `csr usage` must not find some other TeamClaude on this machine.
    writeFileSync(join(e.csrHome, 'config', 'runtime.yaml'), `teamclaude:\n  port: ${await freePort()}\n`);
    api.script = (n) =>
      n === 1
        ? { kind: 'tool_use', name: 'Bash', input: { command: 'echo usage', description: 'u' } }
        : { kind: 'text', text: `reply number ${n}` };
    expect((await csr(e, ['--direct', '--', '-p', 'run it', '--allowedTools', 'Bash(echo:*)'])).code).toBe(0);
    expect((await csr(e, ['resume', '--last', '--direct', '--', '-p', 'and again'])).code).toBe(0);
    const expected = sumUsage(api.mainRequests());
    expect(expected.requests).toBe(3);

    // Recorded by the Stop/SessionEnd hooks, before `csr usage` catches up on anything.
    const db = openDb(join(e.csrHome, 'csr.db'));
    expect(new UsageStore(db).events()).toHaveLength(3);

    const res = await csr(e, ['usage', '--since', 'all', '--json']);
    expect(res.code).toBe(0);
    const report = JSON.parse(res.stdout) as UsageReport;
    expect(report.totals).toEqual(expected);
    expect(report.byModel.map((m) => m.model)).toEqual([api.mainRequests()[0]!.body.model]);
    expect(report.bySession).toHaveLength(1);
    expect(report.accounts).toBeNull();
    expect(report.accountsNote).toMatch(/proxy is not running/);

    // Reading again adds nothing (offsets + dedupe by message id).
    const again = JSON.parse((await csr(e, ['usage', '--since', 'all', '--json'])).stdout) as UsageReport;
    expect(again.totals).toEqual(expected);

    const text = await csr(e, ['usage', '--since', 'all']);
    expect(text.stdout).toContain(`Total: ${expected.tokens.toLocaleString('en-US')} tokens in 3 replies`);
    expect(text.stdout).toMatch(/Per account:\n {2}— the proxy is not running/);
  });

  describe('context optimizer (Phase 6)', () => {
    // The summary request: it carries csr's template, and comes before any compaction output.
    const summarizing = (req: { text: string }) =>
      req.text.includes('Task snapshot') && !req.text.includes('local-command-stdout');
    const big = `big answer ${'padding '.repeat(12000)}`;
    const count = (hay: string, needle: string) => hay.split(needle).length - 1;
    const REINJECTED = 'facts recorded from this session just before it was compacted';

    async function twoTurns() {
      api.script = (n, req) => {
        if (summarizing(req)) return { kind: 'text', text: '<summary>short summary</summary>' };
        if (n === 1)
          return {
            kind: 'tool_use',
            name: 'Write',
            input: { file_path: join(e.work, 'notes.md'), content: 'x' },
          };
        return { kind: 'text', text: n === 2 ? big : `answer ${n}` };
      };
      const first = await csr(e, [
        '--direct',
        '--',
        '-p',
        'Write notes.md and never touch the billing module',
        '--allowedTools',
        'Write',
      ]);
      expect(first.code).toBe(0);
    }

    function lastCompaction(expectSmaller = true) {
      const [ev] = new CompactLog(openDb(join(e.csrHome, 'csr.db'))).list();
      expect(ev).toBeDefined();
      expect(ev!.anchorsChars).toBeGreaterThan(0);
      expect(ev!.summaryChars).toBeGreaterThan(0);
      expect(ev!.tokensBefore).toBeGreaterThan(0);
      expect(ev!.tokensAfter).toBeGreaterThan(0);
      if (expectSmaller) expect(ev!.tokensAfter!).toBeLessThan(ev!.tokensBefore!);
      process.stderr.write(
        `[e2e] ${ev!.trigger} compaction: ${ev!.tokensBefore} → ${ev!.tokensAfter} tokens (mock usage), ` +
          `anchors ${ev!.anchorsChars} chars, summary ${ev!.summaryChars} chars\n`,
      );
      return ev!;
    }

    it('manual /compact: the summary gets the template and anchors, which stay in context once; tokens measured (TEST #14, #15)', async () => {
      await twoTurns();
      await csr(e, ['resume', '--last', '--direct', '--', '-p', 'second question about the notes']);
      const compact = await csr(e, ['resume', '--last', '--direct', '--', '-p', '/compact']);
      expect(compact.code).toBe(0);
      const summaryReq = api.requests.find(summarizing);
      expect(summaryReq, 'the summary request carries the csr template').toBeDefined();
      expect(summaryReq!.text).toContain('never touch the billing module');
      expect(summaryReq!.text).toContain('notes.md');

      const after = await csr(e, ['resume', '--last', '--direct', '--', '-p', 'what next?']);
      expect(after.code).toBe(0);
      const next = api.mainRequests().at(-1)!;
      // Claude Code kept the PreCompact output as /compact's stdout: the anchors are there, once.
      expect(count(next.text, 'never touch the billing module')).toBe(1);
      expect(next.text).not.toContain(REINJECTED);
      expect(lastCompaction().trigger).toBe('manual');

      const report = await csr(e, ['doctor', 'context']);
      expect(report.code).toBe(0);
      expect(report.stdout).toMatch(/compaction .* manual .* tokens/);
    });

    it('auto-compact at context.autoCompactPct: anchors are re-injected after it (TEST #14, #15)', async () => {
      writeFileSync(join(e.csrHome, 'config', 'context.yaml'), 'autoCompactPct: 1\n');
      await twoTurns();
      const base = api.script;
      // A tool call in this turn gives Claude Code a second point to check the threshold; the summary
      // request itself always gets a summary, whichever number it is.
      api.script = (n, req) =>
        !summarizing(req) && n === 3
          ? { kind: 'tool_use', name: 'Bash', input: { command: 'echo hi', description: 'x' } }
          : base(n, req);
      // The big answer (~24k mock tokens) is over 1% of the window: Claude Code compacts on its own
      // during this turn (verified: without autoCompactPct it does not).
      const res = await csr(e, [
        'resume',
        '--last',
        '--direct',
        '--',
        '-p',
        'what next?',
        '--allowedTools',
        'Bash(echo:*)',
      ]);
      expect(res.code).toBe(0);
      expect(api.requests.some(summarizing), 'an automatic summary ran').toBe(true);
      const next = api
        .mainRequests()
        .filter((r) => !summarizing(r))
        .at(-1)!;
      expect(next.text).toContain(REINJECTED);
      expect(count(next.text, 'never touch the billing module')).toBe(1);
      // Claude Code keeps the newest messages through a compaction, and here the newest is the big
      // answer itself: the context does not shrink, and csr reports that as it is.
      const ev = lastCompaction(false);
      expect(ev.trigger).toBe('auto');
      expect(ev.tokensBefore!).toBeGreaterThan(24_000); // the big answer's output counts
    });
  });

  describe('model routing (Phase 5)', () => {
    const config = (section: string, yaml: string) =>
      writeFileSync(join(e.csrHome, 'config', `${section}.yaml`), yaml);
    const isClassifier = (req: { body: { tools?: unknown[] } }) =>
      JSON.stringify(req.body.tools ?? []).includes('"StructuredOutput"');

    it('starts on the routed model, and Claude Code falls back per models.fallbacks when it is unavailable (TEST #13)', async () => {
      config('routing', 'enabled: true\n');
      config('models', 'fallbacks: [sonnet]\n');
      api.script = (_n, req) =>
        /opus/.test(req.body.model ?? '') ? { kind: 'overloaded' } : { kind: 'text', text: 'designed it' };
      const res = await csr(e, [
        '--direct',
        'Design the architecture for a multi-tenant billing system',
        '--',
        '-p',
      ]);
      expect(res.code).toBe(0);
      expect(res.stdout).toContain('designed it');
      expect(res.stderr).toMatch(/routed to opus: architecture, confidence [\d.]+ by rules/);
      const models = api.mainRequests().map((r) => r.body.model ?? '');
      expect(models[0]).toMatch(/opus/);
      expect(models.at(-1)).toMatch(/sonnet/);
      // L2: the tier subagents reached Claude Code.
      expect(api.mainRequests()[0]!.text).toContain('csr-quick');
      expect(api.mainRequests()[0]!.text).toContain('csr-deep');
      const [s] = new SessionRegistry(openDb(join(e.csrHome, 'csr.db'))).list();
      expect(s!.model).toBe('opus');
    });

    it('asks the LLM classifier only below the threshold, through claude -p, and caches its answer', async () => {
      config('routing', 'enabled: true\nconfidenceThreshold: 0.99\nllmClassifier: { enabled: true }\n');
      let classifierCalls = 0;
      api.script = (_n, req) => {
        if (isClassifier(req)) {
          if (req.text.includes('tool_result')) return { kind: 'text', text: 'ok' };
          classifierCalls++;
          return {
            kind: 'tool_use',
            name: 'StructuredOutput',
            input: { taskType: 'security_audit', complexity: 8, confidence: 0.95, reason: 'auth review' },
          };
        }
        return { kind: 'text', text: 'session answer' };
      };
      const prompt = 'have a look at the login flow';
      const first = await csr(e, ['--direct', prompt, '--', '-p']);
      expect(first.code).toBe(0);
      expect(first.stdout).toContain('session answer');
      expect(first.stderr).toMatch(/routed to opus: security_audit, confidence 0.95 by llm/);
      expect(classifierCalls).toBe(1);
      const session = api.mainRequests().filter((r) => !isClassifier(r));
      expect(session.at(-1)!.body.model).toMatch(/opus/);
      // The classifier ran on haiku, with no tools of its own.
      const cls = api.mainRequests().find(isClassifier)!;
      expect(cls.body.model).toMatch(/haiku/);

      const again = await csr(e, ['--direct', prompt, '--', '-p']);
      expect(again.code).toBe(0);
      expect(again.stderr).toMatch(/by llm/);
      expect(classifierCalls).toBe(1);
      // The cache holds a hash, not the prompt.
      const rows = openDb(join(e.csrHome, 'csr.db')).prepare('SELECT * FROM route_cache').all();
      expect(rows).toHaveLength(1);
      expect(JSON.stringify(rows)).not.toContain('login flow');
    });

    it('with perPromptHints, tells the model when a prompt fits another tier (L3)', async () => {
      config('routing', 'enabled: true\nperPromptHints: true\n');
      api.script = () => ({ kind: 'text', text: 'ok' });
      const res = await csr(e, [
        '--direct',
        '-m',
        'haiku',
        'Design the architecture for a real-time chat system',
        '--',
        '-p',
      ]);
      expect(res.code).toBe(0);
      const req = api.mainRequests()[0]!;
      expect(req.body.model).toMatch(/haiku/);
      expect(req.text).toContain('csr: this request looks like architecture work');
      expect(req.text).toContain('csr-deep');
    });
  });

  describe.skipIf(!hasVendoredTeamClaude)('through the TeamClaude proxy', () => {
    async function withPool() {
      symlinkSync(VENDOR_DIR, join(e.csrHome, 'vendor'));
      const tcDir = join(e.csrHome, 'teamclaude');
      mkdirSync(tcDir, { recursive: true, mode: 0o700 });
      const port = await freePort();
      writeFileSync(
        join(tcDir, 'teamclaude.json'),
        JSON.stringify({
          proxy: { port },
          upstream: api.url,
          autoUpdate: false,
          accounts: [fakeAccount('a'), fakeAccount('b')],
        }),
        { mode: 0o600 },
      );
      writeFileSync(join(e.csrHome, 'config', 'runtime.yaml'), 'statusPollMs: 200\n');
    }
    const accountOf = (r: { credential: string }) => r.credential.slice(-1);

    it('fails over before the response header without Claude Code noticing (TEST #12, before header)', async () => {
      await withPool();
      api.script = (n, req) =>
        accountOf(req) === 'A' ? { kind: 'quota-rejected' } : { kind: 'text', text: `served ${n}` };
      const res = await csr(e, ['--', '-p', 'hello']);
      expect(res.code).toBe(0);
      expect(res.stdout).toMatch(/served \d/);
      expect(api.mainRequests().map(accountOf)).toEqual(['A', 'B']);
      const s = new SessionRegistry(openDb(join(e.csrHome, 'csr.db'))).list()[0]!;
      expect(s.lastAccount).toBe('acct-b');
    });

    it('usage per account from TeamClaude history matches what the API reported for each account (Phase 7)', async () => {
      await withPool();
      writeFileSync(join(e.csrHome, 'config', 'accounts.yaml'), 'usageHistory: true\n');
      api.script = (n, req) =>
        accountOf(req) === 'A' && n === 1
          ? { kind: 'quota-rejected' }
          : { kind: 'text', text: `served ${n}` };
      const res = await csr(e, ['--', '-p', 'hello']);
      expect(res.code).toBe(0);
      expect((await csr(e, ['resume', '--last', '--', '-p', 'more'])).code).toBe(0);

      const out = await csr(e, ['usage', '--since', '5h', '--json']);
      expect(out.code).toBe(0);
      const report = JSON.parse(out.stdout) as UsageReport;
      // csr's own numbers (transcript) = the conversation's replies.
      expect(report.totals).toEqual(sumUsage(api.mainRequests()));
      // TeamClaude's numbers = every completed request through the proxy, side calls included.
      expect(report.accounts?.available).toBe(true);
      for (const acct of ['A', 'B']) {
        const want = sumUsage(
          api.requests.filter((r) => r.url.startsWith('/v1/messages') && accountOf(r) === acct),
        );
        const got = report.accounts!.accounts.find((a) => a.account === `acct-${acct.toLowerCase()}`);
        process.stderr.write(
          `[e2e] account ${acct}: mock ${JSON.stringify(want)} teamclaude ${JSON.stringify(got)}\n`,
        );
        if (want.requests === 0) continue;
        expect(got).toMatchObject({
          input: want.input,
          output: want.output,
          cacheRead: want.cacheRead,
          cacheWrite: want.cacheWrite,
        });
      }
      // A's 429 was retried on B inside the proxy: not a refusal of the pool, and no tokens for A.
      expect(report.accounts!.accounts.find((a) => a.account === 'acct-a')?.tokens ?? 0).toBe(0);
    });

    it('MCP tools and skills keep working across an account switch (TEST #17)', async () => {
      await withPool();
      // Claude Code 2.1.334 defers MCP tools behind ToolSearch by default (names only); with tool
      // search off their full definitions are in every request, which is what this test inspects.
      e.env.ENABLE_TOOL_SEARCH = 'false';
      const mcpLog = join(e.root, 'mcp.log');
      writeFileSync(
        join(e.root, 'mcp.json'),
        JSON.stringify({
          mcpServers: {
            echo: { command: process.execPath, args: [MCP_SERVER], env: { MOCK_MCP_LOG: mcpLog } },
          },
        }),
      );
      mkdirSync(join(e.work, '.claude', 'skills', 'csr-probe-skill'), { recursive: true });
      writeFileSync(
        join(e.work, '.claude', 'skills', 'csr-probe-skill', 'SKILL.md'),
        '---\nname: csr-probe-skill\ndescription: Probe skill used by the csr e2e test\n---\nSay probe.\n',
      );
      const switched = { done: false };
      api.script = (n, req) => {
        const tools = JSON.stringify(req.body.tools ?? []);
        if (!tools.includes('mcp__echo__echo')) return { kind: 'text', text: 'no mcp tool' };
        // First request: on A, call the MCP tool. Then A runs out of quota: the proxy moves to B.
        if (accountOf(req) === 'A') {
          if (n === 1) return { kind: 'tool_use', name: 'mcp__echo__echo', input: { text: 'before switch' } };
          switched.done = true;
          return { kind: 'quota-rejected' };
        }
        if (!req.text.includes('echo: after switch'))
          return { kind: 'tool_use', name: 'mcp__echo__echo', input: { text: 'after switch' } };
        return { kind: 'text', text: 'all done' };
      };
      const res = await csr(e, [
        '--',
        '-p',
        'use the echo tool',
        '--mcp-config',
        join(e.root, 'mcp.json'),
        '--allowedTools',
        'mcp__echo__echo',
      ]);
      expect(res.code).toBe(0);
      expect(res.stdout).toContain('all done');
      expect(switched.done).toBe(true);
      const main = api.mainRequests().filter((r) => r.usage || accountOf(r) === 'A');
      const onB = main.filter((r) => accountOf(r) === 'B');
      expect(onB.length).toBeGreaterThanOrEqual(2);
      for (const r of onB) {
        // After the switch: same tools, same skill, earlier MCP results still in the conversation.
        expect(JSON.stringify(r.body.tools)).toContain('mcp__echo__echo');
        expect(r.text).toContain('csr-probe-skill');
        expect(r.text).toContain('echo: before switch');
      }
      // The MCP server really ran both calls, once each, in the same session.
      expect(readFileSync(mcpLog, 'utf8').trim().split('\n')).toEqual(['before switch', 'after switch']);
      const s = new SessionRegistry(openDb(join(e.csrHome, 'csr.db'))).list()[0]!;
      expect(s.lastAccount).toBe('acct-b');
    });

    it('uninstall --purge removes csr; Claude Code files are byte-identical and claude still runs (rollback DoD)', async () => {
      const settings = join(e.home, '.claude', 'settings.json');
      mkdirSync(join(e.home, '.claude'), { recursive: true });
      writeFileSync(settings, JSON.stringify({ model: 'sonnet', theme: 'dark' }, null, 2));
      const before = sha(settings);
      await withPool();
      api.script = () => ({ kind: 'text', text: 'through csr' });
      expect((await csr(e, ['--', '-p', 'hello'])).stdout).toContain('through csr');
      expect((await csr(e, ['status'])).stdout).toMatch(/proxy:\s+running/);

      const dry = await csr(e, ['uninstall', '--purge', '--dry-run']);
      expect(dry.code).toBe(0);
      expect(dry.stdout).toContain(`remove  ${join(e.csrHome, 'teamclaude')}`);
      expect(existsSync(e.csrHome)).toBe(true);
      // --purge without --yes and no terminal: refuses rather than guess.
      expect((await csr(e, ['uninstall', '--purge'])).code).toBe(2);

      const res = await csr(e, ['uninstall', '--purge', '--yes']);
      expect(res.code).toBe(0);
      expect(res.stdout).toContain('stopped the TeamClaude proxy');
      expect(res.stdout).toContain(`removed ${e.csrHome}`);
      expect(existsSync(e.csrHome)).toBe(false);
      expect(existsSync(VENDOR_DIR)).toBe(true); // the vendor symlink went, not its target
      expect(sha(settings)).toBe(before);

      // claude on its own, straight to the API.
      api.script = () => ({ kind: 'text', text: 'plain claude' });
      // Async: the mock API answers from this very process, so a blocking spawn would hang it.
      const plain = await new Promise<{ status: number | null; stdout: string }>((resolve, reject) => {
        const child = spawn('claude', ['-p', 'hi'], {
          cwd: e.work,
          env: e.env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
        child.on('error', reject);
        child.on('close', (status) => resolve({ status, stdout }));
      });
      expect(plain.status).toBe(0);
      expect(plain.stdout).toContain('plain claude');
    });

    it('a stream cut after the header reaches Claude Code, which retries; neither csr nor the proxy resends (TEST #12, after header)', async () => {
      await withPool();
      api.script = (n) => (n === 1 ? { kind: 'cut-after-header' } : { kind: 'text', text: 'recovered' });
      const res = await csr(e, ['--', '-p', 'hello']);
      expect(res.code).toBe(0);
      expect(res.stdout).toContain('recovered');
      const main = api.mainRequests();
      // One cut attempt, one retry by Claude Code: nothing in between sent it again.
      expect(main).toHaveLength(2);
      expect(msgText(main[1]!)).toContain('hello');
    });
  });
});
