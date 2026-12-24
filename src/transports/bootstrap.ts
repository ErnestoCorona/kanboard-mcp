/**
 * Shared bootstrap factory for all transport layers.
 *
 * `bootstrap()` loads all configuration, constructs the KanboardHandler bundle,
 * builds an MCP `McpServer`, and registers the tools. The stdio transport calls
 * it once at startup. The HTTP transport does not: it builds a handler per
 * request from the caller's credentials (`./http.ts`). Both use
 * {@link buildMcpServer}.
 *
 * Transport-agnostic: does NOT bind any transport. Only constructs and wires
 * objects — callers decide which transport to connect.
 *
 * ### Read-only mode
 * `KANBOARD_MCP_READ_ONLY=true` (the CLI's `--read-only` sets it) registers only
 * the tools annotated `readOnlyHint: true`. Any value other than `"true"`,
 * `"false"` or empty stops startup with a `ConfigError`, also in degraded mode:
 * a typo must never silently leave the write tools on.
 *
 * ### Lazy credential validation (degraded mode)
 * `bootstrap()` NO LONGER refuses to start when credentials are missing. The
 * MCP `tools/list` response is STATIC (tool name / description / inputSchema
 * need no credentials), so registries / inspectors that enumerate a server by
 * RUNNING it WITHOUT the operator's secrets must still see every tool. When
 * `loadEnv()` throws a `ConfigError`, `bootstrap()` enters DEGRADED mode: it
 * builds a {@link createDegradedBundle | degraded bundle} (every method throws
 * the original `ConfigError`), registers all tools as normal, and returns with
 * `parsedEnv: null` and `configError` set. Tool LISTING works; tool EXECUTION
 * fails loudly with a clear `CONFIG_ERROR` until the environment is fixed.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Logger } from "pino";
import { loadEnv, type ParsedEnv } from "../config/env.js";
import { readEnvFlag } from "../config/http-env.js";
import { createHandler, createDegradedBundle, Pace, type HandlerBundle } from "../handler/index.js";
import { createLogger } from "../shared/logger.js";
import { ConfigError } from "../shared/errors.js";
import { KANBOARD_MCP_VERSION } from "../shared/constants.js";
import { registerTools, type RegisterToolsOptions, type ToolDeps } from "../tools/index.js";

/** Server name reported in the MCP `initialize` result and by the HTTP health endpoint. */
export const SERVER_NAME = "kanboard-mcp";

/** What the stdio server tells the agent in the `initialize` result. Not over HTTP, which has no pace. */
const STDIO_INSTRUCTIONS =
  "Make few calls at the same time: read one thing after another, and use create_tasks_batch " +
  "for several tasks. After several errors in a row, stop and tell the user instead of trying " +
  "on: the server that runs Kanboard can lock out the user's whole network. RATE_LIMITED means " +
  "that a request was not sent; wait as long as it says.";

// ---------------------------------------------------------------------------
// BootstrapResult
// ---------------------------------------------------------------------------

/**
 * All wired objects returned by `bootstrap()`.
 *
 * Transports destructure this to get the server (for `connect()`) and the
 * logger/parsedEnv (for the startup banner and process lifecycle).
 */
export interface BootstrapResult {
  /** Configured MCP server with the Kanboard tools registered. Ready to connect. */
  server: McpServer;
  /**
   * Handler layer bundle: apiClient + handler + resolvers.
   *
   * In DEGRADED mode (see {@link configError}) this is a degraded bundle whose
   * every method throws the original `ConfigError` when invoked.
   */
  bundle: HandlerBundle;
  /** Pino logger instance writing JSON to stderr. */
  logger: Logger;
  /**
   * Fully validated env including KanboardConfig fields + logLevel — or `null`
   * when the server started in DEGRADED mode (credentials missing / invalid).
   * Callers MUST guard for `null` before reading fields like `url` / `mode`.
   */
  parsedEnv: ParsedEnv | null;
  /**
   * The `ConfigError` raised by `loadEnv()` when the server started in DEGRADED
   * mode, or `null` on the normal (fully credentialed) path. When non-null,
   * {@link parsedEnv} is `null` and every {@link bundle} method throws this error.
   */
  configError: ConfigError | null;
  /** Whether only the read tools are registered (`KANBOARD_MCP_READ_ONLY=true`). */
  readOnly: boolean;
  /** The pace of all requests to Kanboard; `null` in DEGRADED mode, which sends none. */
  pace: Pace | null;
}

// ---------------------------------------------------------------------------
// buildMcpServer
// ---------------------------------------------------------------------------

/**
 * Create an MCP server with the tools registered.
 *
 * @param deps - Tool dependencies (handler, resolvers, logger, localConfig).
 * @param version - Version reported in the `initialize` result.
 * @param opts - Which tools to register; the HTTP transport passes
 *   `{ localFiles: false, readOnly }`. Omitted: every tool.
 * @param instructions - Text for the agent in the `initialize` result. Omitted: none.
 * @returns A configured `McpServer` ready to be connected to a transport.
 * @throws {Error} when a tool cannot be registered (e.g. no annotations).
 */
export function buildMcpServer(
  deps: ToolDeps,
  version: string,
  opts?: RegisterToolsOptions,
  instructions?: string,
): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version },
    instructions === undefined ? {} : { instructions },
  );
  registerTools(server, deps, opts);
  return server;
}

// ---------------------------------------------------------------------------
// bootstrap
// ---------------------------------------------------------------------------

/**
 * Load configuration, build the handler bundle, create an `McpServer`, and
 * register the Kanboard tools (all of them, or only the read tools in read-only mode).
 *
 * Order of operations (normal path):
 * 0. `KANBOARD_MCP_READ_ONLY` — read first; an invalid value throws `ConfigError`.
 * 1. `loadEnv(env)` — validates env vars, throws `ConfigError` on failure.
 * 2. `createLogger(...)` — creates pino logger writing to stderr.
 * 3. `createHandler(parsedEnv, { logger, pace })` — wires ApiClient + KanboardHandler
 *    + Resolvers. The KanboardConfig portion is projected from ParsedEnv.
 * 4-5. `buildMcpServer(deps, version, { readOnly })` — creates the MCP server
 *    and mounts the tools on it.
 * 6. Returns `{ server, bundle, logger, parsedEnv, configError: null, readOnly, pace }`.
 *
 * Degraded path: when step 1 throws a `ConfigError` (missing / invalid creds),
 * `bootstrap()` does NOT propagate it. Instead it emits a prominent stderr
 * WARNING, builds a degraded bundle (every method throws the `ConfigError`),
 * registers all tools so `tools/list` still works, and returns with
 * `parsedEnv: null` and `configError` set. This keeps the server LISTABLE for
 * registries / inspectors that run it without the operator's secrets while
 * still failing every tool CALL with a clear, actionable error.
 *
 * Any error from `loadEnv()` that is NOT a `ConfigError` is genuinely
 * unexpected and is re-thrown so the process still fails loudly.
 *
 * This function is synchronous. getMe() runs eagerly in the background inside
 * `createHandler` but is NOT awaited here (eager-but-non-fatal contract from
 * design §1a). In degraded mode no `getMe()` fires at all.
 *
 * @param env - Process environment object (defaults to `process.env`).
 * @returns Fully wired {@link BootstrapResult}. Never throws `ConfigError` for
 *   missing / invalid credentials — that is deferred to tool-call time.
 * @throws {ConfigError} when `KANBOARD_MCP_READ_ONLY` is not `"true"`/`"false"`.
 * @throws Any non-`ConfigError` thrown by `loadEnv()` (genuinely unexpected).
 *
 * @example
 * ```ts
 * // In a custom transport — call once at startup.
 * const { server, parsedEnv, logger } = bootstrap();
 * const transport = new StdioServerTransport();
 * await server.connect(transport);
 * ```
 */
export function bootstrap(env: NodeJS.ProcessEnv = process.env): BootstrapResult {
  // 0. Read-only mode. Not a credential: an invalid value stops startup instead
  //    of degrading, so that a typo never leaves the write tools registered.
  const readOnly = readEnvFlag(env, "KANBOARD_MCP_READ_ONLY");

  // 1. Load and validate env vars. On a ConfigError (missing / invalid creds)
  //    we fall through to DEGRADED mode instead of refusing to start, so that
  //    `initialize` and `tools/list` keep working for credential-less callers.
  let parsedEnv: ParsedEnv;
  try {
    parsedEnv = loadEnv(env);
  } catch (err: unknown) {
    if (err instanceof ConfigError) {
      return bootstrapDegraded(err, readOnly);
    }
    // Genuinely unexpected — must still fail loudly.
    throw err;
  }

  // 2. Create Pino logger (JSON to stderr, level from env).
  const logger = createLogger({ level: parsedEnv.logLevel, mode: parsedEnv.mode });

  // 3. Project ParsedEnv → KanboardConfig and create the handler bundle.
  //    logLevel is NOT passed to createHandler — it belongs to the transport layer.
  const pace = new Pace(logger);
  const bundle = createHandler(
    {
      url: parsedEnv.url,
      apiToken: parsedEnv.apiToken,
      mode: parsedEnv.mode,
      username: parsedEnv.username,
      timeoutMs: parsedEnv.timeoutMs,
    },
    { logger, pace },
  );

  // 4-5. Build the McpServer with server identity and register the tools.
  const server = buildMcpServer(
    { handler: bundle.handler, resolvers: bundle.resolvers, logger },
    KANBOARD_MCP_VERSION,
    { readOnly },
    STDIO_INSTRUCTIONS,
  );

  // 6. Return the fully wired bundle.
  return { server, bundle, logger, parsedEnv, configError: null, readOnly, pace };
}

// ---------------------------------------------------------------------------
// bootstrapDegraded — credentials missing / invalid
// ---------------------------------------------------------------------------

/**
 * Build a fully tool-registered `McpServer` in DEGRADED mode after `loadEnv()`
 * raised the given `ConfigError`.
 *
 * Same wiring as the normal path EXCEPT the handler bundle is a degraded bundle
 * (every method throws `configError`) and no real network client is built. A
 * single prominent stderr WARNING tells human operators the server is running
 * WITHOUT valid credentials: `tools/list` works, but every tool CALL will fail
 * until the environment is fixed.
 *
 * @param configError - The `ConfigError` produced by `loadEnv()`.
 * @param readOnly - Register only the read tools.
 * @returns A {@link BootstrapResult} with `parsedEnv: null` and `configError` set.
 */
function bootstrapDegraded(configError: ConfigError, readOnly: boolean): BootstrapResult {
  // No parsedEnv → fall back to a default-level logger (info). `mode` is unknown.
  const logger = createLogger({ level: "info" });

  // ONE prominent operator-facing warning. The error NAME/MESSAGE are safe to
  // log — env.ts guarantees the token VALUE is never present in the message.
  logger.warn(
    { err: { name: configError.name } },
    `kanboard-mcp started WITHOUT valid credentials — running in DEGRADED mode. ` +
      `Tools are LISTABLE (tools/list works) but every tool CALL will fail until ` +
      `the environment is fixed. Cause: ${configError.message}`,
  );

  // Degraded bundle: every method throws the ConfigError on invocation.
  const bundle = createDegradedBundle(configError);

  // Build the server and register the tools — IDENTICAL to the normal path so
  // tools/list returns the full, static tool surface.
  const server = buildMcpServer(
    { handler: bundle.handler, resolvers: bundle.resolvers, logger },
    KANBOARD_MCP_VERSION,
    { readOnly },
    STDIO_INSTRUCTIONS,
  );

  return { server, bundle, logger, parsedEnv: null, configError, readOnly, pace: null };
}
