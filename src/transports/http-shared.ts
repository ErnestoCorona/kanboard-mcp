/**
 * What the HTTP transport shares between its parts: limits, answers, clients
 * that ask before they send, refused bodies, and the checks every request to
 * `/mcp` passes before anything else (`admit`), delegated mode included.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { DEFAULT_HTTP_MAX_IN_FLIGHT, DEFAULT_HTTP_UPSTREAM_BUDGET_MB } from "../config/http-env.js";
import type { Logger } from "../shared/logger.js";
import { JSONRPC_USERNAME_APP_MODE } from "../shared/constants.js";
import type { KanboardAuthMode } from "../shared/types.js";
import { parseBasicAuthorization, type RequestCredentials } from "./http-auth.js";

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

/**
 * What a request may cost the server. All of it bounds what anyone can cause
 * who merely reaches the port: credentials are only parsed here, Kanboard
 * checks them on the first tool call. Tests pass smaller values; production
 * uses {@link DEFAULT_HTTP_LIMITS}.
 *
 * What the limits add up to, at any moment:
 * - requests that are still arriving: at most `maxConnections` bodies of at
 *   most `maxBodyBytes` each, as bytes (outside the JavaScript heap). A body
 *   stays bytes until its request has a slot among the requests in flight; a
 *   request that finds none is answered `503` and its bytes are dropped
 *   unread: not decoded, not measured, not parsed;
 * - requests in flight: at most `maxInFlightRequests`, and never more than
 *   one per connection (the next one is served when the answer is out, a
 *   pipelined one never: see `trackConnections` in `./http.ts`). A request is
 *   in flight from the moment its body is complete and a slot is free, BEFORE
 *   the body is turned into text, measured and parsed, until its response is
 *   closed. So there are never more parsed messages than slots. Each request
 *   in flight holds its handler, its MCP server, its answer and its parsed
 *   message, and may have Kanboard calls running. The message has at most
 *   `maxJsonValues` values, at most `maxJsonDepth` deep, an `id` of at most
 *   `maxIdLength` characters, and no more text than its body had. The message
 *   is emptied when the response closes;
 * - answers that are written but not taken: one per connection, for at most
 *   `responseFlushTimeoutMs`, plus one request that waits for it and the
 *   request and response objects of at most 16 pipelined requests that are
 *   never served (`MAX_PIPELINED_REQUESTS`). An answer that reports an error
 *   repeats at most `maxErrorTextLength` characters of its request;
 * - answers of Kanboard: at most `maxUpstreamBytesInFlight` bytes of them,
 *   held by all requests in flight together, and at most a quarter of that
 *   in one answer. This is the part a caller needs credentials for that
 *   Kanboard accepts: the answers are counted byte by byte as they arrive
 *   and stay counted until the response of their request is closed.
 *
 * What one request in flight holds on the heap, measured with the costliest
 * bodies found that the limits allow (1 MiB each; Node 24.12 on macOS arm64,
 * `--max-old-space-size=512`, heap in use after a full collection, the idle
 * server at 22 MiB):
 *
 * | Request in flight | Heap per request |
 * |---|---|
 * | 4,980 values as objects whose member names are array indices (V8 keeps a sparse backing store for each: 1.0 MiB from 41 KiB of text), the rest of the megabyte one string with a character outside Latin-1 (two bytes per character), held by a Kanboard that does not answer | 3.1 MiB |
 * | the same objects, and the megabyte as the text of `create_comment`, while Kanboard holds that call: the text is held a second time in the call to Kanboard | 5.0 MiB |
 *
 * What the Kanboard answers held by the requests in flight cost, measured the
 * same way with the budget full (answers of just under a quarter of the
 * budget each to `list_comments`, which returns them whole, held by clients
 * that do not read): up to 6.1 MiB of heap per MiB of answer, for comments
 * made of `"` or `\` with one character outside Latin-1 (two bytes per
 * character, and each quote escaped once in `structuredContent` and twice in
 * the text block of the result; 146 MiB for the default budget of 24 MiB).
 * Text with a character outside Latin-1 and nothing to escape took 4.1 MiB
 * per MiB; task rows with titles of it (`list_tasks`, which reads them a
 * second time for the names of its page) 2.1 MiB per MiB; a list of which only
 * a page is returned is held only while it is parsed.
 *
 * Heap in use is therefore at most about
 * `maxInFlightRequests × 5.0 MiB + maxUpstreamBytesInFlight × 6.1 + 22 MiB`:
 * 328 MiB with the defaults. That is what is held once the answers are
 * built; while one is parsed and written out it exists several times over,
 * so the sum has to stay well below the heap limit. Measured with both at
 * once (28 requests with the costliest bodies held by Kanboard, 4 unread
 * answers of quotes that fill the budget): 307 MiB of the 512 (60%) after
 * collection, up to 361 MiB before it, and up to 826 MiB of resident memory.
 * With a budget of 32 MiB the same case took 355 MiB (69%), which is why the
 * default is 24 MiB; with 64 MiB a milder case (text without quotes) ended
 * the server. Each part alone: 184 MiB for 32 requests with the costliest
 * bodies, 168 MiB for the full budget of quotes. The second row of the table
 * and the answers need a caller Kanboard accepts; a caller with made-up
 * credentials reaches the first row (99 MiB of the 121 MiB measured with 32
 * in flight). A burst of 250 connections with such bodies and made-up
 * credentials, read or not read, stayed at 36 MiB of heap in use after
 * collection, 152 MiB before it, whatever they
 * asked for (`tools/list`, `ping`, an unknown tool, an argument that is
 * refused). Resident memory is another matter: those bodies cost the process
 * 250-423 MiB in a Linux container and 600-790 MiB on macOS while they
 * arrive, whatever the limits (see the deploy how-to).
 *
 * Resident memory is more than the heap, and it is what a container limit
 * has to cover: the answers of Kanboard are bytes outside the heap while they
 * arrive and again on their way out, and the heap grows towards its limit
 * before it is collected. The most measured with the defaults was 1,039 MiB,
 * with 435 MiB of heap in use before collection (28 requests with the
 * costliest bodies held by Kanboard, and 32 clients that take answers of
 * quotes just under the cap as fast as they come).
 *
 * What the limits replaced, each measured the same way and each reachable
 * with made-up credentials: a megabyte of empty arrays took 13.4 MiB per
 * request (no limit on values); 20,000 values and a megabyte of `id` took
 * 5.9 MiB, and every one of 250 requests was parsed before 186 of them were
 * answered `503`; a megabyte of escaped quotes as the `status` of
 * `create_subtask` came back three times in the validation error, each quote
 * escaped twice, 13.7 MiB of heap and 6 MiB of bytes per request, held for
 * `responseFlushTimeoutMs` by a client that does not read: 64 of those ended
 * a server with a 512 MB heap.
 *
 * The number of connections alone bounds none of the work: it is the cap on
 * requests in flight that does, and the budget for what Kanboard answers to
 * them.
 */
export interface HttpLimits {
  /** Largest accepted request body in bytes. */
  maxBodyBytes: number;
  /**
   * Most JSON values a request body may hold. The size of a body does not
   * bound what it parses into: one megabyte of `[[],[],…]` is 350,000 arrays
   * and more than 13 MB of heap. The body is therefore measured as text and
   * refused with `400` before it is parsed (`checkJsonShape` in
   * `./json-shape.ts`, which also says how values are counted: an empty array
   * or object counts twice). What a value costs depends on what it is: an
   * object whose member names are array indices takes up to 216 bytes per
   * value (5,000 of them 1.0 MiB), which is why the limit is not higher than
   * the tools need.
   */
  maxJsonValues: number;
  /** Most arrays and objects inside each other in a request body; checked with `maxJsonValues`. */
  maxJsonDepth: number;
  /**
   * Longest JSON-RPC `id` that is a string, in characters (UTF-16 code units,
   * what `String.length` counts). The `id` is repeated in the answer whatever
   * the method is, so without a limit a megabyte of `id` is held twice per
   * request, and four times its size when one character is outside Latin-1.
   * A longer one answers `400`, and that answer does not repeat it. Numbers
   * are not limited: they cost the same however they are written.
   */
  maxIdLength: number;
  /**
   * Longest text of an error answer, in characters: the `message` (and a
   * `data` string) of a JSON-RPC error, and each text of a tool result with
   * `isError: true`. A longer one is cut to this length and marked
   * ({@link capErrorAnswer}). The MCP SDK writes the value it refuses into its
   * error text: the name of an unknown tool, an argument outside an enum (once
   * per alternative of a union), the name of an argument no tool knows. Without
   * a limit a megabyte of such a value came back three times over, and a
   * client that does not read held it for `responseFlushTimeoutMs`. A
   * successful result is never cut.
   */
  maxErrorTextLength: number;
  /** A client has this long to send the request head. */
  headersTimeoutMs: number;
  /** A client has this long to send the whole request, head and body. */
  requestTimeoutMs: number;
  /**
   * How often the two timeouts above are checked. Node enforces them only at
   * this interval (its own default is 30 s), so it bounds how late they bite.
   */
  timeoutCheckIntervalMs: number;
  /**
   * Connections open at the same time; Node drops further ones. It bounds the
   * memory that request bodies still arriving can hold (connections × body
   * limit), and the number of answers waiting to be taken. It does not bound
   * the requests being executed: `maxInFlightRequests` does. The price:
   * whoever reaches the port directly can occupy every slot with silent
   * connections for `headersTimeoutMs` at a time. Per-client limits belong to
   * the reverse proxy.
   */
  maxConnections: number;
  /**
   * Requests to `/mcp` in flight at the same time, on all connections
   * together: from the moment a body is complete, before it is measured and
   * parsed, until its response is closed (a body that is refused with `400`
   * gives its slot back at once). Each one holds its own handler, MCP server,
   * answer and parsed message, and may be calling Kanboard. One more is
   * answered with `503` and `Retry-After`: its body is not parsed, nothing is
   * built and Kanboard is not called for it. The health endpoint is not
   * counted and never refused. The operator sets it with
   * `KANBOARD_MCP_HTTP_MAX_IN_FLIGHT`; it is the number the memory of the
   * server scales with (see above).
   */
  maxInFlightRequests: number;
  /**
   * Bytes of Kanboard answers that all requests in flight may hold together
   * (`UpstreamBudget` in `./upstream-budget.ts`). The size of a request is
   * bounded by the limits above; the size of what Kanboard answers to it is
   * not: the tasks of a large project, or the comments of one task, can be
   * megabytes. Every byte of an answer is therefore counted for its request
   * as it arrives, and stays counted until the response of that request is
   * closed: what was parsed from it, and the answer built from that, live
   * until then. One answer may have a quarter of this (`answerCapOf`): a
   * larger one is not read to its end, and one that would take the total
   * above this is dropped where the budget ends. Both fail the tool call with
   * an `UPSTREAM_ERROR` that says which it was; neither is asked for again.
   * The lookup of delegated mode is counted like any other call. The
   * operator sets it with `KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB`.
   */
  maxUpstreamBytesInFlight: number;
  /**
   * A client has this long to take an answer once the server has written it;
   * after that its connection is closed. An answer nobody reads would
   * otherwise hold its memory, its connection and its slot of
   * `maxInFlightRequests` for as long as the client likes.
   */
  responseFlushTimeoutMs: number;
  /** The rest of a refused body is read and thrown away for at most this long ... */
  bodyDiscardMs: number;
  /** ... and only while the client keeps sending: a pause this long ends it. */
  bodyDiscardIdleMs: number;
}

/**
 * The limits of a production server. No registered tool takes more than a few
 * KiB of arguments (`attach_file_to_task`, the only one with file content, is
 * not offered over HTTP), so 1 MiB is ample. So are 5,000 JSON values: the
 * largest call a tool accepts, a `create_tasks_batch` of 100 tasks with 12
 * fields each, is 1,309; text does not count, however long. No client in use
 * sends an `id` longer than a UUID (36 characters). 32 requests in flight is
 * the default of `KANBOARD_MCP_HTTP_MAX_IN_FLIGHT`, 24 MiB of Kanboard answers
 * (6 MiB per answer) the default of `KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB`.
 */
export const DEFAULT_HTTP_LIMITS: Readonly<HttpLimits> = Object.freeze({
  maxBodyBytes: 1024 * 1024,
  maxJsonValues: 5_000,
  maxJsonDepth: 64,
  maxIdLength: 256,
  maxErrorTextLength: 4_096,
  headersTimeoutMs: 10_000,
  requestTimeoutMs: 30_000,
  timeoutCheckIntervalMs: 1_000,
  maxConnections: 256,
  maxInFlightRequests: DEFAULT_HTTP_MAX_IN_FLIGHT,
  maxUpstreamBytesInFlight: DEFAULT_HTTP_UPSTREAM_BUDGET_MB * 1024 * 1024,
  responseFlushTimeoutMs: 30_000,
  bodyDiscardMs: 5_000,
  bodyDiscardIdleMs: 250,
});

// ---------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------

/** Headers of every answer the server writes itself. */
export const BASE_HEADERS = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
} as const;

/** Answer with a JSON body. */
export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, { ...BASE_HEADERS, ...headers });
  res.end(JSON.stringify(body));
}

// ---------------------------------------------------------------------------
// Error answers
// ---------------------------------------------------------------------------

/** Ends a text that {@link capErrorAnswer} cut. */
export const TRUNCATED_MARK = "… (truncated)";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The first `maxLength` characters of `text` and {@link TRUNCATED_MARK}; `text`
 * itself when it is not longer. One character less is kept rather than half
 * of a character outside the BMP.
 *
 * What is kept is a copy of its own. A string cut with `slice` alone only
 * points into the string it was cut from, and keeps all of that alive: the
 * megabyte would stay for as long as the short text does.
 */
function cutText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  let end = Math.max(0, maxLength);
  const last = end > 0 ? text.charCodeAt(end - 1) : 0;
  if (last >= 0xd800 && last <= 0xdbff) end--;
  const kept = Buffer.from(text.slice(0, end), "utf16le").toString("utf16le");
  return `${kept}${TRUNCATED_MARK}`;
}

/** A text item of a tool result with its text cut; the same item when it is no text or not too long. */
function capTextItem(item: unknown, maxLength: number): unknown {
  if (!isRecord(item) || item["type"] !== "text") return item;
  const text = item["text"];
  if (typeof text !== "string" || text.length <= maxLength) return item;
  return { ...item, text: cutText(text, maxLength) };
}

/** The JSON-RPC error object with its texts cut; the same object when nothing is too long. */
function capError(error: Record<string, unknown>, maxLength: number): Record<string, unknown> {
  let capped = error;
  const message = error["message"];
  if (typeof message === "string" && message.length > maxLength) {
    capped = { ...capped, message: cutText(message, maxLength) };
  }
  const data = error["data"];
  if (typeof data === "string") {
    if (data.length > maxLength) capped = { ...capped, data: cutText(data, maxLength) };
  } else if (typeof data === "object" && data !== null) {
    // Structured data cannot be cut and stay what it was: above the limit it is left out.
    let length: number;
    try {
      length = JSON.stringify(data).length;
    } catch {
      length = Number.POSITIVE_INFINITY;
    }
    if (length > maxLength) {
      const { data: _dropped, ...rest } = capped;
      capped = rest;
    }
  }
  return capped;
}

/**
 * Cut what an error answer repeats of its request: the `message` of a
 * JSON-RPC error and each text item of a tool result with `isError: true` are
 * at most `maxLength` characters, followed by {@link TRUNCATED_MARK} when
 * something was cut. The `data` of a JSON-RPC error is cut the same way when
 * it is a string, and left out when it is an object or array whose JSON is
 * longer than `maxLength` (the MCP SDK puts nothing of a request there today).
 *
 * Why: the MCP SDK writes the value it refuses into the error text, and an
 * answer is held, as text and as bytes, until its client has taken it. See
 * `maxErrorTextLength` in {@link HttpLimits}.
 *
 * Everything else is returned as it is, the very same value: a successful
 * result however long, an error within the limit, a request, a notification.
 * The message given is never changed; a message that is cut is a copy, and
 * holds no part of the texts it replaced.
 *
 * @param message - A JSON-RPC message on its way to the client.
 * @param maxLength - Longest text of an error, in characters (UTF-16 code units).
 * @returns `message` itself, or a copy with its error texts cut.
 *
 * @example
 * ```ts
 * capErrorAnswer({ jsonrpc: "2.0", id: 1, error: { code: -32603, message: "abcdef" } }, 3);
 * // { jsonrpc: "2.0", id: 1, error: { code: -32603, message: "abc… (truncated)" } }
 * ```
 */
export function capErrorAnswer<T>(message: T, maxLength: number): T {
  if (!isRecord(message)) return message;

  const error = message["error"];
  if (isRecord(error)) {
    const capped = capError(error, maxLength);
    return capped === error ? message : { ...message, error: capped };
  }

  const result = message["result"];
  if (!isRecord(result) || result["isError"] !== true || !Array.isArray(result["content"])) return message;
  const content: unknown[] = result["content"];
  const capped = content.map((item) => capTextItem(item, maxLength));
  if (capped.every((item, i) => item === content[i])) return message;
  return { ...message, result: { ...result, content: capped } };
}

// ---------------------------------------------------------------------------
// Clients that ask before they send (Expect: 100-continue)
// ---------------------------------------------------------------------------

/** Requests whose client waits to be told to send the body. */
const AWAITING_CONTINUE = new WeakSet<IncomingMessage>();

/**
 * Note that the client of `req` waits for `100 Continue` before it sends its
 * body (curl does for a large body). Nothing is asked for here: every check
 * a route makes before it reads a body then happens before the body is sent.
 *
 * An answer given before the body was asked for closes the connection, which
 * Node does by itself: a client that is refused may or may not send the body
 * after all, so nothing that follows on this connection could be told apart
 * from it.
 */
export function expectContinue(req: IncomingMessage): void {
  AWAITING_CONTINUE.add(req);
}

/** Whether the client of `req` still waits to be told to send its body. */
export function awaitsContinue(req: IncomingMessage): boolean {
  return AWAITING_CONTINUE.has(req);
}

/**
 * Tell a client that waits for it to send its body now. To be called where a
 * route starts to read a body it wants; does nothing for any other request.
 */
export function continueIfAwaited(req: IncomingMessage, res: ServerResponse): void {
  if (AWAITING_CONTINUE.delete(req)) res.writeContinue();
}

// ---------------------------------------------------------------------------
// Refused bodies
// ---------------------------------------------------------------------------

/** A refused body is drained for as many bytes as the body limit, but at least this many. */
const BODY_DISCARD_MIN_BYTES = 1024 * 1024;

/**
 * Read and throw away what is left of a refused body, within limits.
 *
 * Answering while the body is still arriving does not work for every client:
 * the connection is closed once the answer is out (always for a client that
 * asked for `Connection: close`), a socket closed with unread data is reset,
 * and a reset can destroy the answer before the client has read it. So the
 * body is drained first and answered afterwards.
 *
 * A client that sends nothing (it never started, or it waits for the answer
 * first) is not waited for longer than `idleMs`.
 *
 * @returns `true` when the body ended within `maxBytes` and `maxMs`; `false`
 *   when a limit was hit, the client paused for `idleMs`, or the client went away.
 */
export function drainBody(
  req: IncomingMessage,
  maxBytes: number,
  maxMs: number,
  idleMs: number,
): Promise<boolean> {
  if (req.readableEnded) return Promise.resolve(true);

  return new Promise((resolve) => {
    let discarded = 0;
    let settled = false;
    const done = (ended: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(idle);
      req.off("data", onData);
      resolve(ended);
    };
    const giveUp = (): void => {
      done(false);
    };
    const onData = (chunk: Buffer): void => {
      discarded += chunk.length;
      if (discarded > maxBytes) {
        done(false);
        return;
      }
      idle.refresh();
    };
    const timer = setTimeout(giveUp, maxMs);
    const idle = setTimeout(giveUp, idleMs);
    req.on("data", onData);
    req.once("end", () => {
      done(true);
    });
    req.once("close", () => {
      done(false);
    });
    req.resume();
  });
}

/**
 * Drain what is left of a request body within the limits, then answer.
 *
 * When the body did not end within the limits the answer says
 * `Connection: close` and the connection is cut once the answer is out. A
 * client that waits to be told to send its body (see {@link expectContinue})
 * is answered at once: that is what it asked for. (One that announces the
 * wait and sends all the same is cut off like any client that is refused
 * while it sends, and may then miss the answer.)
 *
 * @param answer - Writes the answer; it is given the headers to add.
 */
export async function answerAfterDrain(
  req: IncomingMessage,
  res: ServerResponse,
  limits: HttpLimits,
  answer: (headers: Record<string, string>) => void,
): Promise<void> {
  if (awaitsContinue(req)) {
    answer({});
    return;
  }
  const drained = await drainBody(
    req,
    Math.max(limits.maxBodyBytes, BODY_DISCARD_MIN_BYTES),
    limits.bodyDiscardMs,
    limits.bodyDiscardIdleMs,
  );
  if (req.socket.destroyed) return;
  if (drained) {
    answer({});
    return;
  }
  // The client keeps sending: answer and cut it off.
  res.once("finish", () => req.destroy());
  answer({ Connection: "close" });
}

// ---------------------------------------------------------------------------
// Requests that end early
// ---------------------------------------------------------------------------

/**
 * Call `abandoned` when a request will never be read to its end: its
 * connection is gone, or it has been answered already.
 *
 * Both events are needed. Once a response is out (the 408 of the time limit),
 * Node no longer tells the request that its connection ended; the response
 * still learns it. `abandoned` may be called more than once.
 */
export function whenAbandoned(
  req: IncomingMessage,
  res: ServerResponse,
  abandoned: () => void,
): void {
  req.once("error", abandoned);
  req.once("close", abandoned);
  res.once("close", abandoned);
}

/**
 * Whether a request whose body has just ended was answered behind the reader's
 * back. A route never answers before it has read its body, so headers that
 * are already sent come from the time limit: the request is over, and its
 * body, complete as it may be, must not be acted on.
 */
export function answeredMeanwhile(res: ServerResponse): boolean {
  return res.headersSent || res.writableEnded;
}

// ---------------------------------------------------------------------------
// Who is calling
// ---------------------------------------------------------------------------

/**
 * Header of delegated mode ("on behalf of", spec S42): the numeric Kanboard
 * user id of the person a listed service account asks for. In lower case, as
 * Node reports header names.
 */
export const ON_BEHALF_OF_HEADER = "x-kanboard-on-behalf-of-user-id";

/**
 * The header name of an earlier draft, which carried a username. It is refused,
 * never ignored: a client that still sends it believes its result is filtered.
 */
export const LEGACY_ON_BEHALF_OF_HEADER = "x-kanboard-on-behalf-of";

/** A positive integer without sign, leading zero or anything around it. */
const USER_ID = /^[1-9][0-9]{0,9}$/;

/** Largest Kanboard user id: the column is a signed 32-bit integer. */
const MAX_USER_ID = 2_147_483_647;

/**
 * Read the value of {@link ON_BEHALF_OF_HEADER}.
 *
 * Strict on purpose: only ASCII digits, no sign, no leading zero, no blank, at
 * most {@link MAX_USER_ID}. A header that was sent twice arrives as
 * `"<a>, <b>"` (Node joins repeated headers) and is refused like anything else
 * that is not one id; so is a username, also one made of digits and letters.
 *
 * @returns The user id, or `null` when the value is not one positive integer.
 */
export function parseOnBehalfOfUserId(value: unknown): number | null {
  if (typeof value !== "string" || !USER_ID.test(value)) return null;
  const id = Number(value);
  return id <= MAX_USER_ID ? id : null;
}

/**
 * A username as a MySQL-backed Kanboard may compare it: compatibility
 * decomposition (NFKD), combining marks removed, invisible format characters
 * removed (`\p{Cf}`: soft hyphen, zero width space, joiner and non-joiner, word
 * joiner, zero width no-break space, the bidi marks, embeddings and isolates),
 * lower case, trailing whitespace removed. MySQL's default collations ignore
 * case, accents and trailing spaces, and give many format characters no weight
 * at all, so Kanboard can authenticate `Lotse-Svc`, `lötse-svc`, `lotse-svc `
 * and `lotse-<U+200B>svc` as the user `lotse-svc`.
 *
 * Two names with the same fold MAY be one Kanboard account; two names with
 * different folds are treated as different accounts. It is used only to
 * refuse: a name is never accepted because of its fold.
 *
 * @example
 * ```ts
 * foldUsername("Lötse-Svc "); // "lotse-svc"
 * ```
 */
export function foldUsername(username: string): string {
  return username
    .normalize("NFKD")
    .replace(/[\p{M}\p{Cf}]/gu, "")
    .toLowerCase()
    .replace(/\s+$/u, "");
}

/** Why a request was refused by the rules of delegated mode; logged with the access line. */
export type DelegationRefusal =
  | "delegation_disabled"
  | "delegate_spelling"
  | "not_a_delegate"
  | "on_behalf_of_legacy_header"
  | "on_behalf_of_invalid"
  | "on_behalf_of_missing";

/** What the access line reports about the caller; filled in once it is known. */
export interface RequestIdentity {
  /**
   * The Kanboard username of the `Authorization` header, as the request CLAIMS
   * it: nothing has checked it at admission. Never the token.
   */
  user?: string;
  /**
   * Set once Kanboard answered a call made with the credentials of the
   * request with a 2xx status (it answers 401 for wrong ones): the access line
   * then says `user_verified: true`. In delegated mode the first such call is
   * the lookup of the service account (`getMe`), unless its projects came from
   * the cache.
   */
  verified?: boolean;
  /** Delegated mode: the Kanboard user id of the person the request is made for. */
  onBehalfOf?: number;
  /** Set when the request was refused by the rules of delegated mode. */
  refused?: DelegationRefusal;
}

/** What a route needs of the request it serves, besides the request itself. */
export interface RequestContext {
  /** Logger of the request. */
  log: Logger;
  /** Filled in for the access line. */
  identity: RequestIdentity;
}

/** Who may call `/mcp`, as configured by the operator. */
export interface AdmissionPolicy {
  /** `Origin` values that are not refused; empty refuses every `Origin`. */
  allowedOrigins: readonly string[];
  /** Whether the application API user (`jsonrpc`) is accepted. */
  allowAppMode: boolean;
  /**
   * Delegated mode: set when it is on, with the usernames of the service
   * accounts that may delegate. Only the exact spelling is a delegate; any
   * other spelling with the same {@link foldUsername} is refused. Unset: off.
   */
  delegation?: { users: readonly string[] };
}

/** Why a request is not admitted. */
export type Refusal =
  | { status: 403; message: string; reason?: DelegationRefusal }
  | { status: 401; message: string; headers: Record<string, string> }
  | { status: 400; message: string; reason: DelegationRefusal };

/** A request that passed {@link admit}: whose credentials, and in which Kanboard auth mode. */
export interface Admission {
  credentials: RequestCredentials;
  /** `app` for the `jsonrpc` user (only when allowed), `personal` otherwise. */
  mode: KanboardAuthMode;
  /**
   * Delegated mode only: the Kanboard user id of the person the request is
   * made for. Such a request must be served through the delegated handler,
   * with the read tools only.
   */
  onBehalfOf?: number;
}

/**
 * The checks before anything else on `/mcp`, in this order: the `Origin`
 * header, the Kanboard credentials, the application API user, then delegation.
 *
 * Browsers send `Origin`; server-to-server clients do not. Refusing unknown
 * origins keeps a web page from driving this server through a user's browser.
 *
 * The application API user (`jsonrpc` with the application token) acts with
 * administrator rights on every project, so it is refused unless the operator
 * allowed it: one leaked token would otherwise open the whole Kanboard.
 *
 * Delegation ("on behalf of", spec S27, S42). A service account listed by the
 * operator sends {@link ON_BEHALF_OF_HEADER} with the Kanboard user id of the
 * person it asks for. The header can only narrow what the account's own token
 * reads, and it is never silently ignored:
 *
 * | Case | Answer |
 * |---|---|
 * | delegation on, and a username that is another spelling of a listed account (case, accents, trailing blanks), with or without a header | 403 |
 * | a delegation header (new or old name) while delegation is off | 403 |
 * | a delegation header from an account that is not listed (also `jsonrpc`) | 403 |
 * | the old header name {@link LEGACY_ON_BEHALF_OF_HEADER} | 400 |
 * | a value that is not one positive integer, or the header sent twice | 400 |
 * | a listed account WITHOUT the header | 403 |
 *
 * A listed account therefore never gets its own, unfiltered view through this
 * server: a client that loses the header gets an error, not more data. That
 * must hold for every name Kanboard would authenticate as that account, and a
 * Kanboard on MySQL compares usernames without case, accents and trailing
 * spaces. So a username that only folds to a listed one ({@link foldUsername})
 * is refused before any other rule of delegation: it is neither served as an
 * ordinary account nor as a delegate. What a collation equates beyond that
 * fold is not covered here.
 *
 * Nothing but headers is read here, so every refusal comes before the body is
 * read and whatever the JSON-RPC method is (`initialize` and `tools/list` too).
 * Kanboard is not called: that the credentials are valid, and that they belong
 * to the listed account, is checked on the first tool call.
 *
 * @param realm - Named in the `WWW-Authenticate` header.
 * @returns The caller's credentials and auth mode (and the person, in
 *   delegated mode), or the refusal to answer with. Once the credentials are
 *   parsed, the username is noted in `identity` for the access line (also when
 *   a later check refuses the request), and so are the person of an admitted
 *   delegated request and the reason of a refusal by the delegation rules.
 */
export function admit(
  req: IncomingMessage,
  policy: AdmissionPolicy,
  identity: RequestIdentity,
  realm: string,
): ({ ok: true } & Admission) | { ok: false; refusal: Refusal } {
  const origin = req.headers.origin;
  if (origin !== undefined && !policy.allowedOrigins.includes(origin)) {
    return {
      ok: false,
      refusal: { status: 403, message: "Forbidden: this Origin is not allowed." },
    };
  }

  const credentials = parseBasicAuthorization(req.headers.authorization);
  if (credentials === null) {
    return {
      ok: false,
      refusal: {
        status: 401,
        message:
          "Unauthorized. Send your Kanboard username and API token as " +
          "Authorization: Basic base64(<username>:<api_token>).",
        headers: { "WWW-Authenticate": `Basic realm="${realm}", charset="UTF-8"` },
      },
    };
  }
  identity.user = credentials.username;

  const appUser = credentials.username === JSONRPC_USERNAME_APP_MODE;
  if (appUser && !policy.allowAppMode) {
    return {
      ok: false,
      refusal: {
        status: 403,
        message:
          `Forbidden: the application API user "${JSONRPC_USERNAME_APP_MODE}" is not accepted ` +
          "by this server. Use the personal API token of a Kanboard user.",
      },
    };
  }
  const mode: KanboardAuthMode = appUser ? "app" : "personal";

  const refuse = (
    status: 400 | 403,
    reason: DelegationRefusal,
    message: string,
  ): { ok: false; refusal: Refusal } => {
    identity.refused = reason;
    return { ok: false, refusal: { status, message, reason } };
  };

  const onBehalfOf: unknown = req.headers[ON_BEHALF_OF_HEADER];
  const legacy: unknown = req.headers[LEGACY_ON_BEHALF_OF_HEADER];
  const delegates = policy.delegation?.users;

  // Another spelling of a listed account: Kanboard may authenticate it as that account, so it is
  // neither an ordinary account (it would get the full view) nor a delegate. With or without a header.
  if (delegates !== undefined && !delegates.includes(credentials.username)) {
    const folded = foldUsername(credentials.username);
    if (delegates.some((delegate) => foldUsername(delegate) === folded)) {
      return refuse(
        403,
        "delegate_spelling",
        "Forbidden: this username is another spelling of an account that may only send requests on behalf of a " +
          "Kanboard user. Write the username of the account exactly as it is configured on this server.",
      );
    }
  }

  // The application API user is an administrator: never a delegate, whatever a list says.
  const isDelegate = delegates !== undefined && !appUser && delegates.includes(credentials.username);

  if (onBehalfOf === undefined && legacy === undefined) {
    if (isDelegate) {
      return refuse(
        403,
        "on_behalf_of_missing",
        "Forbidden: this account may only send requests on behalf of a Kanboard user. " +
          "Send X-Kanboard-On-Behalf-Of-User-Id with that user's numeric id.",
      );
    }
    return { ok: true, credentials, mode };
  }

  if (delegates === undefined) {
    return refuse(
      403,
      "delegation_disabled",
      "Forbidden: requests on behalf of another user are not enabled on this server.",
    );
  }
  if (!isDelegate) {
    return refuse(
      403,
      "not_a_delegate",
      "Forbidden: this account may not send requests on behalf of another user.",
    );
  }
  if (legacy !== undefined) {
    return refuse(
      400,
      "on_behalf_of_legacy_header",
      "VALIDATION_ERROR: the header X-Kanboard-On-Behalf-Of is not supported. " +
        "Send X-Kanboard-On-Behalf-Of-User-Id with the numeric Kanboard user id, and nothing else.",
    );
  }
  const personId = parseOnBehalfOfUserId(onBehalfOf);
  if (personId === null) {
    return refuse(
      400,
      "on_behalf_of_invalid",
      "VALIDATION_ERROR: X-Kanboard-On-Behalf-Of-User-Id must be one positive integer, " +
        "the numeric Kanboard user id, sent once.",
    );
  }

  identity.onBehalfOf = personId;
  return { ok: true, credentials, mode, onBehalfOf: personId };
}
