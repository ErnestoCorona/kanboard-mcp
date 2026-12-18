/**
 * HTTP transport: MCP over Streamable HTTP for a shared, multi-user server.
 *
 * Endpoints:
 * - `POST /mcp`: one MCP JSON-RPC message per HTTP request, answered as plain
 *   JSON. Stateless: no session, no SSE stream, nothing kept between requests.
 *   A JSON-RPC batch is refused: it would let one request, with credentials
 *   nobody has checked yet, start as many Kanboard calls as fit into the body
 *   limit.
 * - `GET /healthz`: liveness; no credentials, no call to Kanboard.
 *
 * A request is routed by its request target exactly as it was sent (up to the
 * first `?`): nothing is decoded or normalised, so only the literal `/mcp`
 * and `/healthz` are served.
 *
 * Security model:
 * - The server holds no Kanboard credentials. Every request to `/mcp` must
 *   carry `Authorization: Basic base64(<username>:<api_token>)`; the handler,
 *   the MCP server and the transport are built for that request and discarded
 *   with it, so nothing of one caller can reach another (no `getMe()` result,
 *   no project context, no resolver cache is shared).
 * - The application API user (`jsonrpc`) acts as an administrator; it is
 *   refused unless the operator allows it (`allowAppMode`).
 * - Delegated mode ("on behalf of", `delegation`): a service account the
 *   operator listed sends `X-Kanboard-On-Behalf-Of-User-Id` with the Kanboard
 *   user id of the person it asks for. Such a request gets the read tools only
 *   and the delegated handler (`../delegation/`), which releases nothing
 *   outside the projects that person shares with the service account. The
 *   header is never silently ignored: it is refused while delegation is off
 *   and from any other account, and a listed account is refused WITHOUT it
 *   (`admit`). Off by default.
 * - The Kanboard URL is fixed by the server's configuration. A caller cannot
 *   choose where its credentials (or anyone's request) are sent. Neither can
 *   the answer of that URL: a redirect of the Kanboard endpoint is not
 *   followed (`followRedirects: false`).
 * - A request with an `Origin` header (a browser) is refused unless the origin
 *   is explicitly allowed. Allowing an origin only lifts that refusal: the
 *   server sends no CORS headers and answers no preflight, so by itself it
 *   cannot be called from a page of another origin.
 * - What a caller without valid credentials can make the server do is bounded:
 *   body size, what a body may parse into (JSON values and nesting, checked
 *   before it is parsed), the length of a message `id`, time to send a
 *   request, number of open connections, one request in flight per connection
 *   (the next one is served when the answer is out; a pipelined one is never
 *   executed), number of requests in flight (a request takes its slot before
 *   its body is measured and parsed; one more is answered `503` unparsed),
 *   time to take an answer.
 *   There is no rate limiting; that belongs to the reverse proxy.
 * - What a caller WITH valid credentials can make the server hold is bounded
 *   as well: the answers of Kanboard are counted byte by byte for the request
 *   they belong to, against a cap per answer and against one budget for all
 *   requests in flight (`maxUpstreamBytesInFlight`), until the response of
 *   the request is closed.
 * - The Kanboard calls of a request end with it: they are cancelled when its
 *   client goes away and when the shutdown grace period ends.
 * - The tools are registered without local file access (`localFiles: false`:
 *   no `attach_file_to_task`) and without local config (`localConfig: false`:
 *   no `.kanboard.yaml`, no process-wide project cache): both would be the
 *   server's, not the caller's. With `readOnly` only the read tools exist.
 * - Every list tool pages by default (`pageByDefault: true`): a call without
 *   `limit` returns 25 tasks / comments or 100 of anything else (spec S19).
 * - A search over all of a caller's projects (`search_tasks` with
 *   `all_projects`, `list_my_tasks` without a project) covers at most
 *   `allProjectsMax` projects (`KANBOARD_MCP_ALL_PROJECTS_MAX`, default 50).
 * - No request header, no query string and no body is ever passed to the
 *   logger; the access line names the caller by username only, as claimed,
 *   and says whether Kanboard accepted the credentials (`user_verified`).
 *
 * TLS is not terminated here: expose the server through a reverse proxy, or
 * only on a trusted network.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIPv4, type Socket } from "node:net";
import { randomUUID } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  DEFAULT_ALL_PROJECTS_MAX,
  loadHttpEnv,
  MAX_ALL_PROJECTS_MAX,
  MAX_DELEGATION_CACHE_SECONDS,
  type HttpEnvConfig,
} from "../config/http-env.js";
import { delegatedAccess, type DelegationOptions } from "../delegation/index.js";
import { createHandler, type AnswerLimit, type HandlerBundle } from "../handler/index.js";
import { JSONRPC_USERNAME_APP_MODE, KANBOARD_MCP_VERSION } from "../shared/constants.js";
import { ConfigError } from "../shared/errors.js";
import { createLogger, type Logger } from "../shared/logger.js";
import type { KanboardAuthMode } from "../shared/types.js";
import type { ToolDeps } from "../tools/index.js";
import { buildMcpServer, SERVER_NAME } from "./bootstrap.js";
import type { RequestCredentials } from "./http-auth.js";
import {
  admit,
  foldUsername,
  answerAfterDrain,
  capErrorAnswer,
  answeredMeanwhile,
  BASE_HEADERS,
  continueIfAwaited,
  DEFAULT_HTTP_LIMITS,
  expectContinue,
  sendJson,
  whenAbandoned,
  type HttpLimits,
  type RequestContext,
  type RequestIdentity,
} from "./http-shared.js";
import { checkJsonShape } from "./json-shape.js";
import { answerCapOf, UpstreamBudget } from "./upstream-budget.js";

export { DEFAULT_HTTP_LIMITS, type HttpLimits } from "./http-shared.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Path of the MCP endpoint. */
export const MCP_PATH = "/mcp";

/** Path of the liveness endpoint. */
export const HEALTH_PATH = "/healthz";

/**
 * After a shutdown signal, open requests get this long before their sockets are
 * closed. Below the 10 s most process managers (Docker, systemd units with a
 * short stop timeout) wait before they kill the process.
 */
export const SHUTDOWN_GRACE_MS = 5_000;

/**
 * Node's own request timeout is set this much above `requestTimeoutMs`, so
 * that the per-request limit, with its own answer, always comes first. Node
 * only checks its limit at intervals (`timeoutCheckIntervalMs`); the margin is
 * well above that.
 */
const REQUEST_TIMEOUT_BACKSTOP_MARGIN_MS = 5_000;

/** Answer to a request above `maxInFlightRequests`, and when to come back (seconds). */
const BUSY_MESSAGE = "Server busy: too many requests are being served. Retry in a moment.";
const BUSY_RETRY_AFTER_SECONDS = "1";

/**
 * A connection may send this many requests that are not executed (pipelined
 * behind a request in flight) and is still closed in order, after the answer
 * in flight. One more that arrives while that answer is still not out cuts
 * the connection at once.
 *
 * No listener can stop Node from reading such requests: it parses what a
 * chunk holds, and it resumes the connection after every complete message,
 * whatever a listener paused. It builds a request and a response object for
 * each, and those live as long as the connection: without this limit one
 * connection could hold thousands of them (about 2400 per 64 KiB chunk, some
 * 3 MB) for as long as its first request stays in flight.
 */
export const MAX_PIPELINED_REQUESTS = 16;

/** JSON-RPC error codes used for transport-level refusals. */
const RPC_PARSE_ERROR = -32700;
const RPC_INVALID_REQUEST = -32600;
const RPC_INTERNAL_ERROR = -32603;
const RPC_SERVER_ERROR = -32000;

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

/** Options of {@link createHttpServer}. */
export interface HttpServerOptions {
  /** Version reported by `initialize` and by the health endpoint. */
  version: string;
  /** Kanboard base URL every request is sent to (never taken from a request). */
  kanboardUrl: string;
  /** Timeout of each Kanboard call in milliseconds. */
  timeoutMs: number;
  /** Logger; each request logs through a child carrying its `req_id`. */
  logger: Logger;
  /** Origins allowed to call `/mcp` from a browser. Default: none. */
  allowedOrigins?: readonly string[];
  /** Accept the application API user (`jsonrpc`). Default: `false` (403). */
  allowAppMode?: boolean;
  /** Register only the tools annotated `readOnlyHint: true`. Default: `false`. */
  readOnly?: boolean;
  /**
   * Delegated mode ("on behalf of"): the service accounts that may ask on
   * behalf of a Kanboard user, and how long that user's projects are
   * remembered. Default: unset, delegation is off and its header is refused.
   */
  delegation?: DelegationOptions;
  /**
   * The most projects one search over all of a caller's projects covers
   * (`search_tasks` with `all_projects`, `list_my_tasks` without a project):
   * an integer from 1 to 200. Default: {@link DEFAULT_ALL_PROJECTS_MAX} (50).
   */
  allProjectsMax?: number;
  /** Overrides of {@link DEFAULT_HTTP_LIMITS}. */
  limits?: Partial<HttpLimits>;
}

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

function sendRpcError(
  res: ServerResponse,
  status: number,
  code: number,
  message: string,
  headers: Record<string, string> = {},
): void {
  sendJson(res, status, { jsonrpc: "2.0", error: { code, message }, id: null }, headers);
}

// ---------------------------------------------------------------------------
// Request body
// ---------------------------------------------------------------------------

type BodyResult =
  | { kind: "complete"; chunks: Buffer[] }
  | { kind: "too_large" }
  | { kind: "aborted" };

/**
 * Read a request body of at most `limits.maxBodyBytes`, as the bytes that
 * arrived. Nothing is decoded, measured or parsed here: that is only done for
 * a request that has a slot among the requests in flight ({@link takeSlot},
 * {@link messageOf}), so a request that is answered `503` costs its bytes and
 * no more.
 *
 * A declared `Content-Length` above the limit is refused without reading. A
 * body without declared length is kept until it passes the limit; from then on
 * its chunks are dropped. In both cases the caller drains the rest of the
 * body and answers 413 (`answerAfterDrain`).
 *
 * `aborted` means the body will never be complete, or does not matter any
 * more: the connection ended, or the request was answered meanwhile by the
 * time limit (which is why the response is needed here).
 */
function readBody(
  req: IncomingMessage,
  res: ServerResponse,
  limits: HttpLimits,
): Promise<BodyResult> {
  const maxBytes = limits.maxBodyBytes;
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > maxBytes) {
    return Promise.resolve({ kind: "too_large" });
  }

  continueIfAwaited(req, res);
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const settle = (result: BodyResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        chunks.length = 0;
        settle({ kind: "too_large" });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (answeredMeanwhile(res)) {
        chunks.length = 0;
        settle({ kind: "aborted" });
        return;
      }
      settle({ kind: "complete", chunks });
    });
    whenAbandoned(req, res, () => {
      settle({ kind: "aborted" });
    });
  });
}

/** The one JSON-RPC message of a body, or the `400` to answer the body with. */
type MessageResult =
  | { kind: "message"; message: Record<string, unknown> }
  | { kind: "refused"; code: number; text: string };

/**
 * Turn a complete body into its one JSON-RPC message, or say why not.
 *
 * The text is measured before it is parsed (`checkJsonShape`): one megabyte
 * of JSON can hold hundreds of thousands of values, and `JSON.parse` builds
 * every one of them. A text with more than `limits.maxJsonValues` values, or
 * nested deeper than `limits.maxJsonDepth`, is never given to `JSON.parse`.
 *
 * A message whose `id` is a string longer than `limits.maxIdLength` is
 * refused as soon as it is known to be an object, before anything is built
 * for it: the `id` is the one part of a message that every answer repeats,
 * whatever the method, so a long one is held a second time for as long as the
 * answer is. The refusal does not repeat it either. An `id` that is a number
 * costs nothing however it is written, and anything else is not an `id`: the
 * MCP SDK refuses such a message without repeating it.
 *
 * Not `async`, and it empties `chunks`: neither the bytes of the body nor its
 * text outlive this call, so nothing of them is kept by the request that
 * awaits its answer.
 *
 * @param chunks - The bytes of the body; emptied here.
 */
function messageOf(chunks: Buffer[], limits: HttpLimits): MessageResult {
  const text = Buffer.concat(chunks).toString("utf8");
  chunks.length = 0;

  const shape = checkJsonShape(text, limits.maxJsonValues, limits.maxJsonDepth);
  if (shape === "too_many_values") {
    return {
      kind: "refused",
      code: RPC_INVALID_REQUEST,
      text: `Invalid request: the message has too many JSON values (limit: ${String(limits.maxJsonValues)}).`,
    };
  }
  if (shape === "too_deep") {
    return {
      kind: "refused",
      code: RPC_INVALID_REQUEST,
      text: `Invalid request: the message is nested too deeply (limit: ${String(limits.maxJsonDepth)} levels).`,
    };
  }

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { kind: "refused", code: RPC_PARSE_ERROR, text: "Parse error: the body is not valid JSON." };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {
      kind: "refused",
      code: RPC_INVALID_REQUEST,
      text:
        "Invalid request: send exactly one JSON-RPC message object per HTTP request. " +
        "Batches are not accepted.",
    };
  }

  const message = value as Record<string, unknown>;
  const id = message["id"];
  if (typeof id === "string" && id.length > limits.maxIdLength) {
    return {
      kind: "refused",
      code: RPC_INVALID_REQUEST,
      text: `Invalid request: the id of the message is too long (limit: ${String(limits.maxIdLength)} characters).`,
    };
  }
  return { kind: "message", message };
}

// ---------------------------------------------------------------------------
// Request handling
// ---------------------------------------------------------------------------

/**
 * The route of a request: its request target exactly as the client sent it, up
 * to the first `?`. Nothing is decoded, resolved or normalised: `/healthz/../mcp`,
 * `/./mcp`, `/%6dcp`, `//host/mcp` and `http://host/mcp` are not `/mcp`,
 * whatever a proxy in front of this server (or a URL parser) makes of them.
 */
function routeOf(req: IncomingMessage): string {
  const target = req.url ?? "";
  const query = target.indexOf("?");
  return query === -1 ? target : target.slice(0, query);
}

/**
 * The path as the access line shows it: parsed and normalised, without host
 * and without query string; `""` when the request target cannot be parsed.
 *
 * For the log only; requests are routed by {@link routeOf}. A `404` line may
 * therefore show `/mcp`: the request target was then not literally `/mcp`,
 * it only normalises to it.
 */
function loggedPath(req: IncomingMessage): string {
  try {
    return new URL(req.url ?? "", "http://localhost").pathname;
  } catch {
    return "";
  }
}

/**
 * The handler bundle of one caller: credentials from the request, everything
 * else (URL, timeout) from the server's configuration. `getMe()` is not fired
 * until a tool needs it, so `initialize` and `tools/list` make no Kanboard call.
 * A redirect of the Kanboard endpoint is never followed.
 *
 * @param signal - Ends the Kanboard calls of the bundle when it is aborted.
 * @param answerLimit - Bounds the answers of Kanboard to the bundle.
 */
function bundleFor(
  opts: HttpServerOptions,
  credentials: RequestCredentials,
  mode: KanboardAuthMode,
  logger: Logger,
  signal?: AbortSignal,
  answerLimit?: AnswerLimit,
): HandlerBundle {
  return createHandler(
    {
      url: opts.kanboardUrl,
      apiToken: credentials.apiToken,
      mode,
      username: credentials.username,
      timeoutMs: opts.timeoutMs,
    },
    {
      logger,
      eagerGetMe: false,
      followRedirects: false,
      ...(signal === undefined ? {} : { signal }),
      ...(answerLimit === undefined ? {} : { answerLimit }),
    },
  );
}

/**
 * Empty a parsed message in place: delete every key of its own.
 *
 * For the moment a response has closed. The MCP SDK was given the message
 * itself, and what it leaves behind (timers that run after the response) keeps
 * a reference to it for a while longer; so does whatever of the request is
 * still referenced here. An emptied message makes all of those references
 * cheap. The SDK works on its own validated copy of the message from the
 * start, and never looks at this one again once the response is closed.
 */
function releaseMessage(message: Record<string, unknown>): void {
  for (const key of Object.keys(message)) Reflect.deleteProperty(message, key);
}

/**
 * Have `transport` cut the error texts of every message it sends
 * (`capErrorAnswer`): whatever the MCP server answers goes through `send`, so
 * an error that repeats a megabyte of its request is cut before it is
 * serialised, and nothing of the long text is held with the answer.
 */
function capErrorAnswers(transport: StreamableHTTPServerTransport, maxLength: number): void {
  const send = transport.send.bind(transport);
  transport.send = (message, options) => send(capErrorAnswer(message, maxLength), options);
}

/**
 * What the requests of one server share: how many `/mcp` requests are in
 * flight, and how many bytes of Kanboard answers they hold together.
 */
interface ServerLoad {
  inFlight: number;
  upstream: UpstreamBudget;
}

/** The load of each server of {@link createHttpServer}. */
const LOADS = new WeakMap<Server, ServerLoad>();

/**
 * How many bytes of Kanboard answers the requests in flight of `server` hold
 * right now: what counts against `maxUpstreamBytesInFlight`. Zero when no
 * request is in flight, and for a server that is not one of
 * {@link createHttpServer}.
 */
export function upstreamBytesInFlight(server: Server): number {
  return LOADS.get(server)?.upstream.heldBytes ?? 0;
}

/**
 * Count a request among those in flight, until its response is closed or the
 * returned function is called, whichever comes first.
 *
 * To be called only while the response is still open: the count is given back
 * when it closes, whatever ends it (the answer went out, the client went
 * away, the connection was cut, the handler failed).
 *
 * @returns Gives the slot back at once, for a request that is refused before
 *   anything was built for it. Calling it again, or after the response has
 *   closed, does nothing.
 */
function takeSlot(load: ServerLoad, res: ServerResponse): () => void {
  let held = true;
  const release = (): void => {
    if (!held) return;
    held = false;
    load.inFlight--;
  };
  load.inFlight++;
  res.once("close", release);
  return release;
}

/**
 * Tool dependencies over HTTP: never the server's `.kanboard.yaml` or project
 * cache, a list called without `limit` returns its default page (S19), and a
 * search over all of a caller's projects covers at most `allProjectsMax`.
 */
function toolDeps(
  bundle: Pick<HandlerBundle, "handler" | "resolvers">,
  logger: Logger,
  allProjectsMax: number,
): ToolDeps {
  return {
    handler: bundle.handler,
    resolvers: bundle.resolvers,
    logger,
    localConfig: false,
    pageByDefault: true,
    allProjectsMax,
  };
}

/** The project limit of the options: refused at start unless it is an integer from 1 to 200. */
function allProjectsMaxOf(opts: HttpServerOptions): number {
  const max = opts.allProjectsMax ?? DEFAULT_ALL_PROJECTS_MAX;
  if (!(Number.isInteger(max) && max >= 1 && max <= MAX_ALL_PROJECTS_MAX)) {
    throw new ConfigError(
      `allProjectsMax (KANBOARD_MCP_ALL_PROJECTS_MAX) must be an integer between 1 and ${String(MAX_ALL_PROJECTS_MAX)}`,
    );
  }
  return max;
}

/**
 * Refuse a delegation configuration that must never serve a request. The
 * environment loader also refuses an empty list, `jsonrpc` and a cache out of
 * range; that two names of the list may be one Kanboard account, that a name
 * may be the application API user in another spelling, and a name written
 * with blanks around it, is checked here only, for the environment and for
 * whoever builds the options by hand.
 */
function checkDelegation(delegation: DelegationOptions | undefined): void {
  if (delegation === undefined) return;
  if (delegation.users.length === 0) {
    throw new ConfigError("delegation needs at least one service account that may delegate");
  }
  if (delegation.users.includes(JSONRPC_USERNAME_APP_MODE)) {
    throw new ConfigError(`the application API user "${JSONRPC_USERNAME_APP_MODE}" can never delegate`);
  }
  // Only the exact spelling of a listed account is a delegate, and every other spelling with the
  // same fold is refused (`admit`). A list must therefore name each account once, as Kanboard writes it.
  const folds = new Map<string, string>();
  const appUserFold = foldUsername(JSONRPC_USERNAME_APP_MODE);
  for (const user of delegation.users) {
    if (user !== user.trim()) {
      throw new ConfigError(
        `delegation (KANBOARD_MCP_HTTP_DELEGATE_USERS): the service account "${user}" is written with a blank ` +
          "before or after its name; write each username exactly as Kanboard does",
      );
    }
    const fold = foldUsername(user);
    // Kanboard may take such a name for the application API user, which is an administrator.
    if (fold === appUserFold) {
      throw new ConfigError(
        `delegation (KANBOARD_MCP_HTTP_DELEGATE_USERS): the service account "${user}" differs from the ` +
          `application API user "${JSONRPC_USERNAME_APP_MODE}" only in case, accents, invisible characters or trailing blanks. ` +
          "Kanboard may take it for that user, which acts with administrator rights and can never delegate",
      );
    }
    const other = folds.get(fold);
    if (other === user) {
      throw new ConfigError(
        `delegation (KANBOARD_MCP_HTTP_DELEGATE_USERS): the service account "${user}" is listed twice`,
      );
    }
    if (other !== undefined) {
      throw new ConfigError(
        `delegation (KANBOARD_MCP_HTTP_DELEGATE_USERS): the service accounts "${other}" and "${user}" differ ` +
          "only in case, accents, invisible characters or trailing blanks. Kanboard may take them for one account: list each " +
          "account once, exactly as Kanboard writes it",
      );
    }
    folds.set(fold, user);
  }
  const seconds = delegation.cacheSeconds;
  if (seconds !== undefined && !(Number.isInteger(seconds) && seconds >= 0 && seconds <= MAX_DELEGATION_CACHE_SECONDS)) {
    throw new ConfigError(
      `the delegation cache must be an integer between 0 and ${String(MAX_DELEGATION_CACHE_SECONDS)} seconds`,
    );
  }
}

async function handleMcp(
  req: IncomingMessage,
  res: ServerResponse,
  opts: HttpServerOptions,
  limits: HttpLimits,
  ctx: RequestContext,
  load: ServerLoad,
  allProjectsMax: number,
): Promise<void> {
  const { log, identity } = ctx;
  if (req.method !== "POST") {
    // Stateless JSON mode: no SSE stream to open (GET), no session to end (DELETE).
    sendRpcError(res, 405, RPC_SERVER_ERROR, "Method not allowed. Use POST.", { Allow: "POST" });
    return;
  }

  const admitted = admit(
    req,
    {
      allowedOrigins: opts.allowedOrigins ?? [],
      allowAppMode: opts.allowAppMode === true,
      ...(opts.delegation === undefined ? {} : { delegation: { users: opts.delegation.users } }),
    },
    identity,
    SERVER_NAME,
  );
  if (!admitted.ok) {
    const { refusal } = admitted;
    sendRpcError(
      res,
      refusal.status,
      refusal.status === 400 ? RPC_INVALID_REQUEST : RPC_SERVER_ERROR,
      refusal.message,
      refusal.status === 401 ? refusal.headers : {},
    );
    return;
  }

  const body = await readBody(req, res, limits);
  if (body.kind === "aborted") return;
  if (body.kind === "too_large") {
    await answerAfterDrain(req, res, limits, (headers) => {
      sendRpcError(res, 413, RPC_SERVER_ERROR, "Request body too large.", headers);
    });
    return;
  }

  // The client may have gone while its body was read: nothing to execute, nobody to answer.
  if (req.socket.destroyed) return;

  // No slot: the body is dropped as the bytes it arrived as. It is not decoded,
  // measured or parsed, whatever it holds.
  if (load.inFlight >= limits.maxInFlightRequests) {
    body.chunks.length = 0;
    sendRpcError(res, 503, RPC_SERVER_ERROR, BUSY_MESSAGE, {
      "Retry-After": BUSY_RETRY_AFTER_SECONDS,
    });
    return;
  }

  // From here on the request is in flight, until its response is closed:
  // answered completely, given up by the client, or cut off (the time limit
  // for taking the answer, the end of the shutdown grace period). The slot is
  // taken BEFORE the body is measured and parsed, so there are never more
  // parsed messages than slots. Nothing is awaited between here and the
  // refusals below, which give the slot back at once.
  const releaseSlot = takeSlot(load, res);
  const parsed = messageOf(body.chunks, limits);
  if (parsed.kind === "refused") {
    releaseSlot();
    sendRpcError(res, 400, parsed.code, parsed.text);
    return;
  }

  // Whatever the request still has running for Kanboard ends with its response.
  const ending = new AbortController();
  res.once("close", () => {
    ending.abort();
  });

  // The message is not kept past its response: see `releaseMessage`.
  const message = parsed.message;
  res.once("close", () => {
    releaseMessage(message);
  });

  // What Kanboard answers to this request is counted for it, byte by byte, and
  // stays counted until its response is closed: what was parsed from the
  // answers, and the answer built from that, live until then. After that
  // nothing can be reserved for it any more (a byte that still arrives is
  // refused), so nothing of it is ever left in the budget.
  const held = load.upstream.open();
  res.once("close", held.release);
  const answerLimit: AnswerLimit = {
    maxBytes: answerCapOf(limits.maxUpstreamBytesInFlight),
    reserve: held.reserve,
    giveBack: held.giveBack,
    // Kanboard took the credentials of this request: the access line may say so.
    accepted: () => {
      identity.verified = true;
    },
  };

  // Everything below belongs to this request alone.
  const bundle = bundleFor(opts, admitted.credentials, admitted.mode, log, ending.signal, answerLimit);
  let deps = toolDeps(bundle, log, allProjectsMax);
  let readOnly = opts.readOnly === true;
  if (admitted.onBehalfOf !== undefined) {
    // On behalf of a person: the tools never see the normal handler. They get the delegated one
    // (and resolvers built over it), know who "me" is, and only the read tools exist.
    if (opts.delegation === undefined) {
      throw new Error("a delegated request was admitted although delegation is off");
    }
    const delegated = delegatedAccess({
      bundle,
      credentials: admitted.credentials,
      personId: admitted.onBehalfOf,
      delegation: opts.delegation,
      logger: log,
      signal: ending.signal,
    });
    deps = { ...toolDeps(delegated, log, allProjectsMax), actingUserId: delegated.actingUserId };
    readOnly = true;
  }
  const mcp = buildMcpServer(deps, opts.version, { localFiles: false, readOnly });
  const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
  capErrorAnswers(transport, limits.maxErrorTextLength);
  res.once("close", () => {
    mcp.close().catch((err: unknown) => {
      log.debug({ err }, "error closing the MCP server of a finished request");
    });
  });

  // The SDK writes the response; these two headers are added to whatever it sets.
  res.setHeader("Cache-Control", BASE_HEADERS["Cache-Control"]);
  res.setHeader("X-Content-Type-Options", BASE_HEADERS["X-Content-Type-Options"]);

  // The SDK declares its optional callbacks without `| undefined`, which
  // `exactOptionalPropertyTypes` rejects for an otherwise matching class.
  await mcp.connect(transport as Transport);
  await transport.handleRequest(req, res, message);
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: HttpServerOptions,
  limits: HttpLimits,
  ctx: RequestContext,
  load: ServerLoad,
  route: string,
  allProjectsMax: number,
): Promise<void> {
  if (route === HEALTH_PATH) {
    if (req.method !== "GET") {
      sendJson(res, 405, { error: "Method not allowed. Use GET." }, { Allow: "GET" });
      return;
    }
    sendJson(res, 200, { status: "ok", name: SERVER_NAME, version: opts.version });
    return;
  }

  if (route === MCP_PATH) {
    await handleMcp(req, res, opts, limits, ctx, load, allProjectsMax);
    return;
  }

  sendJson(res, 404, { error: "Not found." });
}

/**
 * Give a client `ms` to finish sending its request; after that the request is
 * answered with 408, if nothing was answered yet, and the connection is cut.
 *
 * Node's own `requestTimeout` is only the backstop behind this: it checks at
 * intervals, and it closes the connection without an answer the client can
 * tell apart from a crash.
 */
function limitRequestTime(req: IncomingMessage, res: ServerResponse, ms: number): void {
  const expire = (): void => {
    if (req.complete) return; // Everything has arrived; only the answer is pending.
    if (res.headersSent) {
      req.socket.destroy();
      return;
    }
    res.writeHead(408, { ...BASE_HEADERS, Connection: "close" });
    res.end(JSON.stringify({ error: "Request timeout." }), () => {
      req.socket.destroy();
    });
  };
  const timer = setTimeout(expire, ms);
  // `close` on a request means: received completely, or the connection is gone.
  req.once("close", () => {
    clearTimeout(timer);
  });
}

/**
 * Give a client `ms` to take an answer once the server has started to write
 * it; after that its connection is closed.
 *
 * Every answer of this server is complete when its first byte is written (JSON
 * only, nothing is streamed), so the time runs from the first `write` or `end`
 * until the answer has been handed to the operating system completely.
 * Without the limit a client that never reads would keep the answer, the
 * connection and the request's slot for as long as it likes.
 */
function limitFlushTime(res: ServerResponse, socket: Socket, ms: number): void {
  let timer: NodeJS.Timeout | undefined;
  const arm = (): void => {
    if (timer !== undefined || res.writableFinished) return;
    timer = setTimeout(() => {
      socket.destroy();
    }, ms);
    // Only a listening server needs it: it must not keep a process alive that is shutting down.
    timer.unref();
  };
  const disarm = (): void => {
    clearTimeout(timer);
  };

  type Writer = (...args: unknown[]) => unknown;
  const write = res.write.bind(res) as Writer;
  const end = res.end.bind(res) as Writer;
  res.write = ((...args: unknown[]) => {
    arm();
    return write(...args);
  }) as typeof res.write;
  res.end = ((...args: unknown[]) => {
    arm();
    return end(...args);
  }) as typeof res.end;
  res.once("finish", disarm);
  res.once("close", disarm);
}

// ---------------------------------------------------------------------------
// createHttpServer
// ---------------------------------------------------------------------------

/**
 * Create the HTTP server of the MCP transport. It is not listening yet.
 *
 * Every request is handled independently: credentials come from its
 * `Authorization` header only, and a fresh handler bundle, `McpServer` and
 * transport are built for it. One access line per request is logged with
 * `req_id`, `method`, `path` (no query string), `status`, `duration_ms` and,
 * once the header is parsed, the `user` (the Kanboard username the request
 * claims; never the token) with `user_verified`: `true` once Kanboard answered
 * a call made with those credentials in this request (for a delegated request
 * that is the lookup of the service account, unless its projects came from
 * the cache), `false` otherwise. A delegated request adds `on_behalf_of` (the
 * Kanboard user id of the person) and `delegated: true`; a request refused by
 * the rules of delegated mode adds `refused` with the reason code, and never a
 * header value. A request the client abandoned before it was answered is logged
 * with `status: null` and `aborted: true`; an answer that was written but
 * never taken completely with its `status` and `aborted: true`.
 *
 * One request is in flight per connection ({@link trackConnections}): a
 * request that arrives while the previous one is still being executed (HTTP
 * pipelining) is not executed, not answered and not logged as a request, and
 * its connection is closed after the answer in flight. One warning per
 * connection says so. A request that arrives when the previous answer is
 * written, but not out yet, is served once it is out. At most
 * `maxInFlightRequests` requests to `/mcp` are in flight at the same time,
 * counted before their bodies are measured and parsed; one more gets `503`
 * with `Retry-After`, and its body is never parsed.
 *
 * The answers of Kanboard are bounded too: one answer may have a quarter of
 * `maxUpstreamBytesInFlight`, and all requests in flight together hold at
 * most that many bytes of them ({@link upstreamBytesInFlight}), each request
 * until its response is closed. A tool call that would pass either limit
 * fails with an `UPSTREAM_ERROR`.
 *
 * The tools are registered once here, on a server that is thrown away: a
 * registration error (a tool without annotations) then stops the process at
 * startup instead of failing every request while the health endpoint keeps
 * answering. No Kanboard call is made for it.
 *
 * @param opts - Version, Kanboard URL, timeout, logger, allowed origins, app
 *   mode, read-only mode, delegation, project limit and limits.
 * @returns A `node:http` server; call `listen` on it.
 * @throws {Error} when the tools cannot be registered.
 * @throws {RangeError} when `limits.maxUpstreamBytesInFlight` is not a whole
 *   number of bytes, zero or more.
 * @throws {ConfigError} when `allProjectsMax` is not an integer from 1 to 200.
 * @throws {ConfigError} when `delegation` names no account, names `jsonrpc`
 *   (in any spelling that differs only in case, accents, invisible characters or trailing blanks),
 *   names an account with a blank before or after it, names two accounts that
 *   differ only in case, accents, invisible characters or trailing blanks (or one account twice),
 *   or asks for a cache outside 0 to 60 seconds.
 *
 * @example
 * ```ts
 * const server = createHttpServer({
 *   version: "0.4.0",
 *   kanboardUrl: "https://kanboard.example.com",
 *   timeoutMs: 15_000,
 *   logger: createLogger(),
 * });
 * server.listen(3001, "127.0.0.1");
 * ```
 */
export function createHttpServer(opts: HttpServerOptions): Server {
  checkDelegation(opts.delegation);
  const allProjectsMax = allProjectsMaxOf(opts);
  const limits: HttpLimits = { ...DEFAULT_HTTP_LIMITS, ...opts.limits };
  const load: ServerLoad = { inFlight: 0, upstream: new UpstreamBudget(limits.maxUpstreamBytesInFlight) };
  /** Connections whose pipelining has been reported already. */
  const reported = new WeakSet<Socket>();

  // Startup check only: this bundle is never used for a request, and makes no call.
  const nobody = { username: "startup-check", apiToken: "startup-check" };
  const startupBundle = bundleFor(opts, nobody, "personal", opts.logger);
  buildMcpServer(toolDeps(startupBundle, opts.logger, allProjectsMax), opts.version, {
    localFiles: false,
    readOnly: opts.readOnly === true,
  });

  const server = createServer(
    { connectionsCheckingInterval: limits.timeoutCheckIntervalMs },
    (req, res) => {
      // Its turn has not come: it is handed to this listener again when it has.
      if (isWaiting(req)) return;

      if (isPipelined(req)) {
        // Nothing is built, routed, read or answered for it, and it is no
        // served request: no access line. No part of the request is logged.
        // (During shutdown nothing new is served anyway: no warning then.)
        if (!reported.has(req.socket) && !isShuttingDown(server)) {
          reported.add(req.socket);
          opts.logger.warn(
            "a client sent a request while its previous one was still being served (HTTP " +
              "pipelining): it is not executed, and the connection is closed",
          );
        }
        return;
      }

      const started = performance.now();
      const log = opts.logger.child({ req_id: randomUUID() });
      const identity: RequestIdentity = {};
      const route = routeOf(req);
      const path = loggedPath(req);

      // An answer can be written and still never reach the client: it went
      // away, or did not take the answer in time (`limitFlushTime`). Node emits
      // `finish` in that case as well, when the connection is destroyed; only a
      // `finish` on a living connection means the answer went out completely.
      let delivered = false;
      res.once("finish", () => {
        delivered = !req.socket.destroyed;
      });
      res.once("close", () => {
        // Without a completed response `statusCode` is still Node's default 200:
        // the client went away, and nothing was served.
        const answered = res.writableEnded;
        const line = {
          method: req.method,
          path,
          status: answered ? res.statusCode : null,
          duration_ms: Math.round(performance.now() - started),
          ...(identity.user === undefined ? {} : { user: identity.user, user_verified: identity.verified === true }),
          ...(identity.onBehalfOf === undefined ? {} : { on_behalf_of: identity.onBehalfOf, delegated: true }),
          ...(identity.refused === undefined ? {} : { refused: identity.refused }),
          ...(delivered ? {} : { aborted: true }),
        };
        // Health probes arrive every few seconds; keep them out of the info log.
        if (route === HEALTH_PATH) log.debug(line, "http request");
        else log.info(line, "http request");
      });
      limitFlushTime(res, req.socket, limits.responseFlushTimeoutMs);

      if (isShuttingDown(server)) {
        // A request that arrives on an open connection after shutdown began is
        // not executed: its answer might never reach the client. (Rare: such a
        // connection owed nothing when shutdown began and was closed then; only
        // a request that was already on its way in can still get here.)
        sendJson(res, 503, { error: "The server is shutting down." }, { Connection: "close" });
        return;
      }

      limitRequestTime(req, res, limits.requestTimeoutMs);
      const ctx: RequestContext = { log, identity };

      handleRequest(req, res, opts, limits, ctx, load, route, allProjectsMax).catch((err: unknown) => {
        log.error({ err }, "unhandled error while serving an http request");
        if (res.headersSent) res.destroy();
        else sendRpcError(res, 500, RPC_INTERNAL_ERROR, "Internal server error.");
      });
    },
  );

  // Without this listener Node tells every client that asks first to send its
  // body, before any check; with it, a refusal comes before the body.
  server.on("checkContinue", (req: IncomingMessage, res: ServerResponse) => {
    expectContinue(req);
    server.emit("request", req, res);
  });

  // A caller needs no valid credentials to open a connection or to start a
  // request. The time a request may take is limited per request
  // (`limitRequestTime`); Node's own limit is only the backstop behind it.
  server.headersTimeout = limits.headersTimeoutMs;
  server.requestTimeout = limits.requestTimeoutMs + REQUEST_TIMEOUT_BACKSTOP_MARGIN_MS;
  server.maxConnections = limits.maxConnections;
  trackConnections(server);
  LOADS.set(server, load);
  return server;
}

// ---------------------------------------------------------------------------
// Graceful shutdown
// ---------------------------------------------------------------------------

/** A request that waits for the answer before it to go out, with its response. */
interface WaitingRequest {
  req: IncomingMessage;
  res: ServerResponse;
}

/**
 * Per server: the responses each open connection still owes, whether it is
 * shutting down, the requests that wait and the connections a client
 * pipelined on.
 */
interface ConnectionState {
  closing: boolean;
  owed: Map<Socket, Set<ServerResponse>>;
  /** Per connection: the one request that waits for the answer before it to go out. */
  waiting: WeakMap<Socket, WaitingRequest>;
  /**
   * Per connection a client pipelined on: how many of its requests were not
   * executed. Such a connection is closed once it owes no answer any more.
   */
  pipelined: WeakMap<Socket, number>;
}

const CONNECTIONS = new WeakMap<Server, ConnectionState>();

/** Requests that are served later: see {@link isWaiting}. */
const WAITING = new WeakSet<IncomingMessage>();

/** Requests that are not executed: see {@link isPipelined}. */
const PIPELINED = new WeakSet<IncomingMessage>();

/**
 * Whether `req` waits for the answer before it to go out, on a server prepared
 * with {@link trackConnections}. A request listener of the server returns at
 * once for such a request: it is handed to the listeners a second time, no
 * longer waiting, when its turn has come (or never, when its connection is
 * closed first).
 */
export function isWaiting(req: IncomingMessage): boolean {
  return WAITING.has(req);
}

/**
 * Whether `req` arrived while an earlier request of its connection was still
 * being executed, or behind a request that waits (HTTP pipelining), on a
 * server prepared with {@link trackConnections}.
 *
 * Such a request must not be executed, read, answered or kept: a request
 * listener of the server returns at once for it. Its connection is closed
 * after the answer in flight, or cut before that when too many of them arrive
 * ({@link MAX_PIPELINED_REQUESTS}).
 */
export function isPipelined(req: IncomingMessage): boolean {
  return PIPELINED.has(req);
}

/**
 * Keep track of the connections of `server` and of the responses they still
 * owe, so that {@link closeGracefully} can close each connection at the right
 * moment. A server from {@link createHttpServer} is tracked already; a second
 * call for the same server does nothing.
 *
 * A response counts as owed from the moment its request head has arrived until
 * the response has been handed to the operating system completely (or the
 * connection is gone).
 *
 * One request is in flight per connection. Node hands every request of a
 * connection to the listeners as soon as its head has arrived, also while the
 * answer to an earlier one is still owed; a client could so have any number
 * of requests executed at the same time over one connection, and leave their
 * answers unread. What happens instead to a request that arrives while an
 * answer is owed depends on that answer:
 *
 * - **It is still being produced** (not ended): no client that waits for its
 *   answers can have sent this request. It is pipelined ({@link isPipelined})
 *   and never executed. The answer in flight says `Connection: close` when
 *   its head was not sent yet, and the connection is closed as soon as that
 *   answer is out completely. Until then the connection is still read: the
 *   `pause` below only lasts to the end of the message being parsed, because
 *   Node resumes a connection after every complete message. Further requests
 *   are parsed as they arrive, each one pipelined and counted; only a request
 *   body, which nobody reads here, stops it (Node buffers a bounded part of
 *   it and reads no more). The count is what bounds this: the request that
 *   makes it more than {@link MAX_PIPELINED_REQUESTS} cuts the connection at
 *   once, together with the request in flight. That happens only while the
 *   answer in flight is not out; once it is, the connection is closed in
 *   order, however many requests were behind it.
 * - **It is written, but not known to be out yet** (ended, not closed): a
 *   client that waits for its answers can be this far ahead, because it may
 *   hold the whole answer before this process has been told that its last
 *   bytes were sent. The request waits ({@link isWaiting}), and when the
 *   answer is out it is handed to the listeners again and served like any
 *   other. One request can wait per connection; a further one behind it is
 *   pipelined and never served. The waiting one still is when its turn comes
 *   before that further request has been parsed (the connection is then
 *   closed after its answer); when the further request is parsed first, the
 *   connection is closed as soon as the answer before them is out, and the
 *   waiting request goes with it. Nothing waits during shutdown.
 *
 * So nothing of a second request is executed before the answer to the first
 * has left this process completely. Per connection at most one answer is
 * held, one request that waits, and the request and response objects of
 * {@link MAX_PIPELINED_REQUESTS} requests that are never served.
 *
 * No client in use pipelines: fetch, undici, the MCP SDK and browsers send the
 * next request of a connection only after the previous answer has arrived.
 */
export function trackConnections(server: Server): void {
  if (CONNECTIONS.has(server)) return;
  const state: ConnectionState = {
    closing: false,
    owed: new Map(),
    waiting: new WeakMap(),
    pipelined: new WeakMap(),
  };
  CONNECTIONS.set(server, state);

  server.on("connection", (socket: Socket) => {
    state.owed.set(socket, new Set());
    socket.once("close", () => {
      state.owed.delete(socket);
    });
  });

  server.prependListener("request", (req: IncomingMessage, res: ServerResponse) => {
    const socket = req.socket;
    const responses = state.owed.get(socket) ?? new Set<ServerResponse>();
    state.owed.set(socket, responses);

    const refusedBefore = state.pipelined.get(socket);
    const someoneWaits = state.waiting.has(socket);
    if (responses.size > 0 || refusedBefore !== undefined || someoneWaits) {
      const answersWritten = [...responses].every((earlier) => earlier.writableEnded);
      if (refusedBefore === undefined && !someoneWaits && answersWritten && !state.closing) {
        // The client may hold the answer already. `res` is not owed yet: it
        // is, like any other, when the request is handed out again.
        WAITING.add(req);
        state.waiting.set(socket, { req, res });
        socket.pause();
        return;
      }

      // Pipelined: `res` is deliberately not owed. It is never written, so it
      // must not keep the connection open; Node drops it with the connection.
      PIPELINED.add(req);
      const refused = (refusedBefore ?? 0) + 1;
      state.pipelined.set(socket, refused);
      socket.pause();
      if (refused > MAX_PIPELINED_REQUESTS) {
        socket.destroy();
        return;
      }
      for (const earlier of responses) {
        if (!earlier.headersSent) earlier.setHeader("Connection", "close");
      }
      return;
    }

    responses.add(res);
    // The connection is not kept alive past a response written during shutdown.
    if (state.closing) res.setHeader("Connection", "close");
    res.once("close", () => {
      responses.delete(res);
      if (responses.size > 0 || socket.destroyed) return;
      if (state.closing || state.pipelined.has(socket)) {
        socket.destroy();
        return;
      }

      const next = state.waiting.get(socket);
      if (next === undefined) return;
      state.waiting.delete(socket);
      // Node gives the connection to the next response when an answer is out,
      // unless that answer closes the connection (`Connection: close`): then
      // the connection is on its way out, and the request with it. Only a
      // response that has the connection can be answered, and is certain to
      // be told when the connection ends.
      if (!socket.writable) return;
      if (next.res.socket !== socket) {
        socket.destroy();
        return;
      }
      WAITING.delete(next.req);
      socket.resume();
      server.emit("request", next.req, next.res);
    });
  });
}

/** Whether {@link closeGracefully} has been called for `server`. */
export function isShuttingDown(server: Server): boolean {
  return CONNECTIONS.get(server)?.closing === true;
}

/**
 * Stop accepting connections, let requests in flight finish, and close what is
 * still open when the grace period ends.
 *
 * - A connection that owes no response (idle keep-alive, never used, or still
 *   sending a request head) is closed at once, in both directions: a request
 *   that arrives on it late is not read, so it cannot be executed without its
 *   answer reaching the client.
 * - A connection with a request in flight is closed as soon as its response is
 *   out completely, never while response bytes are still waiting to be sent.
 *   The response says `Connection: close` when its head was not sent yet.
 *   Known edge: when that response was sent before the request body had
 *   arrived completely (a 401, for example), closing can reset the connection
 *   and the client may not see the answer; the request was refused either way.
 * - Whatever is left when `graceMs` has passed (a request that is never
 *   answered, a client that never finishes its body) is cut off. A request of
 *   {@link createHttpServer} that is cut off has its pending Kanboard call
 *   cancelled and makes no further one, so nothing of it keeps the process
 *   running.
 *
 * @param server - A server prepared with {@link trackConnections}. Without it
 *   only the grace period applies: nothing is closed before it ends.
 * @param graceMs - How long requests in flight may take to finish.
 * @returns A promise that resolves when every connection is closed; at once
 *   for a server that is not listening.
 */
export function closeGracefully(server: Server, graceMs: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      server.closeAllConnections();
    }, graceMs);
    // `http.Server.close` first destroys every connection Node considers
    // idle, and that includes one whose response has ended but is still being
    // sent to a slow reader. That sweep is switched off for this one call;
    // which connection may be closed when is decided below instead. The rest
    // of the call is wanted: it stops listening and stops Node's timeout timer.
    const own = Object.getOwnPropertyDescriptor(server, "closeIdleConnections");
    server.closeIdleConnections = (): void => undefined;
    try {
      server.close(() => {
        clearTimeout(timer);
        resolve();
      });
    } finally {
      // Back to what it was: the method of the prototype, or the server's own one.
      if (own === undefined) Reflect.deleteProperty(server, "closeIdleConnections");
      else Object.defineProperty(server, "closeIdleConnections", own);
    }

    const state = CONNECTIONS.get(server);
    if (state === undefined) return;
    state.closing = true;
    for (const [socket, responses] of state.owed) {
      if (responses.size === 0) {
        socket.destroy();
        continue;
      }
      for (const res of responses) {
        if (!res.headersSent) res.setHeader("Connection", "close");
      }
    }
  });
}

/** Where shutdown signals come from: `process`, or an emitter in tests. */
export interface SignalSource {
  on(signal: "SIGINT" | "SIGTERM", listener: () => void): unknown;
  off(signal: "SIGINT" | "SIGTERM", listener: () => void): unknown;
}

/**
 * Wait for SIGINT or SIGTERM, then shut `server` down gracefully.
 *
 * The first signal starts the shutdown ({@link closeGracefully}). Any further
 * signal, the same or the other one, ends the waiting: every open connection
 * is cut at once. The listeners stay registered until the server has closed,
 * so this also works for a process that runs as PID 1 in a container, where a
 * signal without a handler would be ignored.
 *
 * @returns A promise that resolves when the server has closed.
 */
export function serveUntilSignal(
  server: Server,
  logger: Logger,
  graceMs: number = SHUTDOWN_GRACE_MS,
  signals: SignalSource = process,
): Promise<void> {
  return new Promise((resolve) => {
    let closing = false;
    const onSignal = (): void => {
      if (closing) {
        logger.warn("Second shutdown signal — closing all connections now");
        server.closeAllConnections();
        return;
      }
      closing = true;
      logger.info("Received shutdown signal — closing the http server");
      void closeGracefully(server, graceMs).then(() => {
        signals.off("SIGINT", onSignal);
        signals.off("SIGTERM", onSignal);
        logger.info("kanboard-mcp server stopping");
        resolve();
      });
    };
    signals.on("SIGINT", onSignal);
    signals.on("SIGTERM", onSignal);
  });
}

// ---------------------------------------------------------------------------
// runHttp
// ---------------------------------------------------------------------------

/** Variables of the stdio transport that the HTTP transport does not read. */
const STDIO_CREDENTIAL_VARIABLES = [
  "KANBOARD_USERNAME",
  "KANBOARD_API_TOKEN",
  "KANBOARD_AUTH_MODE",
] as const;

/**
 * Whether a server bound to `host` only accepts connections from the same
 * machine: `localhost`, `::1`, or an IPv4 address in 127.0.0.0/8.
 *
 * Exact on purpose: a host name that merely starts with `127.` is a name, and
 * resolves to whatever its DNS record says.
 */
export function isLoopback(host: string): boolean {
  return host === "localhost" || host === "::1" || (isIPv4(host) && host.startsWith("127."));
}

/**
 * Say at start what the delegation settings mean (spec S27): one warning when
 * delegation is on, naming the service accounts that may delegate, and one
 * when accounts are listed while it is off.
 *
 * The usernames of the service accounts are logged; no token is read here.
 */
export function warnAboutDelegation(
  config: Pick<
    HttpEnvConfig,
    "KANBOARD_MCP_HTTP_DELEGATION" | "KANBOARD_MCP_HTTP_DELEGATE_USERS" | "KANBOARD_MCP_HTTP_DELEGATION_CACHE_SECONDS"
  >,
  logger: Pick<Logger, "warn">,
): void {
  const users = config.KANBOARD_MCP_HTTP_DELEGATE_USERS;
  if (config.KANBOARD_MCP_HTTP_DELEGATION) {
    logger.warn(
      { delegate_users: users, cache_seconds: config.KANBOARD_MCP_HTTP_DELEGATION_CACHE_SECONDS },
      `KANBOARD_MCP_HTTP_DELEGATION=true: ${users.join(", ")} may read on behalf of any Kanboard user ` +
        "whose id the request names (read tools only, within the projects that user shares with the " +
        "account). Each of these accounts must be an ordinary Kanboard user and is refused without " +
        "the X-Kanboard-On-Behalf-Of-User-Id header",
    );
  } else if (users.length > 0) {
    logger.warn(
      'KANBOARD_MCP_HTTP_DELEGATE_USERS is set but KANBOARD_MCP_HTTP_DELEGATION is not "true": ' +
        "delegation is off, and every request on behalf of another user is refused",
    );
  }
}

/**
 * Load the configuration, start the HTTP transport and block until it stops
 * (SIGINT or SIGTERM).
 *
 * Open requests get {@link SHUTDOWN_GRACE_MS} to finish after a signal; then
 * their connections are closed ({@link serveUntilSignal}). All logs go to
 * stderr. Warns once at start when the stdio credentials are set (they are
 * ignored), when the log level would log every caller's tool arguments, when
 * the server listens beyond loopback over plain HTTP, when app mode is
 * allowed, and about delegation ({@link warnAboutDelegation}). Only variable
 * names are logged, never their values, except the usernames of the service
 * accounts that may delegate.
 *
 * @param env - Process environment object (defaults to `process.env`).
 * @returns A promise that resolves when the server has closed.
 * @throws {ConfigError} when the environment is invalid.
 * @throws {Error} when the address cannot be bound (e.g. `EADDRINUSE`).
 */
export async function runHttp(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const config = loadHttpEnv(env);
  const logger = createLogger({ level: config.LOG_LEVEL });
  const host = config.KANBOARD_MCP_HTTP_HOST;
  const port = config.KANBOARD_MCP_HTTP_PORT;

  const server = createHttpServer({
    version: KANBOARD_MCP_VERSION,
    kanboardUrl: config.KANBOARD_URL,
    timeoutMs: config.KANBOARD_TIMEOUT_MS,
    logger,
    allowedOrigins: config.KANBOARD_MCP_HTTP_ALLOWED_ORIGINS,
    allowAppMode: config.KANBOARD_MCP_HTTP_ALLOW_APP_MODE,
    readOnly: config.KANBOARD_MCP_READ_ONLY,
    allProjectsMax: config.KANBOARD_MCP_ALL_PROJECTS_MAX,
    limits: {
      maxInFlightRequests: config.KANBOARD_MCP_HTTP_MAX_IN_FLIGHT,
      maxUpstreamBytesInFlight: config.KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB * 1024 * 1024,
    },
    ...(config.KANBOARD_MCP_HTTP_DELEGATION
      ? {
          delegation: {
            users: config.KANBOARD_MCP_HTTP_DELEGATE_USERS,
            cacheSeconds: config.KANBOARD_MCP_HTTP_DELEGATION_CACHE_SECONDS,
          },
        }
      : {}),
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  // From here on nobody awaits an `error` event; without a listener it would
  // end the process (e.g. a failed accept when file descriptors run out).
  server.on("error", (err) => {
    logger.error({ err }, "http server error");
  });

  logger.info(
    {
      name: SERVER_NAME,
      version: KANBOARD_MCP_VERSION,
      node: process.version,
      host,
      port,
      kanboard_url: config.KANBOARD_URL,
      allowed_origins: config.KANBOARD_MCP_HTTP_ALLOWED_ORIGINS,
      allow_app_mode: config.KANBOARD_MCP_HTTP_ALLOW_APP_MODE,
      read_only: config.KANBOARD_MCP_READ_ONLY,
      delegation: config.KANBOARD_MCP_HTTP_DELEGATION,
      max_in_flight: config.KANBOARD_MCP_HTTP_MAX_IN_FLIGHT,
      upstream_budget_mb: config.KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB,
      all_projects_max: config.KANBOARD_MCP_ALL_PROJECTS_MAX,
    },
    "kanboard-mcp listening (http transport)",
  );
  const ignored = STDIO_CREDENTIAL_VARIABLES.filter((name) => env[name] !== undefined);
  if (ignored.length > 0) {
    logger.warn(
      { ignored },
      `${ignored.join(" / ")} ${ignored.length === 1 ? "is" : "are"} set but ignored by the ` +
        "http transport: every request must send its own Authorization header",
    );
  }
  if (config.LOG_LEVEL === "debug" || config.LOG_LEVEL === "trace") {
    logger.warn(
      "LOG_LEVEL debug/trace logs details of the Kanboard calls of every caller: " +
        "do not use it on a shared production server",
    );
  }
  if (!isLoopback(host)) {
    logger.warn(
      "listening on a non-loopback address over plain HTTP: credentials travel unencrypted unless " +
        "a TLS-terminating reverse proxy or a trusted network is in front of this server",
    );
  }
  if (config.KANBOARD_MCP_HTTP_ALLOW_APP_MODE) {
    logger.warn(
      'KANBOARD_MCP_HTTP_ALLOW_APP_MODE=true: requests may use the application API user "jsonrpc", ' +
        "which acts with administrator rights on every project",
    );
  }
  warnAboutDelegation(config, logger);

  await serveUntilSignal(server, logger);
}
