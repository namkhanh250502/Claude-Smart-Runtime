import { redactString } from './logging/redact.js';

/** Base error with a stable code and an exit code for the CLI. */
export class CsrError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly exitCode = 1,
    readonly hint?: string,
  ) {
    super(redactString(message));
    this.name = 'CsrError';
  }
}

export class ConfigError extends CsrError {
  constructor(message: string, hint?: string) {
    super(message, 'CONFIG_INVALID', 2, hint);
    this.name = 'ConfigError';
  }
}

export class ProxyUnavailableError extends CsrError {
  constructor(message: string, hint?: string) {
    super(message, 'PROXY_UNAVAILABLE', 3, hint);
    this.name = 'ProxyUnavailableError';
  }
}

export class DependencyMissingError extends CsrError {
  constructor(message: string, hint?: string) {
    super(message, 'DEPENDENCY_MISSING', 4, hint);
    this.name = 'DependencyMissingError';
  }
}
