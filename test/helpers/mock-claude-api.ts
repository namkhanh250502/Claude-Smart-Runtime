import http from 'node:http';

/**
 * A local stand-in for the Messages API that real Claude Code can talk to:
 * streams SSE, follows a per-request script, records what it received.
 * Only credentials the tests made up are accepted; anything else is recorded
 * in `foreignCredentials` so a test can fail if a real login ever leaks in.
 */
export const FAKE_API_KEY = 'sk-ant-api03-fake-e2e-key';
const FAKE_CREDENTIAL = /^(sk-ant-api03-fake-e2e-key|Bearer sk-ant-oat01-test-token-[A-Z]+)$/;

export type Reply =
  | { kind: 'text'; text: string }
  | { kind: 'tool_use'; name: string; input: object }
  /** 429 with a spent 5h window (as Anthropic answers a quota rejection). */
  | { kind: 'quota-rejected' }
  /** 529: the model is overloaded (Claude Code may switch to --fallback-model). */
  | { kind: 'overloaded' }
  /** 200 and the first SSE events, then the connection is dropped. */
  | { kind: 'cut-after-header' };

export interface ApiRequest {
  url: string;
  credential: string;
  /** true for the conversation request (it carries tools), false for side calls like titles. */
  main: boolean;
  body: { messages?: unknown[]; tools?: unknown[]; model?: string; stream?: boolean };
  text: string;
  /** The usage this mock reported for a completed reply (undefined for errors and cut streams). */
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

export interface MockClaudeApi {
  url: string;
  requests: ApiRequest[];
  mainRequests(): ApiRequest[];
  foreignCredentials: string[];
  /** Decide the reply to each main request (n counts main requests from 1). */
  script: (n: number, req: ApiRequest) => Reply;
  close(): Promise<void>;
}

export async function startMockClaudeApi(): Promise<MockClaudeApi> {
  const requests: ApiRequest[] = [];
  const foreignCredentials: string[] = [];
  let mainCount = 0;
  const api: MockClaudeApi = {
    url: '',
    requests,
    mainRequests: () => requests.filter((r) => r.main),
    foreignCredentials,
    script: () => ({ kind: 'text', text: 'pong' }),
    close: () => new Promise((r) => server.close(() => r())),
  };

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString()));
    req.on('end', () => {
      const credential = String(req.headers['x-api-key'] ?? req.headers.authorization ?? '');
      if (credential && !FAKE_CREDENTIAL.test(credential)) foreignCredentials.push(credential.slice(0, 12));
      let body: ApiRequest['body'] = {};
      try {
        body = JSON.parse(raw) as ApiRequest['body'];
      } catch {
        /* not JSON */
      }
      const url = req.url ?? '';
      if (!url.startsWith('/v1/messages') || url.includes('count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ input_tokens: 10, data: [] }));
        return;
      }
      const main = Array.isArray(body.tools) && body.tools.length > 0;
      const entry: ApiRequest = { url, credential, main, body, text: raw };
      requests.push(entry);
      const reply: Reply = main ? api.script(++mainCount, entry) : { kind: 'text', text: 'title' };

      const now = Math.floor(Date.now() / 1000);
      const headers: Record<string, string> = {
        'request-id': `req_e2e_${requests.length}`,
        'anthropic-ratelimit-unified-5h-reset': String(now + 3600),
        'anthropic-ratelimit-unified-7d-reset': String(now + 3 * 86400),
        'anthropic-ratelimit-unified-5h-status': 'allowed',
        'anthropic-ratelimit-unified-7d-status': 'allowed',
        'anthropic-ratelimit-unified-status': 'allowed',
        'anthropic-ratelimit-unified-5h-utilization': '0.1',
        'anthropic-ratelimit-unified-7d-utilization': '0.2',
      };
      if (reply.kind === 'overloaded') {
        res.writeHead(529, { ...headers, 'content-type': 'application/json' });
        res.end(
          JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }),
        );
        return;
      }
      if (reply.kind === 'quota-rejected') {
        res.writeHead(429, {
          ...headers,
          'content-type': 'application/json',
          'anthropic-ratelimit-unified-5h-status': 'rejected',
          'anthropic-ratelimit-unified-5h-utilization': '1.0',
          'anthropic-ratelimit-unified-status': 'rejected',
          'retry-after': '3600',
        });
        res.end(
          JSON.stringify({
            type: 'error',
            error: { type: 'rate_limit_error', message: 'usage limit reached' },
          }),
        );
        return;
      }

      const model = body.model ?? 'claude-sonnet-5-5';
      // Stand-ins: input grows with the conversation (messages only), so a compaction shows up in it;
      // main requests also report cache reads/writes, so every usage field is exercised.
      const usage = {
        input: Math.ceil(JSON.stringify(body.messages ?? []).length / 4),
        cacheRead: main ? 1000 : 0,
        cacheWrite: main ? 7 * requests.length : 0,
        output: 0,
      };
      const message = {
        id: `msg_e2e_${requests.length}`,
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        usage: {
          input_tokens: usage.input,
          cache_read_input_tokens: usage.cacheRead,
          cache_creation_input_tokens: usage.cacheWrite,
          output_tokens: 0,
        },
      };
      if (!body.stream) {
        usage.output = 3;
        entry.usage = usage;
        res.writeHead(200, { ...headers, 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ...message,
            content: [{ type: 'text', text: reply.kind === 'text' ? reply.text : 'ok' }],
            stop_reason: 'end_turn',
            usage: { ...message.usage, output_tokens: 3 },
          }),
        );
        return;
      }
      res.writeHead(200, { ...headers, 'content-type': 'text/event-stream' });
      const ev = (type: string, data: object) =>
        res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      ev('message_start', { message });
      if (reply.kind === 'cut-after-header') {
        ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
        ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'partial…' } });
        setTimeout(() => res.destroy(), 50);
        return;
      }
      let stop = 'end_turn';
      if (reply.kind === 'tool_use') {
        ev('content_block_start', {
          index: 0,
          content_block: {
            type: 'tool_use',
            id: `toolu_e2e_${requests.length}`,
            name: reply.name,
            input: {},
          },
        });
        ev('content_block_delta', {
          index: 0,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(reply.input) },
        });
        stop = 'tool_use';
      } else {
        ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
        ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: reply.text } });
      }
      ev('content_block_stop', { index: 0 });
      usage.output = reply.kind === 'text' ? Math.max(1, Math.ceil(reply.text.length / 4)) : 11;
      entry.usage = usage;
      ev('message_delta', {
        delta: { stop_reason: stop, stop_sequence: null },
        usage: { output_tokens: usage.output },
      });
      ev('message_stop', {});
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  api.url = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  return api;
}
