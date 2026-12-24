/**
 * Typed error hierarchy for kanboard-mcp.
 *
 * All errors extend KanboardApiError (base), which carries the JSON-RPC
 * method name, an optional numeric code, and an optional cause.
 *
 * Each class exposes:
 * - A `name` property set to the class name (stable for logging / JSON.stringify).
 * - A static `is(err)` predicate for safe narrowing without `instanceof` fragility.
 * - A `toMcpToolResult()` method that shapes the error into an MCP ToolResult.
 *
 * `toToolErrorResult(err)` turns ANY thrown value into such a result; the tool
 * registration (`registerTools`) uses it so every tool failure reaches the client
 * as `isError: true` with one of the stable {@link ToolErrorCode}s (spec S22).
 */

import { ZodError } from "zod";

// ---------------------------------------------------------------------------
// MCP ToolResult error shape + stable codes
// ---------------------------------------------------------------------------

export interface McpToolResultError {
  isError: true;
  content: { type: "text"; text: string }[];
}

/**
 * Stable error codes at the start of every tool error text
 * (`<CODE> [<method>]: <message>`, or `<CODE>: <message>` without a method).
 * Documented in `docs/reference/errors.md`.
 */
export type ToolErrorCode =
  | "AUTH_FAILED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "VALIDATION_ERROR"
  | "UPSTREAM_ERROR"
  | "TIMEOUT"
  | "RATE_LIMITED"
  | "CONFIG_ERROR"
  | "INTERNAL_ERROR";

/** Text of the INTERNAL_ERROR result: never the original message or stack. */
export const INTERNAL_ERROR_MESSAGE = "An unexpected error occurred.";

function errorResult(code: ToolErrorCode, message: string, method?: string): McpToolResultError {
  const where = method !== undefined ? ` [${method}]` : "";
  return {
    isError: true,
    content: [{ type: "text", text: `${code}${where}: ${message}` }],
  };
}

// ---------------------------------------------------------------------------
// Base error
// ---------------------------------------------------------------------------

export interface KanboardApiErrorOptions {
  /** Numeric JSON-RPC error code, when applicable. */
  code?: number;
  /** Original cause (chained error). */
  cause?: unknown;
  /** Retry-After seconds parsed from HTTP header (429 only). */
  retryAfter?: number;
}

/**
 * Base class for all Kanboard MCP errors.
 *
 * Carries the JSON-RPC `method` that triggered the error, an optional numeric
 * `code`, and an optional `cause` for error chaining.
 */
export class KanboardApiError extends Error {
  // Declared as string (not a literal) so subclasses can narrow to their own name
  // without violating TS2416. Each subclass assigns its own class name string.
  public override readonly name: string = "KanboardApiError";
  public readonly method: string;
  public readonly code: number | undefined;
  public readonly retryAfter: number | undefined;

  public constructor(method: string, message: string, opts: KanboardApiErrorOptions = {}) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : {});
    this.method = method;
    this.code = opts.code;
    this.retryAfter = opts.retryAfter;

    // Maintain correct prototype chain in compiled output.
    Object.setPrototypeOf(this, new.target.prototype);
  }

  /**
   * Type predicate — true when `err` is any KanboardApiError instance
   * (including subclasses).
   */
  public static is(err: unknown): err is KanboardApiError {
    return err instanceof KanboardApiError;
  }

  /**
   * Shape this error into an MCP ToolResult with `isError: true`.
   * Tools call this to produce a uniform error response.
   */
  public toMcpToolResult(): McpToolResultError {
    // Any other Kanboard failure: JSON-RPC error, HTTP 404 of the endpoint,
    // 429, 5xx, network error, malformed response.
    return errorResult("UPSTREAM_ERROR", this.message, this.method);
  }
}

// ---------------------------------------------------------------------------
// AuthError — HTTP 401/403 or getMe() cache failure
// ---------------------------------------------------------------------------

/**
 * Thrown when Kanboard returns HTTP 401 / 403, or when `getMe()` fails due to
 * an invalid token. Tools that need the getMe cache will surface this.
 *
 * Tool result code: `FORBIDDEN` when `code === 403`, otherwise `AUTH_FAILED`.
 * When `getMe()` wrapped a timeout or another Kanboard failure (`cause`), the
 * code of that cause is reported instead: it is not a credential problem.
 */
export class AuthError extends KanboardApiError {
  public override readonly name: string = "AuthError";

  public constructor(method: string, message: string, opts: KanboardApiErrorOptions = {}) {
    super(method, message, opts);
    Object.setPrototypeOf(this, new.target.prototype);
  }

  public static override is(err: unknown): err is AuthError {
    return err instanceof AuthError;
  }

  public override toMcpToolResult(): McpToolResultError {
    // AuthError check first: KanboardApiError and AuthError have the same shape,
    // so narrowing the other way round would collapse the cause to `never`.
    const cause: unknown = this.cause;
    if (!AuthError.is(cause) && KanboardApiError.is(cause)) {
      return cause.toMcpToolResult();
    }
    return errorResult(this.code === 403 ? "FORBIDDEN" : "AUTH_FAILED", this.message, this.method);
  }
}

// ---------------------------------------------------------------------------
// NotFoundError — null returns from Kanboard getters
// ---------------------------------------------------------------------------

/**
 * Thrown when a Kanboard getter returns `null`, meaning the entity does not
 * exist on the server. Maps to `NOT_FOUND` in MCP tool responses.
 */
export class NotFoundError extends KanboardApiError {
  public override readonly name: string = "NotFoundError";

  public constructor(method: string, message: string, opts: KanboardApiErrorOptions = {}) {
    super(method, message, opts);
    Object.setPrototypeOf(this, new.target.prototype);
  }

  public static override is(err: unknown): err is NotFoundError {
    return err instanceof NotFoundError;
  }

  public override toMcpToolResult(): McpToolResultError {
    return errorResult("NOT_FOUND", this.message, this.method);
  }
}

// ---------------------------------------------------------------------------
// EntityUnavailableError — Kanboard answered `false` where one entity was asked for
// ---------------------------------------------------------------------------

/**
 * Thrown when Kanboard answers `false` to a call that returns one entity.
 *
 * Its tool result is the one of the base class (`UPSTREAM_ERROR`), with the
 * message such an answer always produced. The class only lets a caller tell
 * "Kanboard said no" from an answer that is malformed: delegated mode treats
 * it as not found, so that an id or a name cannot be probed (spec S32).
 *
 * For a project looked up by identifier or name, where Kanboard documents
 * `false`, the handler throws the subclass {@link ProjectUnavailableError}.
 */
export class EntityUnavailableError extends KanboardApiError {
  public override readonly name: string = "EntityUnavailableError";

  public constructor(method: string, message: string, opts: KanboardApiErrorOptions = {}) {
    super(method, message, opts);
    Object.setPrototypeOf(this, new.target.prototype);
  }

  public static override is(err: unknown): err is EntityUnavailableError {
    return err instanceof EntityUnavailableError;
  }
}

/** Message of {@link ProjectUnavailableError}. */
export const PROJECT_UNAVAILABLE_MESSAGE = "Project not found or not accessible.";

/**
 * Thrown when Kanboard answers `false` to `getProjectByIdentifier` or
 * `getProjectByName`. Kanboard v1.2.59 does that both when the project does
 * not exist and when the caller may not access it
 * (`ProjectProcedure::formatProjectIfAllowed`), and nothing tells the two
 * apart. Tool result: `NOT_FOUND [<method>]: Project not found or not accessible.`
 *
 * It is not a `NotFoundError`: code that rewrites those into a text of its own
 * (the project context resolver says "does not exist") leaves this one alone.
 */
export class ProjectUnavailableError extends EntityUnavailableError {
  public override readonly name: string = "ProjectUnavailableError";

  public constructor(method: string, opts: KanboardApiErrorOptions = {}) {
    super(method, PROJECT_UNAVAILABLE_MESSAGE, opts);
    Object.setPrototypeOf(this, new.target.prototype);
  }

  public static override is(err: unknown): err is ProjectUnavailableError {
    return err instanceof ProjectUnavailableError;
  }

  public override toMcpToolResult(): McpToolResultError {
    return errorResult("NOT_FOUND", this.message, this.method);
  }
}

// ---------------------------------------------------------------------------
// ResponseSchemaError — Kanboard answered with something the schema refuses
// ---------------------------------------------------------------------------

/**
 * What could be read of an answer its schema refused: the id of the entity and
 * the id of its project, each only when the answer carries it as a positive
 * integer or as a string of digits. Taken from Kanboard's answer as it came:
 * good enough to decide that something must stay hidden, never to release it.
 */
export interface LenientEntity {
  id?: number;
  project_id?: number;
}

/**
 * Thrown when Kanboard's answer to a call that returns one entity does not
 * match the schema of that entity. Tool result: the one of the base class
 * (`UPSTREAM_ERROR`); `entity` is never part of it.
 *
 * `entity` lets delegated mode keep such a row hidden: a row that cannot be
 * placed in a project the person may see must answer like one that does not
 * exist, or the error itself would say that it exists (spec S32).
 */
export class ResponseSchemaError extends KanboardApiError {
  public override readonly name: string = "ResponseSchemaError";
  /** What could be read of the refused answer; `undefined` when nothing could. */
  public readonly entity: LenientEntity | undefined;

  public constructor(method: string, message: string, entity?: LenientEntity, opts: KanboardApiErrorOptions = {}) {
    super(method, message, opts);
    this.entity = entity;
    Object.setPrototypeOf(this, new.target.prototype);
  }

  public static override is(err: unknown): err is ResponseSchemaError {
    return err instanceof ResponseSchemaError;
  }
}

// ---------------------------------------------------------------------------
// ValidationError — Zod failures, JSON-RPC -32602, Kanboard 422
// ---------------------------------------------------------------------------

/**
 * Thrown when Zod input validation fails, when Kanboard returns a JSON-RPC
 * `-32602 Invalid params` error, or when pre-flight checks (e.g. file size)
 * fail before any HTTP request is sent.
 *
 * `details` typically contains `ZodIssue[]` or a descriptive object.
 */
export class ValidationError extends KanboardApiError {
  public override readonly name: string = "ValidationError";
  public readonly details: unknown;

  public constructor(
    method: string,
    message: string,
    details?: unknown,
    opts: KanboardApiErrorOptions = {},
  ) {
    super(method, message, opts);
    this.details = details;
    Object.setPrototypeOf(this, new.target.prototype);
  }

  public static override is(err: unknown): err is ValidationError {
    return err instanceof ValidationError;
  }

  public override toMcpToolResult(): McpToolResultError {
    return errorResult("VALIDATION_ERROR", this.message, this.method);
  }
}

// ---------------------------------------------------------------------------
// ConfigError — env var problems and .kanboard.yaml problems
// ---------------------------------------------------------------------------

/**
 * Thrown when required env vars are missing, have invalid values, or when
 * `.kanboard.yaml` fails schema validation or is unreadable.
 * Does NOT extend KanboardApiError — config failures are not API-level.
 */
export class ConfigError extends Error {
  public override readonly name: string = "ConfigError";
  public readonly details: unknown;

  public constructor(message: string, details?: unknown) {
    super(message);
    this.details = details;
    Object.setPrototypeOf(this, new.target.prototype);
  }

  public static is(err: unknown): err is ConfigError {
    return err instanceof ConfigError;
  }

  public toMcpToolResult(): McpToolResultError {
    return errorResult("CONFIG_ERROR", this.message);
  }
}

// ---------------------------------------------------------------------------
// ProjectContextError — the caller's project arguments, not the server config
// ---------------------------------------------------------------------------

/**
 * Why a project context could not be resolved:
 * - `missing`   — no project_id / project_identifier (and no usable .kanboard.yaml).
 * - `not_found` — the given or configured project does not exist on Kanboard.
 */
export type ProjectContextFailure = "missing" | "not_found";

/**
 * Thrown by `resolveProjectContext` when the project cannot be resolved.
 *
 * It is a `ConfigError` (existing `ConfigError` checks keep matching), but it
 * describes the request, not a server misconfiguration, so its tool result
 * code is `VALIDATION_ERROR` (`missing`) or `NOT_FOUND` (`not_found`) instead
 * of `CONFIG_ERROR`.
 */
export class ProjectContextError extends ConfigError {
  public override readonly name: string = "ProjectContextError";
  public readonly reason: ProjectContextFailure;

  public constructor(reason: ProjectContextFailure, message: string, details?: unknown) {
    super(message, details);
    this.reason = reason;
    Object.setPrototypeOf(this, new.target.prototype);
  }

  public static override is(err: unknown): err is ProjectContextError {
    return err instanceof ProjectContextError;
  }

  public override toMcpToolResult(): McpToolResultError {
    return errorResult(this.reason === "missing" ? "VALIDATION_ERROR" : "NOT_FOUND", this.message);
  }
}

// ---------------------------------------------------------------------------
// TimeoutError — AbortSignal.timeout() triggered
// ---------------------------------------------------------------------------

/**
 * Thrown when a fetch request exceeds the configured timeout via
 * `AbortSignal.timeout()`. Distinct from generic network errors.
 */
export class TimeoutError extends KanboardApiError {
  public override readonly name: string = "TimeoutError";

  public constructor(method: string, message: string, opts: KanboardApiErrorOptions = {}) {
    super(method, message, opts);
    Object.setPrototypeOf(this, new.target.prototype);
  }

  public static override is(err: unknown): err is TimeoutError {
    return err instanceof TimeoutError;
  }

  public override toMcpToolResult(): McpToolResultError {
    return errorResult("TIMEOUT", this.message, this.method);
  }
}

// ---------------------------------------------------------------------------
// RateLimitedError — this server did not send the request
// ---------------------------------------------------------------------------

/**
 * Why a request was not sent: Kanboard asked for fewer (`rate_limited`), failed
 * (`failing`) or refused (`refused`) several requests before it, too many wait
 * already (`too_many`), or the server is shutting down (`stopped`).
 */
export type RateLimitReason = "rate_limited" | "failing" | "refused" | "too_many" | "stopped";

/**
 * Thrown when a request was NOT sent to Kanboard, because this server spares it
 * for now (`src/handler/pace.ts`, stdio only). Tool result: `RATE_LIMITED`.
 *
 * An HTTP 429 of Kanboard itself is no such error: that request was sent, and
 * stays an `UPSTREAM_ERROR`.
 */
export class RateLimitedError extends KanboardApiError {
  public override readonly name: string = "RateLimitedError";
  public readonly reason: RateLimitReason;

  public constructor(method: string, message: string, reason: RateLimitReason) {
    super(method, message);
    this.reason = reason;
    Object.setPrototypeOf(this, new.target.prototype);
  }

  public static override is(err: unknown): err is RateLimitedError {
    return err instanceof RateLimitedError;
  }

  public override toMcpToolResult(): McpToolResultError {
    return errorResult("RATE_LIMITED", this.message, this.method);
  }
}

// ---------------------------------------------------------------------------
// toToolErrorResult — any thrown value → coded MCP error result
// ---------------------------------------------------------------------------

function formatZodIssues(err: ZodError): string {
  return err.issues
    .map((issue) => (issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message))
    .join("; ");
}

/**
 * Shape any value thrown by a tool into an MCP error result with a stable code.
 *
 * - `KanboardApiError` (and subclasses) and `ConfigError` (and subclasses) use
 *   their own `toMcpToolResult()`.
 * - `ZodError` → `VALIDATION_ERROR` listing each issue as `path: message`.
 * - Anything else → `INTERNAL_ERROR` with a generic message: no original
 *   message, no stack, nothing that could carry a secret. `onUnexpected` is
 *   called with the original value so the server can log it.
 *
 * @param err          - The thrown value.
 * @param onUnexpected - Called only for values that become `INTERNAL_ERROR`.
 */
export function toToolErrorResult(
  err: unknown,
  onUnexpected?: (err: unknown) => void,
): McpToolResultError {
  if (KanboardApiError.is(err) || ConfigError.is(err)) {
    return err.toMcpToolResult();
  }
  if (err instanceof ZodError) {
    return errorResult("VALIDATION_ERROR", formatZodIssues(err));
  }
  onUnexpected?.(err);
  return errorResult("INTERNAL_ERROR", INTERNAL_ERROR_MESSAGE);
}
