#!/usr/bin/env node
// Stand-in for the `claude` binary in integration tests: sends one /v1/messages
// request to ANTHROPIC_BASE_URL, writes what it saw to $FAKE_CLAUDE_OUT, and
// exits with the code given by --exit <n> (default 0).
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const exitIdx = args.indexOf('--exit');
const exitCode = exitIdx >= 0 ? Number(args[exitIdx + 1]) : 0;
const base = process.env.ANTHROPIC_BASE_URL;
const report = {
  args,
  base: base ?? null,
  csrActive: process.env.CSR_ACTIVE ?? null,
  httpsProxy: process.env.HTTPS_PROXY ?? null,
};
if (base) {
  const res = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-claude-code-session-id': 'fake-session-1',
      authorization: 'Bearer sk-ant-oat01-client-own-login',
    },
    body: JSON.stringify({
      model: 'claude-sonnet-5-5',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  report.status = res.status;
  report.body = await res.json();
}
if (process.env.FAKE_CLAUDE_OUT) writeFileSync(process.env.FAKE_CLAUDE_OUT, JSON.stringify(report));
process.exit(exitCode);
