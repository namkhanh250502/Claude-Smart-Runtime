import http from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A stand-in for api.anthropic.com. Each account token suffix maps to a
 * behaviour, so a test can make one account quota-rejected while another serves.
 */
export type Behaviour =
  | { kind: 'ok'; util5h?: number; util7d?: number; delayMs?: number }
  | { kind: 'quota-rejected'; window: '5h' | '7d'; resetInSec?: number }
  | { kind: 'rate-limited'; retryAfter: number }
  | { kind: 'overloaded' };

export interface RecordedRequest {
  method: string;
  url: string;
  credential: string;
  sessionId?: string;
  body: string;
}

export interface MockUpstream {
  url: string;
  requests: RecordedRequest[];
  setBehaviour(tokenSuffix: string, b: Behaviour): void;
  close(): Promise<void>;
}

export async function startMockUpstream(): Promise<MockUpstream> {
  const behaviours = new Map<string, Behaviour>();
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      const credential = String(req.headers.authorization ?? req.headers['x-api-key'] ?? '');
      const sessionHeader = req.headers['x-claude-code-session-id'];
      requests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        credential,
        ...(typeof sessionHeader === 'string' ? { sessionId: sessionHeader } : {}),
        body,
      });
      const suffix = [...behaviours.keys()].find((k) => credential.endsWith(k));
      const b: Behaviour = (suffix && behaviours.get(suffix)) || { kind: 'ok' };
      const now = Math.floor(Date.now() / 1000);
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        'request-id': `req_mock_${requests.length}`,
        'anthropic-ratelimit-unified-5h-reset': String(now + 3600),
        'anthropic-ratelimit-unified-7d-reset': String(now + 3 * 86400),
        'anthropic-ratelimit-unified-5h-status': 'allowed',
        'anthropic-ratelimit-unified-7d-status': 'allowed',
        'anthropic-ratelimit-unified-status': 'allowed',
        'anthropic-ratelimit-unified-5h-utilization': '0.1',
        'anthropic-ratelimit-unified-7d-utilization': '0.2',
      };
      if (b.kind === 'ok') {
        headers['anthropic-ratelimit-unified-5h-utilization'] = String(b.util5h ?? 0.1);
        headers['anthropic-ratelimit-unified-7d-utilization'] = String(b.util7d ?? 0.2);
        const send = () => {
          if (res.destroyed) return;
          res.writeHead(200, headers);
          res.end(
            JSON.stringify({
              id: 'msg_mock',
              type: 'message',
              role: 'assistant',
              model: 'claude-sonnet-5-5',
              content: [{ type: 'text', text: 'ok' }],
              stop_reason: 'end_turn',
              usage: { input_tokens: 5, output_tokens: 1 },
            }),
          );
        };
        if (b.delayMs) setTimeout(send, b.delayMs);
        else send();
        return;
      }
      if (b.kind === 'quota-rejected') {
        headers[`anthropic-ratelimit-unified-${b.window}-status`] = 'rejected';
        headers[`anthropic-ratelimit-unified-${b.window}-utilization`] = '1.0';
        headers['anthropic-ratelimit-unified-status'] = 'rejected';
        const resetIn = b.resetInSec ?? 3600;
        headers[`anthropic-ratelimit-unified-${b.window}-reset`] = String(now + resetIn);
        headers['retry-after'] = String(resetIn);
        res.writeHead(429, headers);
        res.end(
          JSON.stringify({
            type: 'error',
            error: { type: 'rate_limit_error', message: 'usage limit reached' },
          }),
        );
        return;
      }
      if (b.kind === 'rate-limited') {
        res.writeHead(429, { ...headers, 'retry-after': String(b.retryAfter) });
        res.end(
          JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'rate limited' } }),
        );
        return;
      }
      res.writeHead(529, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    setBehaviour: (k, b) => behaviours.set(k, b),
    close: () => new Promise((r) => server.close(() => r())),
  };
}
