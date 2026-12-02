import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import pino, { type Logger } from 'pino';
import { redactDeep, redactString, SECRET_KEYS } from './redact.js';

export type { Logger };

export interface LoggerOptions {
  logsDir?: string;
  level?: string;
  /** Write to this destination instead of a file (tests). */
  destination?: pino.DestinationStream;
}

/**
 * File logger. Never writes to stdout: CSR's hook and statusline commands
 * speak to Claude Code through stdout, so a stray log line there would be
 * read as hook output.
 */
export function createLogger(opts: LoggerOptions = {}): Logger {
  const level = opts.level ?? process.env.CSR_LOG_LEVEL ?? 'info';
  let dest: pino.DestinationStream;
  if (opts.destination) {
    dest = opts.destination;
  } else if (opts.logsDir) {
    mkdirSync(opts.logsDir, { recursive: true, mode: 0o700 });
    const day = new Date().toISOString().slice(0, 10).replaceAll('-', '');
    dest = pino.destination({ dest: join(opts.logsDir, `csr-${day}.log`), mkdir: true, sync: true });
  } else {
    dest = pino.destination({ dest: 2, sync: true });
  }
  return pino(
    {
      level,
      redact: { paths: SECRET_KEYS.flatMap((k) => [k, `*.${k}`, `*.*.${k}`]), censor: '[REDACTED]' },
      formatters: {
        log: (obj) => redactDeep(obj) as Record<string, unknown>,
      },
      hooks: {
        logMethod(args, method) {
          const mapped = args.map((a) => (typeof a === 'string' ? redactString(a) : a)) as Parameters<
            typeof method
          >;
          return method.apply(this, mapped);
        },
      },
    },
    dest,
  );
}

/** A logger that discards everything; default for library code under test. */
export function silentLogger(): Logger {
  return pino({ level: 'silent' });
}
