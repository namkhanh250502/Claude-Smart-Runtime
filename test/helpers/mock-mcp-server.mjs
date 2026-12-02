// A minimal MCP server over stdio (newline-delimited JSON-RPC) for e2e tests:
// one tool, `echo`, that answers "echo: <text>". Every call is appended to the
// file named by MOCK_MCP_LOG, so a test can tell the tool really ran.
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const rl = createInterface({ input: process.stdin });

rl.on('line', (line) => {
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }
  if (req.id === undefined) return; // a notification
  switch (req.method) {
    case 'initialize':
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          protocolVersion: req.params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'csr-echo', version: '1.0.0' },
        },
      });
      break;
    case 'tools/list':
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          tools: [
            {
              name: 'echo',
              description: 'Echo the given text back',
              inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
            },
          ],
        },
      });
      break;
    case 'tools/call': {
      const text = String(req.params?.arguments?.text ?? '');
      if (process.env.MOCK_MCP_LOG) appendFileSync(process.env.MOCK_MCP_LOG, `${text}\n`);
      send({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: `echo: ${text}` }] } });
      break;
    }
    default:
      send({ jsonrpc: '2.0', id: req.id, result: {} });
  }
});
