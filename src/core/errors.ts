/**
 * Typed errors. Every error carries the process exit code it should produce so
 * the CLI layer never has to guess.
 *
 * Exit contract (stable, documented in docs/exit-codes.md):
 *   0 = clean or non-blocking result according to the invoking policy
 *   1 = blocking findings
 *   2 = inconclusive / operational failure
 *   3 = invalid invocation or configuration
 */
export const EXIT_OK = 0;
export const EXIT_BLOCKED = 1;
export const EXIT_INCONCLUSIVE = 2;
export const EXIT_INVALID_USAGE = 3;

export type ExitCode = 0 | 1 | 2 | 3;

export class GauntletError extends Error {
  readonly exitCode: ExitCode;
  constructor(message: string, exitCode: ExitCode) {
    super(message);
    this.name = new.target.name;
    this.exitCode = exitCode;
  }
}

/** Bad flags, bad gauntlet.json, unknown stage, unknown backend. */
export class ConfigError extends GauntletError {
  constructor(message: string) {
    super(message, EXIT_INVALID_USAGE);
  }
}

/** The review could not be completed: timeout, missing backend, crash. Never `clean`. */
export class OperationalError extends GauntletError {
  constructor(message: string) {
    super(message, EXIT_INCONCLUSIVE);
  }
}
