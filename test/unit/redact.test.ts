import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger } from '../../src/logging/logger.js';
import { REDACTED, redactDeep, redactString } from '../../src/logging/redact.js';

describe('redaction', () => {
  it('removes Anthropic tokens, proxy keys and bearer values from strings', () => {
    const s =
      'a sk-ant-oat01-AbC_123-xyz b sk-ant-ort01-zz c sk-ant-api03-QQ d tc-abcdefgh1234 e Bearer abc.def.ghijkl';
    const out = redactString(s);
    expect(out).not.toMatch(/sk-ant-|tc-abcdefgh|abc\.def/);
    expect(out).toContain(`Bearer ${REDACTED}`);
  });

  it('drops secret keys whatever their value and recurses', () => {
    const out = redactDeep({
      accessToken: 'x',
      nested: { refreshToken: 'y', note: 'sk-ant-oat01-q' },
      list: ['sk-ant-api03-k'],
    });
    expect(out).toEqual({
      accessToken: REDACTED,
      nested: { refreshToken: REDACTED, note: REDACTED },
      list: [REDACTED],
    });
  });

  it('logger never writes a token', () => {
    let written = '';
    const sink = new Writable({
      write(chunk, _e, cb) {
        written += chunk.toString();
        cb();
      },
    });
    const log = createLogger({ destination: sink, level: 'info' });
    log.info(
      { accessToken: 'sk-ant-oat01-secret1', headers: { authorization: 'Bearer zzzzzzzzzz' } },
      'token sk-ant-ort01-secret2',
    );
    log.info({ detail: 'got sk-ant-api03-secret3 back' });
    expect(written).not.toMatch(/secret1|secret2|secret3|zzzzzzzzzz/);
    expect(written).toContain(REDACTED);
  });
});
