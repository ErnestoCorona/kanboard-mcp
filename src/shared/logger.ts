/**
 * Pino logger factory for kanboard-mcp.
 *
 * Key design constraints:
 * - Output goes to STDERR exclusively (fd 2).
 *   Stdout is the MCP JSON-RPC channel in stdio mode — we NEVER write there.
 * - Kanboard credentials (apiToken, token, password, Authorization header)
 *   are fully redacted before any log line reaches stderr.
 * - JSON output (no pretty-printing) to keep log lines machine-parseable.
 */

import pino from "pino";
import type { Logger } from "pino";

// ---------------------------------------------------------------------------
// Redaction paths — exported so tests can import the SAME list the runtime uses
// ---------------------------------------------------------------------------

/**
 * Pino redaction paths covering all Kanboard credential fields.
 * Tests import this to assert they are using the same list as the runtime.
 */
export const redactionPaths: string[] = [
  "apiToken",
  "*.apiToken",
  "*.token",
  "*.secret",
  "password",
  "*.password",
  "req.headers.authorization",
  "auth.password",
  "credentials.password",
  "credentials.apiToken",
  "headers.authorization",
  // HTTP transport: the Authorization header carries `base64(<username>:<api_token>)`.
  // The transport never passes a header to the logger; these paths are a
  // second line of defence for an object that reaches it anyway. They match
  // exact names only, at the top level or one level down.
  "authorization",
  "Authorization",
  "req.headers.Authorization",
  "headers.Authorization",
  "*.headers.authorization",
  "*.headers.Authorization",
];

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface CreateLoggerOptions {
  /** Pino log level. Defaults to LOG_LEVEL env var or "info". */
  level?: string;
  /**
   * Auth mode — reserved for future startup banner use.
   * Currently unused at the logger level.
   */
  mode?: "personal" | "app";
  /**
   * Additional redaction paths to merge with the defaults.
   * Useful in tests that need extra paths covered.
   */
  redactExtra?: string[];
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Create a configured Pino logger that writes JSON to **stderr only**.
 *
 * Stdout is reserved for MCP JSON-RPC frames — this logger never pollutes it.
 *
 * Redaction paths cover at minimum:
 * - `apiToken` and `*.apiToken` (top-level and nested token fields)
 * - `*.token` (any field named `token` in any nested object)
 * - `*.secret` (any field named `secret` in any nested object)
 * - `password` and `*.password` (top-level + any 1-level-nested password field)
 * - `req.headers.authorization` (standard HTTP request log pattern)
 * - `auth.password` and `credentials.password` (explicit, redundant with `*.password` but kept for clarity)
 * - `headers.authorization` (flat header object pattern)
 * - `authorization`, `*.headers.authorization` and their `Authorization`
 *   spellings (the HTTP transport's Basic credentials)
 *
 * Additional paths can be passed via `opts.redactExtra`.
 *
 * @param opts - Optional overrides for level, mode, and extra redaction paths.
 * @returns A fully configured `pino.Logger` instance writing to stderr.
 *
 * @example
 * ```ts
 * const logger = createLogger({ level: "debug" });
 * logger.info({ tool: "create_task", duration_ms: 42 }, "request completed");
 * ```
 */
export function createLogger(opts: CreateLoggerOptions = {}): Logger {
  // A level passed in was validated by the caller (loadEnv). One read straight from the
  // environment is not: this runs when modules load, before validation, and an empty or
  // unknown value would make pino throw and end the process before it can say why.
  const fromEnv = process.env["LOG_LEVEL"];
  const level =
    opts.level ?? (fromEnv !== undefined && fromEnv in pino.levels.values ? fromEnv : "info");

  const paths = opts.redactExtra !== undefined ? [...redactionPaths, ...opts.redactExtra] : redactionPaths;

  return pino(
    {
      level,
      redact: {
        paths,
        censor: "[REDACTED]",
      },
    },
    pino.destination(2 /* stderr fd */),
  );
}

export type { Logger };
