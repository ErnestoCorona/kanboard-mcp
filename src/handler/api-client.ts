/**
 * Low-level JSON-RPC 2.0 transport for the Kanboard API.
 *
 * Responsibilities:
 * - Single POST endpoint: `${config.url}/jsonrpc.php`
 * - HTTP Basic auth header construction (mode-aware: personal / app)
 * - JSON-RPC 2.0 envelope construction (single call and batch array)
 * - Timeout via AbortSignal.timeout() — per-attempt, each retry gets its own signal
 * - Cancellation via an optional caller signal (HTTP transport: one per request):
 *   once it is aborted, the pending call fails, nothing is retried and nothing
 *   further is sent
 * - Redirects of the endpoint: followed by default (stdio), refused with
 *   `followRedirects: false` (HTTP transport)
 * - Size of an answer: not limited by default (stdio). With `answerLimit` (HTTP
 *   transport) the body is read as a stream and counted: an answer above the
 *   limit, or one there is no room for, is dropped and fails the call, and is
 *   not asked for again. A body that stops arriving fails as the request would
 *   have before its headers: a timeout as a timeout, a connection that breaks
 *   off as a network error
 * - Pace of the requests: none by default. With `pace` (stdio) every request, a
 *   retry included, waits for its turn, or is refused without being sent
 * - Retry policy: idempotent methods only (get*, search*, find*), max 2 retries
 * - Exponential backoff: [300ms, 900ms]
 * - HTTP error → typed error mapping (two levels: transport + JSON-RPC)
 * - Batch response alignment by id (Kanboard may return results out of order)
 * - PHP messages in front of the JSON of an answer (`display_errors`) are skipped
 * - The answer of a write that cannot be read, or is dropped: the error says that it may be stored
 * - Logging (safe: only method name, param keys — NEVER the full params or auth header)
 *
 * This class is intentionally method-agnostic. It does NOT know about
 * Kanboard's `null`/`false` result semantics — those live in `kanboard.ts`.
 */

import type { Logger } from "pino";
import {
  KanboardApiError,
  AuthError,
  TimeoutError,
  ConfigError,
  RateLimitedError,
} from "../shared/errors.js";
import type { Pace } from "./pace.js";
import { toolCallSignal } from "./tool-call.js";
import type { KanboardConfig, BatchCall, BatchResult } from "../shared/types.js";
import {
  DEFAULT_TIMEOUT_MS,
  RETRY_MAX_ATTEMPTS,
  RETRY_BACKOFF_MS,
  RETRYABLE_HTTP_STATUSES,
  IDEMPOTENT_METHOD_PREFIXES,
  JSONRPC_ENDPOINT_PATH,
  JSONRPC_USERNAME_APP_MODE,
} from "../shared/constants.js";
import { createLogger } from "../shared/logger.js";

// ---------------------------------------------------------------------------
// Public API types
// ---------------------------------------------------------------------------

/**
 * Options passed to the ApiClient constructor.
 *
 * @param config  - Kanboard connection config (url, apiToken, mode, username?, timeoutMs?).
 *                  In personal mode, `config.username` MUST be set; otherwise ConfigError is thrown.
 *                  In app mode, `config.username` is ignored — the literal "jsonrpc" is used.
 * @param logger  - Optional Pino logger injection (used in tests). Defaults to createLogger().
 * @param fetchImpl - Optional fetch implementation injection (used with undici MockAgent in tests).
 *                  Defaults to global fetch.
 * @param signal  - Optional. Cancels the work of this client: once it is aborted, a pending
 *                  call fails at once, is not retried, and every later call fails before
 *                  anything is sent. The HTTP transport passes the signal of the request it
 *                  serves; stdio passes none.
 * @param followRedirects - Whether a redirect of the JSON-RPC endpoint is followed. Default
 *                  `true` (fetch's own behaviour: a 307/308 re-sends the body, and the
 *                  `Authorization` header to the same origin). `false`: a 3xx answer is an
 *                  error that tells the operator to set `KANBOARD_URL` to the final URL.
 * @param answerLimit - Optional. Bounds what an answer of Kanboard may cost: see
 *                  {@link AnswerLimit}. Without it an answer of any size is read whole
 *                  (stdio).
 * @param pace    - Optional. The pace of all requests of this process: see {@link Pace}. A
 *                  request it refuses fails with a `RateLimitedError` and is never sent.
 *                  Without it (HTTP transport) every request is sent at once.
 */
export interface ApiClientOptions {
  config: KanboardConfig;
  logger?: Logger;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  followRedirects?: boolean;
  answerLimit?: AnswerLimit;
  pace?: Pace;
}

/**
 * A bound on the answers of Kanboard, for a client that serves many callers
 * from one process (the HTTP transport). With it the body of an answer is read
 * as a stream, and every chunk is counted as it arrives:
 *
 * - an answer that declares (`Content-Length`) more than `maxBytes` is refused
 *   before anything of it is read; one that turns out larger is dropped at the
 *   chunk that passes `maxBytes`;
 * - every chunk is offered to `reserve` with its size in bytes. `false` means
 *   there is no room for it: the answer is dropped.
 *
 * A dropped answer is not read further (its body is cancelled), fails the call
 * with a `KanboardApiError` (tool result `UPSTREAM_ERROR`) that says which of
 * the two it was (and, for a write, that it may be stored), and is never asked
 * for again by the retry logic: the same answer would come back. `giveBack`
 * is then told how many bytes had been reserved for it; so it is for an answer
 * that cannot be used for any other reason (it broke off, it timed out, its
 * caller is gone, it is not JSON).
 *
 * A body that stops arriving fails the call as the request would have before
 * its headers came: the time limit of the attempt as a `TimeoutError`
 * (`TIMEOUT`, not retried), a connection that breaks off as a network error
 * (`UPSTREAM_ERROR`, retried for an idempotent method). A body that arrived
 * whole and is not JSON (see {@link parseAnswer}) fails as `Server returned
 * non-JSON response`.
 *
 * The bytes of an answer that was taken stay reserved: whoever gave the limit
 * knows how long the data lives. Only a complete body is decoded and parsed.
 * Bytes are counted as fetch hands them out, that is after decompression, and
 * collected in one buffer that grows with them: never one object per chunk.
 */
export interface AnswerLimit {
  /** Largest body of one answer, in bytes. */
  maxBytes: number;
  /**
   * Called for every chunk of a body, with its size in bytes, before the chunk
   * is kept. Return `false` to refuse it.
   */
  reserve: (bytes: number) => boolean;
  /** Called with the bytes reserved for an answer that was dropped. Optional. */
  giveBack?: (bytes: number) => void;
  /**
   * Called once for every answer of Kanboard with a 2xx status, before its
   * body is read, also when the body is then dropped: Kanboard accepted the
   * credentials of the call (wrong ones are answered with 401). Optional. The
   * HTTP transport notes it for its access line.
   */
  accepted?: () => void;
}

// ---------------------------------------------------------------------------
// Internal JSON-RPC envelope shapes
// ---------------------------------------------------------------------------

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params?: unknown;
}

interface JsonRpcSuccessResponse<T = unknown> {
  jsonrpc: "2.0";
  id: number;
  result: T;
}

interface JsonRpcErrorResponse {
  jsonrpc: "2.0";
  id: number;
  error: { code: number; message: string; data?: unknown };
}

type JsonRpcResponse<T = unknown> = JsonRpcSuccessResponse<T> | JsonRpcErrorResponse;

// ---------------------------------------------------------------------------
// Type guards
// ---------------------------------------------------------------------------

function isJsonRpcError(v: unknown): v is JsonRpcErrorResponse {
  return (
    typeof v === "object" &&
    v !== null &&
    "error" in v &&
    typeof (v as Record<string, unknown>)["error"] === "object"
  );
}

function isJsonRpcSuccess<T>(v: unknown): v is JsonRpcSuccessResponse<T> {
  return (
    typeof v === "object" &&
    v !== null &&
    "result" in v &&
    !("error" in v)
  );
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// ---------------------------------------------------------------------------
// Retry helpers
// ---------------------------------------------------------------------------

/**
 * Wait `ms`. With a `signal`, the wait ends as soon as the signal is aborted
 * (or at once when it already is): nobody is left to retry for.
 */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) return new Promise((resolve) => setTimeout(resolve, ms));
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Message of the error a cancelled call fails with (see `ApiClientOptions.signal`). */
const CANCELLED_MESSAGE = "Request cancelled: its caller is gone or the server is shutting down.";

/** At most this much of a `Location` header is logged. */
const LOGGED_LOCATION_MAX_LENGTH = 500;

/**
 * Errors of an answer that was dropped because of an {@link AnswerLimit}. They
 * carry no code, as a network error does, but must never be retried: asking
 * again would bring the same answer.
 */
const DROPPED_ANSWERS = new WeakSet<KanboardApiError>();

/** Of those, the errors of an answer that was larger than `maxBytes`: see {@link isAnswerTooLarge}. */
const TOO_LARGE_ANSWERS = new WeakSet<KanboardApiError>();

/**
 * Whether `err` is the error of an answer that was dropped because it is
 * larger than the `maxBytes` of its {@link AnswerLimit} (declared or counted),
 * of a single call or of a batch. Not for an answer there was no room for, and
 * never for an error built elsewhere with the same text.
 *
 * Delegated mode needs it: the answer to a task or project nobody may see can
 * be dropped for its size where the answer for one that does not exist (403,
 * `false`) is not, and the two must look alike (spec S32).
 */
export function isAnswerTooLarge(err: unknown): boolean {
  return err instanceof KanboardApiError && TOO_LARGE_ANSWERS.has(err);
}

/** Errors of requests that were not sent, because their caller left while they waited. */
const WITHDRAWN = new WeakSet<object>();

function isWithdrawn(err: unknown): boolean {
  return typeof err === "object" && err !== null && WITHDRAWN.has(err);
}

/**
 * Whether `err` is the error of a request that never went out: the `pace` refused it, or its
 * caller left while it waited for its turn. Such an error says nothing about Kanboard's data.
 */
export function wasNotSent(err: unknown): boolean {
  return err instanceof RateLimitedError || isWithdrawn(err);
}

/** Added to the error of a write whose answer cannot be read, or was dropped: Kanboard has executed it, or not. */
const MAYBE_STORED = ". The write may be stored: check before a retry";

/** The error text for an answer that cannot be read: `text`, and for a write what that means. */
function unreadable(text: string, isWrite: boolean): string {
  return isWrite ? `${text}${MAYBE_STORED}` : text;
}

/** How the JSON-RPC server of Kanboard starts an answer, single or batch. */
const ANSWER_START = /\[?\{"jsonrpc":/;

/**
 * Parse the text of an answer. When it is not JSON, what comes before the first
 * JSON-RPC envelope is skipped: PHP with `display_errors` on writes its warnings
 * there, and the call was executed all the same. The rest must be JSON up to its
 * end, and the caller still checks the ids, so nothing but the answer is taken.
 *
 * @returns the parsed value, and how many characters were skipped before it.
 * @throws the `SyntaxError` of the whole text when there is no answer in it.
 */
function parseAnswer(text: string): { value: unknown; skipped: number } {
  try {
    return { value: JSON.parse(text) as unknown, skipped: 0 };
  } catch (err) {
    const start = text.search(ANSWER_START);
    if (start <= 0) throw err;
    try {
      return { value: JSON.parse(text.slice(start)) as unknown, skipped: start };
    } catch {
      throw err;
    }
  }
}

const BYTES_PER_MIB = 1024 * 1024;

/** First size of the buffer an answer is collected in, unless its first chunk is larger. */
const ANSWER_BUFFER_START_BYTES = 16 * 1024;

/**
 * The bytes of one answer, collected in ONE buffer that doubles when it is
 * full, never beyond `maxBytes`. Not a list of the chunks as they came: a body
 * may arrive one byte per chunk, and every chunk kept as an object of its own
 * cost about two hundred bytes of heap per byte of answer (T16 check, finding
 * C). Copying is linear in the answer: each byte is copied once on arrival and
 * on average about once more when the buffer grows.
 */
class AnswerBytes {
  readonly #maxBytes: number;
  #buffer = new Uint8Array(0);
  #length = 0;

  public constructor(maxBytes: number) {
    this.#maxBytes = maxBytes;
  }

  /** Add `chunk`. The caller has made sure that the answer stays within `maxBytes`. */
  public append(chunk: Uint8Array): void {
    const needed = this.#length + chunk.byteLength;
    if (needed > this.#buffer.byteLength) {
      let capacity = Math.max(this.#buffer.byteLength * 2, ANSWER_BUFFER_START_BYTES);
      while (capacity < needed) capacity *= 2;
      const grown = new Uint8Array(Math.max(needed, Math.min(capacity, this.#maxBytes)));
      grown.set(this.#buffer.subarray(0, this.#length));
      this.#buffer = grown;
    }
    this.#buffer.set(chunk, this.#length);
    this.#length = needed;
  }

  /** The bytes so far, without a copy. */
  public bytes(): Uint8Array {
    return this.#buffer.subarray(0, this.#length);
  }

  /** Let go of the buffer. */
  public clear(): void {
    this.#buffer = new Uint8Array(0);
    this.#length = 0;
  }
}

/** A limit in bytes as an error text names it: in MiB when it is a whole number of them. */
function formatLimit(bytes: number): string {
  return bytes >= BYTES_PER_MIB && bytes % BYTES_PER_MIB === 0
    ? `${String(bytes / BYTES_PER_MIB)} MiB`
    : `${String(bytes)} bytes`;
}

/** The error text for an answer that was dropped: `advice` is how a read may be repeated, a write must not be. */
function dropped(text: string, advice: string, isWrite: boolean): string {
  return isWrite ? unreadable(text, isWrite) : `${text}. ${advice}`;
}

/** The error of an answer that is larger than `limit.maxBytes`. */
function answerTooLarge(methodCtx: string, limit: AnswerLimit, isWrite: boolean): KanboardApiError {
  const err = new KanboardApiError(
    methodCtx,
    dropped(
      `Kanboard's answer is larger than this server reads (limit: ${formatLimit(limit.maxBytes)} per answer)`,
      "Narrow the request: use a search, or a smaller project scope.",
      isWrite,
    ),
  );
  DROPPED_ANSWERS.add(err);
  TOO_LARGE_ANSWERS.add(err);
  return err;
}

/** The error of an answer `limit.reserve` had no room for. */
function noRoomForAnswer(methodCtx: string, isWrite: boolean): KanboardApiError {
  const err = new KanboardApiError(
    methodCtx,
    dropped(
      "This server is holding too much Kanboard data for other requests right now",
      "Repeat the call in a moment; narrow it (a search, a smaller project scope) if it keeps failing.",
      isWrite,
    ),
  );
  DROPPED_ANSWERS.add(err);
  return err;
}

/**
 * Returns true if the JSON-RPC method is idempotent (read-only) and safe to retry.
 * Decision is driven by method name prefix per NFR-Retry and constants.ts.
 */
function isIdempotentMethod(method: string): boolean {
  return IDEMPOTENT_METHOD_PREFIXES.some((prefix) => method.startsWith(prefix));
}

/**
 * Returns true if the HTTP status code triggers a retry for idempotent methods.
 */
function isRetryableStatus(status: number): boolean {
  return (RETRYABLE_HTTP_STATUSES as readonly number[]).includes(status);
}

/**
 * Parse the Retry-After header as seconds, capped at 30s.
 * Returns undefined when the header is absent or unparseable.
 */
function parseRetryAfter(header: string | null): number | undefined {
  if (header === null) return undefined;
  const parsed = parseInt(header, 10);
  if (isNaN(parsed) || parsed < 0) return undefined;
  return Math.min(parsed, 30);
}

// ---------------------------------------------------------------------------
// ApiClient
// ---------------------------------------------------------------------------

/**
 * Low-level JSON-RPC 2.0 transport client for Kanboard.
 *
 * Auth mode contract:
 * - `mode === "personal"`: `config.username` MUST be non-empty — throws `ConfigError` on ctor.
 * - `mode === "app"`: username is forced to `JSONRPC_USERNAME_APP_MODE` ("jsonrpc");
 *   `config.username` if present is silently ignored.
 *
 * This class is intentionally unaware of Kanboard's per-method result semantics
 * (null / false). Those are handled upstream in `kanboard.ts`.
 */
export class ApiClient {
  readonly #baseUrl: string;
  readonly #endpoint: string;
  readonly #authHeader: string;
  readonly #defaultTimeoutMs: number;
  readonly #logger: Logger;
  readonly #fetch: typeof fetch;
  readonly #signal: AbortSignal | undefined;
  readonly #followRedirects: boolean;
  readonly #answerLimit: AnswerLimit | undefined;
  readonly #pace: Pace | undefined;
  #callId = 0;

  public constructor(opts: ApiClientOptions) {
    const { config } = opts;

    // Resolve username based on auth mode
    let username: string;
    if (config.mode === "app") {
      username = JSONRPC_USERNAME_APP_MODE;
    } else {
      // personal mode: username is mandatory
      if (!config.username) {
        throw new ConfigError("KANBOARD_USERNAME required for personal mode");
      }
      username = config.username;
    }

    const normalized = config.url.replace(/\/+$/, "");
    this.#baseUrl = normalized;
    this.#endpoint = `${normalized}${JSONRPC_ENDPOINT_PATH}`;
    this.#authHeader = `Basic ${Buffer.from(`${username}:${config.apiToken}`).toString("base64")}`;
    this.#defaultTimeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#logger = opts.logger ?? createLogger();
    this.#fetch = opts.fetchImpl ?? fetch;
    this.#signal = opts.signal;
    this.#followRedirects = opts.followRedirects ?? true;
    this.#answerLimit = opts.answerLimit;
    this.#pace = opts.pace;
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  /**
   * The configured Kanboard base URL (`KANBOARD_URL`) without trailing slashes.
   * Read-only: used to build absolute task / project URLs when Kanboard
   * returns none or a relative one (spec S20).
   */
  public get baseUrl(): string {
    return this.#baseUrl;
  }

  /**
   * Execute a single JSON-RPC call and return the `result` field.
   *
   * - Returns `result` as-is, including `null` and `false`. Semantic interpretation
   *   of those values is the responsibility of the caller (`kanboard.ts`).
   * - Throws `AuthError` on HTTP 401/403.
   * - Throws `TimeoutError` on AbortSignal / network abort.
   * - Throws `RateLimitedError` when the `pace` refused the request: it was not sent. When it
   *   refused only a retry, the error of the try before is thrown instead.
   * - Throws `KanboardApiError` on other HTTP errors or JSON-RPC `error` body.
   * - Retries on transient errors (429, 502–504, network) for idempotent methods only.
   *
   * @param method - JSON-RPC method name (e.g. "getTask", "createTask").
   * @param params - Optional JSON-RPC params object.
   * @returns The `result` field from the JSON-RPC success envelope.
   */
  public async call<TResult>(method: string, params?: unknown): Promise<TResult> {
    const idempotent = isIdempotentMethod(method);
    const maxAttempts = idempotent ? 1 + RETRY_MAX_ATTEMPTS : 1;

    this.#logger.debug(
      { method, paramsKeys: params != null && typeof params === "object" && !Array.isArray(params)
          ? Object.keys(params as Record<string, unknown>)
          : [] },
      "json-rpc call starting",
    );

    let lastError: KanboardApiError | null = null;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) {
        const delay = RETRY_BACKOFF_MS[attempt - 1] ?? RETRY_BACKOFF_MS[RETRY_BACKOFF_MS.length - 1] ?? 900;
        this.#logger.warn({ method, attempt, delayMs: delay }, "retrying json-rpc call");
        await sleep(delay, this.#signal);
      }

      const requestId = ++this.#callId;
      const body = this.#buildSingleBody(method, params, requestId);

      try {
        const raw = await this.#doFetch(body, method, !idempotent);

        // Validate single-call response shape
        if (Array.isArray(raw)) {
          const err = new KanboardApiError(
            method,
            unreadable("Response shape mismatch: expected single envelope, got array", !idempotent),
            { code: -32700 },
          );
          this.#logger.error({ method, code: -32700, message: err.message }, "json-rpc shape error");
          throw err;
        }

        if (!isObject(raw)) {
          const err = new KanboardApiError(method, unreadable("Server returned non-JSON response", !idempotent), {
            code: -32700,
          });
          this.#logger.error({ method, code: -32700, message: err.message }, "json-rpc parse error");
          throw err;
        }

        const envelope = raw as unknown as JsonRpcResponse<TResult>;

        // Validate id matches
        if (envelope.id !== requestId) {
          const err = new KanboardApiError(method, unreadable("Mismatched request id", !idempotent), { code: -32700 });
          this.#logger.error({ method, code: -32700, message: err.message }, "json-rpc id mismatch");
          throw err;
        }

        if (isJsonRpcError(envelope)) {
          const rpcErr = envelope.error;
          const err = new KanboardApiError(method, rpcErr.message, { code: rpcErr.code });
          this.#logger.error({ method, code: rpcErr.code, message: rpcErr.message }, "json-rpc error response");
          // JSON-RPC app-level errors are NOT transient — no retry
          throw err;
        }

        if (isJsonRpcSuccess<TResult>(envelope)) {
          return envelope.result;
        }

        // Malformed envelope (no result, no error)
        const err = new KanboardApiError(method, unreadable("Server returned non-JSON response", !idempotent), {
          code: -32700,
        });
        this.#logger.error({ method, code: -32700, message: err.message }, "json-rpc malformed envelope");
        throw err;

      } catch (err) {
        // The try before was sent, and says more than that this one was not.
        if (err instanceof RateLimitedError) throw lastError ?? err;

        if (err instanceof TimeoutError || err instanceof AuthError) {
          // Never retry these
          throw err;
        }

        if (this.#isCancelled() || isWithdrawn(err)) {
          // Nobody waits for the result any more: no retry, and nothing to report as a failure.
          this.#logger.debug({ method }, "json-rpc call cancelled");
          throw err;
        }

        if (err instanceof KanboardApiError) {
          // Check if we should retry (HTTP transport errors only, not JSON-RPC app errors)
          // We retry if: idempotent + has retryable cause + not last attempt
          const isTransport = this.#isTransportError(err);
          if (idempotent && isTransport && attempt < maxAttempts - 1) {
            lastError = err;
            continue;
          }
          this.#logger.error({ method, code: err.code, message: err.message }, "json-rpc call failed");
          throw err;
        }

        throw err;
      }
    }

    // Exhausted retries
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    throw lastError!;
  }

  /**
   * Execute a JSON-RPC 2.0 batch request.
   *
   * - Sends a single POST with an array body.
   * - Aligns response items to input order by `id` (Kanboard may return out of order).
   * - Returns a `BatchResult[]` — one entry per input call.
   * - Retries the whole batch on transient errors only if ALL calls are idempotent.
   * - Never retries batches containing mutations.
   *
   * @param calls - Array of BatchCall items. The `id` field of each call is used
   *   as its index key for response alignment.
   * @returns Array of BatchResult, aligned to input order.
   */
  public async batch(calls: BatchCall[]): Promise<BatchResult<unknown>[]> {
    if (calls.length === 0) return [];

    const allIdempotent = calls.every((c) => isIdempotentMethod(c.method));
    const maxAttempts = allIdempotent ? 1 + RETRY_MAX_ATTEMPTS : 1;

    this.#logger.debug(
      { methods: calls.map((c) => c.method), count: calls.length },
      "json-rpc batch starting",
    );

    let lastError: KanboardApiError | null = null;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) {
        const delay = RETRY_BACKOFF_MS[attempt - 1] ?? RETRY_BACKOFF_MS[RETRY_BACKOFF_MS.length - 1] ?? 900;
        this.#logger.warn({ count: calls.length, attempt, delayMs: delay }, "retrying json-rpc batch");
        await sleep(delay, this.#signal);
      }

      const body = this.#buildBatchBody(calls);
      // Use the first method name for error context
      const methodCtx = calls[0]?.method ?? "batch";

      try {
        const raw = await this.#doFetch(body, methodCtx, !allIdempotent);

        // Must be an array
        if (!Array.isArray(raw)) {
          const err = new KanboardApiError(
            methodCtx,
            unreadable("Response shape mismatch: expected array for batch, got single envelope", !allIdempotent),
            { code: -32700 },
          );
          this.#logger.error({ code: -32700, message: err.message }, "json-rpc batch shape error");
          throw err;
        }

        // Align by id and build BatchResult[]
        return this.#alignBatchResponse(calls, raw);

      } catch (err) {
        if (err instanceof RateLimitedError) throw lastError ?? err;

        if (err instanceof TimeoutError || err instanceof AuthError) {
          throw err;
        }

        if (this.#isCancelled() || isWithdrawn(err)) {
          this.#logger.debug({ count: calls.length }, "json-rpc batch cancelled");
          throw err;
        }

        if (err instanceof KanboardApiError) {
          const isTransport = this.#isTransportError(err);
          if (allIdempotent && isTransport && attempt < maxAttempts - 1) {
            lastError = err;
            continue;
          }
          this.#logger.error({ code: err.code, message: err.message }, "json-rpc batch failed");
          throw err;
        }

        throw err;
      }
    }

    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    throw lastError!;
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /**
   * Build the JSON-RPC request body for a single call.
   */
  #buildSingleBody(method: string, params: unknown, id: number): string {
    const envelope: JsonRpcRequest = { jsonrpc: "2.0", id, method };
    if (params !== undefined) {
      envelope.params = params;
    }
    return JSON.stringify(envelope);
  }

  /**
   * Build the JSON-RPC request body for a batch of calls.
   */
  #buildBatchBody(calls: BatchCall[]): string {
    const envelopes: JsonRpcRequest[] = calls.map((c) => {
      const env: JsonRpcRequest = { jsonrpc: "2.0", id: c.id, method: c.method };
      if (Object.keys(c.params).length > 0) {
        env.params = c.params;
      }
      return env;
    });
    return JSON.stringify(envelopes);
  }

  /** Whether the caller's signal (if any) has been aborted: see `ApiClientOptions.signal`. */
  #isCancelled(): boolean {
    return this.#signal?.aborted === true;
  }

  /** The error of a cancelled call. Callers must not retry it: check `#isCancelled()`. */
  #cancelledError(methodCtx: string, cause?: unknown): KanboardApiError {
    return new KanboardApiError(methodCtx, CANCELLED_MESSAGE, cause === undefined ? {} : { cause });
  }

  /**
   * {@link #send}, when it is the turn of this request if there is a `pace`. A write is not
   * sent any more once its tool call has been cancelled: its caller may have repeated it. A read
   * is, because other calls can wait for the same one (the project, the user).
   */
  async #doFetch(body: string, methodCtx: string, isWrite: boolean): Promise<unknown> {
    if (this.#pace === undefined) return this.#send(body, methodCtx, isWrite);
    const withdrawn = isWrite ? toolCallSignal() : undefined;
    try {
      return await this.#pace.run(
        methodCtx,
        (answered) => this.#send(body, methodCtx, isWrite, answered),
        this.#signal,
        withdrawn,
      );
    } catch (err) {
      // Refused by the pace, or sent and failed.
      if (err instanceof KanboardApiError) throw err;
      // The caller left while the request waited for its turn.
      const hasLeft = this.#isCancelled() || withdrawn?.aborted === true;
      if (!hasLeft) throw err;
      const cancelled = this.#cancelledError(methodCtx, err);
      WITHDRAWN.add(cancelled);
      throw cancelled;
    }
  }

  /**
   * Execute a single POST fetch to the JSON-RPC endpoint and read its answer to the end.
   * `answered` is told of the response as soon as its headers are there.
   * Handles timeout, cancellation, network errors, and HTTP-level error mapping.
   * Returns the parsed JSON body (type unknown — caller validates shape).
   */
  async #send(
    body: string,
    methodCtx: string,
    isWrite: boolean,
    answered?: (res: Response) => void,
  ): Promise<unknown> {
    // A cancelled client sends nothing more, not even a request that would be aborted at once.
    if (this.#isCancelled()) throw this.#cancelledError(methodCtx);

    let res: Response;
    const timeout = AbortSignal.timeout(this.#defaultTimeoutMs);

    try {
      res = await this.#fetch(this.#endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: this.#authHeader,
        },
        body,
        signal: this.#signal === undefined ? timeout : AbortSignal.any([timeout, this.#signal]),
        // Without the option fetch follows redirects, as it always did here.
        ...(this.#followRedirects ? {} : { redirect: "manual" as const }),
      });
    } catch (err) {
      if (this.#isCancelled()) throw this.#cancelledError(methodCtx, err);
      // Network error or AbortSignal.timeout() fired
      const isTimeout =
        (err instanceof DOMException && err.name === "TimeoutError") ||
        (err instanceof Error && err.name === "TimeoutError");
      if (isTimeout) {
        const te = new TimeoutError(methodCtx, `Request timed out after ${String(this.#defaultTimeoutMs)}ms`, { cause: err });
        throw te;
      }
      // Other network errors (ECONNREFUSED, etc.) — treat as transient
      const ne = new KanboardApiError(methodCtx, `Network error: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
      throw ne;
    }
    answered?.(res);

    // A redirect that was not followed (`followRedirects: false`). Following it would send the
    // caller's request, and to the same origin its credentials, wherever the answer points.
    if (!this.#followRedirects && res.status >= 300 && res.status < 400) {
      this.#logger.warn(
        {
          method: methodCtx,
          status: res.status,
          location: res.headers.get("Location")?.slice(0, LOGGED_LOCATION_MAX_LENGTH) ?? null,
        },
        "Kanboard answered with a redirect, which is not followed: set KANBOARD_URL to the final URL",
      );
      void res.body?.cancel().catch(() => undefined);
      // The target stays in the log: the caller only learns what the operator has to fix.
      throw new KanboardApiError(
        methodCtx,
        `Kanboard answered with a redirect (HTTP ${String(res.status)}), which is not followed. ` +
          "KANBOARD_URL must be the final URL of the Kanboard instance.",
        { code: res.status },
      );
    }

    // HTTP-level error handling
    if (!res.ok) {
      const retryAfterHeader = res.headers.get("Retry-After");
      const retryAfter = parseRetryAfter(retryAfterHeader);

      if (res.status === 401 || res.status === 403) {
        // The status is kept as `code` so tool results can tell AUTH_FAILED (401)
        // from FORBIDDEN (403).
        const err = new AuthError(methodCtx, `HTTP ${String(res.status)} Unauthorized/Forbidden`, {
          code: res.status,
          cause: undefined,
        });
        throw err;
      }

      if (res.status === 404) {
        throw new KanboardApiError(methodCtx, "Endpoint not found", { code: 404 });
      }

      if (res.status === 429) {
        const retryAfterOpt = retryAfter !== undefined ? { retryAfter } : {};
        throw new KanboardApiError(methodCtx, "Rate limited", { code: 429, ...retryAfterOpt });
      }

      // 5xx
      throw new KanboardApiError(
        methodCtx,
        `HTTP ${String(res.status)} error`,
        { code: res.status },
      );
    }

    // With a limit the body is counted while it is read; without one, read whole.
    if (this.#answerLimit !== undefined) {
      return this.#readLimited(res, methodCtx, isWrite, this.#answerLimit, timeout);
    }

    try {
      return this.#parse(await res.text(), methodCtx);
    } catch (err) {
      if (this.#isCancelled()) throw this.#cancelledError(methodCtx, err);
      throw new KanboardApiError(
        methodCtx,
        unreadable("Server returned non-JSON response", isWrite),
        { code: -32700, cause: err },
      );
    }
  }

  /** {@link parseAnswer}, and a line in the log when something had to be skipped. */
  #parse(text: string, methodCtx: string): unknown {
    const { value, skipped } = parseAnswer(text);
    if (skipped > 0) {
      // Not the text itself: it holds paths of the server, and may hold data of a task.
      this.#logger.warn(
        { method: methodCtx, skippedCharacters: skipped },
        "Kanboard wrote something in front of its JSON answer, probably a PHP message: it was skipped. " +
          "Switch display_errors off in the PHP of Kanboard; its error log has the message",
      );
    }
    return value;
  }

  /**
   * Read the body of a successful answer within `limit` and parse it: as
   * without a limit, but chunk by chunk, so that an answer above the
   * limit, or one `limit.reserve` has no room for, is dropped as soon as that
   * is known instead of being read to its end.
   *
   * Every failure cancels what is left of the body and gives back the bytes
   * reserved so far. A body that stops arriving fails as the request would have
   * before its headers ({@link AnswerLimit}): `timeout` (the time limit of this
   * attempt) as a `TimeoutError`, anything else as a network error. One that
   * arrived whole and is not JSON fails as it does without a limit; every
   * answer of a client that was cancelled fails as cancelled.
   */
  async #readLimited(
    res: Response,
    methodCtx: string,
    isWrite: boolean,
    limit: AnswerLimit,
    timeout: AbortSignal,
  ): Promise<unknown> {
    // Kanboard answered with 2xx: it took the credentials, whatever becomes of the body.
    limit.accepted?.();

    // Refused unread when it says itself that it is too large. (`null`, no header, counts as 0.)
    const declared = Number(res.headers.get("Content-Length"));
    if (Number.isFinite(declared) && declared > limit.maxBytes) {
      void res.body?.cancel().catch(() => undefined);
      throw answerTooLarge(methodCtx, limit, isWrite);
    }

    const body = res.body as ReadableStream<Uint8Array> | null;
    const reader = body?.getReader();
    const answer = new AnswerBytes(limit.maxBytes);
    let reserved = 0;
    try {
      if (reader !== undefined) {
        for (;;) {
          const { done, value } = await this.#nextChunk(reader, methodCtx, timeout);
          if (done) break;
          if (reserved + value.byteLength > limit.maxBytes) throw answerTooLarge(methodCtx, limit, isWrite);
          if (!limit.reserve(value.byteLength)) throw noRoomForAnswer(methodCtx, isWrite);
          reserved += value.byteLength;
          answer.append(value);
        }
      }
      // As `Response.text()` decodes: UTF-8, a byte order mark dropped, invalid bytes replaced.
      const text = new TextDecoder().decode(answer.bytes());
      answer.clear();
      return this.#parse(text, methodCtx);
    } catch (err) {
      answer.clear();
      void reader?.cancel().catch(() => undefined);
      if (reserved > 0) limit.giveBack?.(reserved);
      // A caller that is gone was cancelled, whatever else was wrong with the answer: its limit
      // may refuse every byte from the moment it went.
      if (this.#isCancelled()) throw this.#cancelledError(methodCtx, err);
      // Dropped (too large, no room), timed out, broken off: each says so itself.
      if (err instanceof KanboardApiError) throw err;
      throw new KanboardApiError(
        methodCtx,
        unreadable("Server returned non-JSON response", isWrite),
        { code: -32700, cause: err },
      );
    }
  }

  /**
   * The next chunk of a body. A body that fails while it arrives fails the
   * call as the request would have before its headers (`#doFetch`): when the
   * time limit of the attempt has passed, as a `TimeoutError`; otherwise as a
   * network error, which the retry logic treats as one.
   */
  async #nextChunk(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    methodCtx: string,
    timeout: AbortSignal,
  ): Promise<Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>> {
    try {
      return await reader.read();
    } catch (err) {
      if (timeout.aborted) {
        throw new TimeoutError(methodCtx, `Request timed out after ${String(this.#defaultTimeoutMs)}ms`, { cause: err });
      }
      throw new KanboardApiError(methodCtx, `Network error: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }
  }

  /**
   * Align a batch response array to the input calls order by matching on `id`.
   * Kanboard does not guarantee response order — this method sorts and maps.
   */
  #alignBatchResponse(calls: BatchCall[], responses: unknown[]): BatchResult<unknown>[] {
    // Build a lookup map: response id → response object
    const byId = new Map<number, unknown>();
    for (const resp of responses) {
      if (isObject(resp) && typeof resp["id"] === "number") {
        byId.set(resp["id"], resp);
      }
    }

    return calls.map((call) => {
      const resp = byId.get(call.id);
      const isWrite = !isIdempotentMethod(call.method);
      if (resp === undefined) {
        // Missing response for this call id
        return {
          ok: false as const,
          index: call.id,
          error: { code: -32700, message: unreadable(`No response for call id ${String(call.id)}`, isWrite) },
        };
      }

      if (isJsonRpcError(resp)) {
        return {
          ok: false as const,
          index: call.id,
          error: { code: resp.error.code, message: resp.error.message },
        };
      }

      if (isJsonRpcSuccess(resp)) {
        return {
          ok: true as const,
          index: call.id,
          result: resp.result,
        };
      }

      // Malformed response item
      return {
        ok: false as const,
        index: call.id,
        error: { code: -32700, message: unreadable("Malformed batch response item", isWrite) },
      };
    });
  }

  /**
   * Determine if a KanboardApiError is a transport-level error (suitable for retry).
   * Application-level JSON-RPC errors (negative codes) are NOT transport errors.
   *
   * Transport errors: HTTP 429, 5xx, network errors.
   * NOT transport: JSON-RPC app errors (code < 0), 401, 403, 404, and an
   * answer that was dropped because of `answerLimit`.
   */
  #isTransportError(err: KanboardApiError): boolean {
    if (err instanceof AuthError) return false;
    if (err instanceof TimeoutError) return false;
    if (DROPPED_ANSWERS.has(err)) return false;
    const code = err.code;
    if (code === undefined) {
      // Network error (no code) — transient
      return true;
    }
    // HTTP status codes in retryable range
    if (isRetryableStatus(code)) return true;
    // Negative codes are JSON-RPC app errors — not transient
    if (code < 0) return false;
    return false;
  }
}
