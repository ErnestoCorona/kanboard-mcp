/**
 * Environment variable loader for the HTTP transport.
 *
 * Unlike the stdio loader (`./env.ts`) it does not read `KANBOARD_USERNAME`,
 * `KANBOARD_API_TOKEN` or `KANBOARD_AUTH_MODE`: over HTTP every request carries
 * its own credentials, and the server must never act with credentials of its
 * own. `KANBOARD_URL` stays required and is fixed for every caller.
 *
 * Security contract: no error message repeats the value of `KANBOARD_URL` (an
 * operator may have put credentials in it by mistake), and the stdio
 * credentials are neither validated nor returned.
 *
 * Delegation ("on behalf of", spec S27): off unless
 * `KANBOARD_MCP_HTTP_DELEGATION=true`, and then only for the service accounts
 * named in `KANBOARD_MCP_HTTP_DELEGATE_USERS`. The start fails when it is on
 * without any account, and when the list names the application API user.
 */

import { z } from "zod";
import { ConfigError } from "../shared/errors.js";
import { DEFAULT_TIMEOUT_MS, JSONRPC_USERNAME_APP_MODE } from "../shared/constants.js";
import { PINO_LEVELS, type PinoLevel } from "./env.js";

/** Default bind address: loopback only. A container sets `0.0.0.0` explicitly. */
export const DEFAULT_HTTP_HOST = "127.0.0.1";

/**
 * Default TCP port of the HTTP transport. doku-mcp uses 3000; both may run on
 * the same host.
 */
export const DEFAULT_HTTP_PORT = 3001;

/**
 * Longest time, in seconds, the projects a person may see are remembered in
 * delegated mode (spec S35), and the default. The variable can only lower it.
 */
export const MAX_DELEGATION_CACHE_SECONDS = 60;

/**
 * Default of `KANBOARD_MCP_HTTP_MAX_IN_FLIGHT`: how many requests to `/mcp`
 * are in flight at the same time before one more is answered `503`. What a
 * request in flight can hold is measured, and stated with the limits of the
 * transport (`HttpLimits` in `../transports/http-shared.ts`): with 32 the
 * costliest requests found stay below 200 MiB of heap, to which the answers
 * of Kanboard add (`DEFAULT_HTTP_UPSTREAM_BUDGET_MB`).
 */
export const DEFAULT_HTTP_MAX_IN_FLIGHT = 32;

/**
 * Most that `KANBOARD_MCP_HTTP_MAX_IN_FLIGHT` accepts: the number of
 * connections the server keeps open at the same time (one request is in
 * flight per connection, so more could never be reached).
 */
export const MAX_HTTP_MAX_IN_FLIGHT = 256;

/**
 * Default of `KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB`: how many MiB of Kanboard
 * answers all requests in flight may hold together. One answer may take a
 * quarter of it (6 MiB). What a byte of an answer costs on the heap is
 * measured, and stated with the limits of the transport (`HttpLimits` in
 * `../transports/http-shared.ts`): up to 6.1 MiB of heap per MiB of answer.
 * With 32 MiB, and 32 requests in flight that hold the costliest bodies at the
 * same time, the costliest answers found took 355 MiB of a 512 MB heap (69%);
 * with 64 MiB a milder case ended the server. Hence 24 MiB.
 */
export const DEFAULT_HTTP_UPSTREAM_BUDGET_MB = 24;

/**
 * Least that `KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB` accepts: one answer may
 * then have 2 MiB, which a list of a few thousand tasks already needs.
 */
export const MIN_HTTP_UPSTREAM_BUDGET_MB = 8;

/** Most that `KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB` accepts: 4 GiB. */
export const MAX_HTTP_UPSTREAM_BUDGET_MB = 4096;

/**
 * Default of `KANBOARD_MCP_ALL_PROJECTS_MAX`: the most projects one search
 * over all of a caller's projects covers (`search_tasks` with `all_projects`,
 * `list_my_tasks` without a project). Each project is one `searchTasks` item
 * of one JSON-RPC batch, and its answer is ONE answer of Kanboard, so it has
 * to fit the cap of one answer (a quarter of
 * `KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB`). 36 projects were the need (L44).
 */
export const DEFAULT_ALL_PROJECTS_MAX = 50;

/** Most that `KANBOARD_MCP_ALL_PROJECTS_MAX` accepts. */
export const MAX_ALL_PROJECTS_MAX = 200;

/**
 * Optional variables where an empty string means "not set". A compose file
 * that forwards `${VAR:-}` produces exactly that, and it must not stop the
 * server from starting.
 */
const EMPTY_MEANS_UNSET = [
  "LOG_LEVEL",
  "KANBOARD_TIMEOUT_MS",
  "KANBOARD_MCP_HTTP_HOST",
  "KANBOARD_MCP_HTTP_PORT",
  "KANBOARD_MCP_HTTP_ALLOWED_ORIGINS",
  "KANBOARD_MCP_HTTP_ALLOW_APP_MODE",
  "KANBOARD_MCP_READ_ONLY",
  "KANBOARD_MCP_HTTP_DELEGATION",
  "KANBOARD_MCP_HTTP_DELEGATE_USERS",
  "KANBOARD_MCP_HTTP_DELEGATION_CACHE_SECONDS",
  "KANBOARD_MCP_HTTP_MAX_IN_FLIGHT",
  "KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB",
  "KANBOARD_MCP_ALL_PROJECTS_MAX",
] as const;

const MAX_IN_FLIGHT_MESSAGE =
  "KANBOARD_MCP_HTTP_MAX_IN_FLIGHT must be an integer between 1 and " +
  `${String(MAX_HTTP_MAX_IN_FLIGHT)} (requests to /mcp in flight at the same time; default ` +
  `${String(DEFAULT_HTTP_MAX_IN_FLIGHT)})`;

const UPSTREAM_BUDGET_MESSAGE =
  "KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB must be an integer between " +
  `${String(MIN_HTTP_UPSTREAM_BUDGET_MB)} and ${String(MAX_HTTP_UPSTREAM_BUDGET_MB)} (MiB of Kanboard answers ` +
  `all requests in flight may hold together; default ${String(DEFAULT_HTTP_UPSTREAM_BUDGET_MB)})`;

const ALL_PROJECTS_MAX_MESSAGE =
  `KANBOARD_MCP_ALL_PROJECTS_MAX must be an integer between 1 and ${String(MAX_ALL_PROJECTS_MAX)} ` +
  `(most projects one search over all of a caller's projects covers; default ${String(DEFAULT_ALL_PROJECTS_MAX)})`;

const CACHE_SECONDS_MESSAGE =
  "KANBOARD_MCP_HTTP_DELEGATION_CACHE_SECONDS must be an integer between 0 and " +
  `${String(MAX_DELEGATION_CACHE_SECONDS)} (seconds; 0 turns the cache off)`;

const PORT_MESSAGE = "KANBOARD_MCP_HTTP_PORT must be an integer between 1 and 65535";

const URL_REQUIRED_MESSAGE = "KANBOARD_URL is required (the base URL of your Kanboard instance)";

const URL_MESSAGE =
  "KANBOARD_URL must be the base URL of your Kanboard instance: http or https, without " +
  "credentials, query or fragment (e.g. https://pm.example.com). The value is not repeated here.";

/** `scheme://host[:port]` with an http or https scheme, exactly as browsers send it. */
function isOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.origin === value;
  } catch {
    return false;
  }
}

/**
 * An http(s) URL without credentials, query or fragment; a path prefix is
 * allowed. The text is checked for `?` and `#` as well, because an empty query
 * or fragment (`https://x/?`) parses to none. Credentials are refused because
 * `fetch` cannot send a request to such a URL, and because over HTTP the
 * credentials come with each request.
 */
function isBaseUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.username === "" &&
      url.password === "" &&
      url.search === "" &&
      url.hash === "" &&
      !value.includes("?") &&
      !value.includes("#")
    );
  } catch {
    return false;
  }
}

/** A boolean variable: exactly `"true"` or `"false"`; unset means `false`. */
function flagSchema(name: string) {
  return z
    .enum(["true", "false"], {
      errorMap: () => ({ message: `${name} must be "true" or "false"` }),
    })
    .optional()
    .transform((v) => v === "true");
}

const HttpEnvSchema = z.object({
  KANBOARD_URL: z
    .string({ required_error: URL_REQUIRED_MESSAGE })
    .transform((v) => v.trim())
    .superRefine((v, ctx) => {
      // One issue per variable; the value itself is never part of the message.
      if (v === "") ctx.addIssue({ code: z.ZodIssueCode.custom, message: URL_REQUIRED_MESSAGE });
      else if (!isBaseUrl(v)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: URL_MESSAGE });
    })
    .transform((v) => v.replace(/\/+$/, "")),

  LOG_LEVEL: z
    .enum(PINO_LEVELS, {
      errorMap: () => ({
        message: `LOG_LEVEL must be one of ${PINO_LEVELS.map((l) => `"${l}"`).join(", ")}`,
      }),
    })
    .default("info"),

  // Same default and validation as the stdio loader.
  KANBOARD_TIMEOUT_MS: z
    .string()
    .optional()
    .transform((v) =>
      v === undefined || v.trim() === "" ? DEFAULT_TIMEOUT_MS : Number(v.trim()),
    )
    .refine((v) => Number.isInteger(v) && v > 0, {
      message: "KANBOARD_TIMEOUT_MS must be a positive integer (milliseconds), e.g. 15000",
    }),

  KANBOARD_MCP_HTTP_HOST: z.string().default(DEFAULT_HTTP_HOST),

  KANBOARD_MCP_HTTP_PORT: z
    .string()
    .regex(/^[0-9]{1,5}$/, PORT_MESSAGE)
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : DEFAULT_HTTP_PORT))
    .pipe(z.number().int().min(1, PORT_MESSAGE).max(65535, PORT_MESSAGE)),

  KANBOARD_MCP_HTTP_ALLOWED_ORIGINS: z
    .string()
    .optional()
    .transform((v) =>
      (v ?? "")
        .split(",")
        .map((origin) => origin.trim())
        .filter((origin) => origin !== ""),
    )
    .pipe(
      z.array(
        z.string().refine(isOrigin, (origin) => ({
          message:
            `KANBOARD_MCP_HTTP_ALLOWED_ORIGINS: "${origin}" is not an origin. ` +
            'Use scheme://host[:port] in lower case, without path or trailing slash, e.g. "https://app.example.com"',
        })),
      ),
    ),

  KANBOARD_MCP_HTTP_ALLOW_APP_MODE: flagSchema("KANBOARD_MCP_HTTP_ALLOW_APP_MODE"),

  KANBOARD_MCP_READ_ONLY: flagSchema("KANBOARD_MCP_READ_ONLY"),

  KANBOARD_MCP_HTTP_DELEGATION: flagSchema("KANBOARD_MCP_HTTP_DELEGATION"),

  // Kanboard usernames as they are written: trimmed, never lower-cased or otherwise normalised.
  // That two entries, or an entry and `jsonrpc`, differ only in their spelling is checked at
  // start by `checkDelegation` in `../transports/http.ts`.
  KANBOARD_MCP_HTTP_DELEGATE_USERS: z
    .string()
    .optional()
    .transform((v) =>
      (v ?? "")
        .split(",")
        .map((name) => name.trim())
        .filter((name) => name !== ""),
    ),

  KANBOARD_MCP_HTTP_DELEGATION_CACHE_SECONDS: z
    .string()
    .regex(/^[0-9]{1,2}$/, CACHE_SECONDS_MESSAGE)
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : MAX_DELEGATION_CACHE_SECONDS))
    .pipe(z.number().int().min(0, CACHE_SECONDS_MESSAGE).max(MAX_DELEGATION_CACHE_SECONDS, CACHE_SECONDS_MESSAGE)),

  // A number as it is written, without sign, blanks or leading zeros: `05` is a typo, not five.
  KANBOARD_MCP_HTTP_MAX_IN_FLIGHT: z
    .string()
    .regex(/^[1-9][0-9]{0,2}$/, MAX_IN_FLIGHT_MESSAGE)
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : DEFAULT_HTTP_MAX_IN_FLIGHT))
    .pipe(z.number().int().min(1, MAX_IN_FLIGHT_MESSAGE).max(MAX_HTTP_MAX_IN_FLIGHT, MAX_IN_FLIGHT_MESSAGE)),

  KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB: z
    .string()
    .regex(/^[1-9][0-9]*$/, UPSTREAM_BUDGET_MESSAGE)
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : DEFAULT_HTTP_UPSTREAM_BUDGET_MB))
    .pipe(
      z
        .number()
        .int()
        .min(MIN_HTTP_UPSTREAM_BUDGET_MB, UPSTREAM_BUDGET_MESSAGE)
        .max(MAX_HTTP_UPSTREAM_BUDGET_MB, UPSTREAM_BUDGET_MESSAGE),
    ),

  KANBOARD_MCP_ALL_PROJECTS_MAX: z
    .string()
    .regex(/^[1-9][0-9]*$/, ALL_PROJECTS_MAX_MESSAGE)
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : DEFAULT_ALL_PROJECTS_MAX))
    .pipe(z.number().int().min(1, ALL_PROJECTS_MAX_MESSAGE).max(MAX_ALL_PROJECTS_MAX, ALL_PROJECTS_MAX_MESSAGE)),
});

/**
 * What only several variables together can get wrong: the delegation flag and
 * its list of accounts. One line per failing variable, as the schema reports.
 */
function delegationIssues(config: HttpEnvConfig): string[] {
  const issues: string[] = [];
  if (config.KANBOARD_MCP_HTTP_DELEGATE_USERS.includes(JSONRPC_USERNAME_APP_MODE)) {
    issues.push(
      `  • KANBOARD_MCP_HTTP_DELEGATE_USERS: must not contain "${JSONRPC_USERNAME_APP_MODE}": the ` +
        "application API user acts with administrator rights and can never delegate",
    );
  } else if (config.KANBOARD_MCP_HTTP_DELEGATION && config.KANBOARD_MCP_HTTP_DELEGATE_USERS.length === 0) {
    issues.push(
      "  • KANBOARD_MCP_HTTP_DELEGATE_USERS: is required when KANBOARD_MCP_HTTP_DELEGATION is " +
        '"true": name the Kanboard usernames of the service accounts that may delegate, separated by commas',
    );
  }
  return issues;
}

/** Validated configuration of the HTTP transport. */
export interface HttpEnvConfig {
  /** Kanboard base URL every request is sent to, without trailing slash. */
  KANBOARD_URL: string;
  /** Pino log level. */
  LOG_LEVEL: PinoLevel;
  /** Timeout of each Kanboard call in milliseconds. */
  KANBOARD_TIMEOUT_MS: number;
  /** Address the server binds to. */
  KANBOARD_MCP_HTTP_HOST: string;
  /** TCP port the server listens on (1–65535). */
  KANBOARD_MCP_HTTP_PORT: number;
  /**
   * `Origin` values that are not refused on `/mcp`; empty refuses every request
   * with an `Origin` header. It only lifts that refusal: the server sends no
   * CORS headers.
   */
  KANBOARD_MCP_HTTP_ALLOWED_ORIGINS: string[];
  /**
   * Whether a request may authenticate as Kanboard's application API user
   * (`jsonrpc`), which acts with administrator rights. Default `false`.
   */
  KANBOARD_MCP_HTTP_ALLOW_APP_MODE: boolean;
  /** Register only the tools that read (`readOnlyHint: true`). Default `false`. */
  KANBOARD_MCP_READ_ONLY: boolean;
  /**
   * Whether a listed service account may send requests on behalf of another
   * Kanboard user (header `X-Kanboard-On-Behalf-Of-User-Id`). Default `false`.
   */
  KANBOARD_MCP_HTTP_DELEGATION: boolean;
  /**
   * Kanboard usernames of the service accounts that may delegate. A name is
   * matched exactly (case-sensitive): only the spelling listed here is a
   * delegate. Any other spelling with the same fold (another case, accents,
   * trailing blanks) is not taken for a different account either: it is
   * refused (`admit` and `foldUsername` in `../transports/http-shared.ts`).
   * Never contains `jsonrpc`; not empty when delegation is on.
   */
  KANBOARD_MCP_HTTP_DELEGATE_USERS: string[];
  /**
   * For how many seconds the projects a person may see are remembered in
   * delegated mode: 0 (never) to 60 (the default and the most).
   */
  KANBOARD_MCP_HTTP_DELEGATION_CACHE_SECONDS: number;
  /**
   * How many requests to `/mcp` may be in flight at the same time: 1 to 256,
   * default 32. One more is answered `503` with `Retry-After`, its body
   * unparsed. It is what bounds the memory of the server: heap in use is at
   * most about this number times what one request can hold, plus the idle
   * server (see `HttpLimits` in `../transports/http-shared.ts` for the
   * measured numbers).
   */
  KANBOARD_MCP_HTTP_MAX_IN_FLIGHT: number;
  /**
   * How many MiB of Kanboard answers all requests in flight may hold
   * together: 8 to 4096, default 24. One answer may have a quarter of it; a
   * larger one, and one there is no room for, fails its tool call with an
   * `UPSTREAM_ERROR`. It is the second number the memory of the server scales
   * with (see `HttpLimits` in `../transports/http-shared.ts`).
   */
  KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB: number;
  /**
   * The most projects one search over all of a caller's projects covers:
   * `search_tasks` with `all_projects: true`, and `list_my_tasks` without a
   * project. 1 to 200, default 50. A caller with more projects gets a
   * `VALIDATION_ERROR` that names this variable and both numbers, before any
   * project is searched. In delegated mode the projects counted are those the
   * person shares with the service account.
   */
  KANBOARD_MCP_ALL_PROJECTS_MAX: number;
}

/** A copy of `env` in which every variable of `names` that is empty is left out. */
function withoutEmpty(env: NodeJS.ProcessEnv, names: readonly string[]): Record<string, string | undefined> {
  const input: Record<string, string | undefined> = { ...env };
  for (const key of names) {
    if (input[key] === "") Reflect.deleteProperty(input, key);
  }
  return input;
}

/**
 * Read and validate the environment variables of the HTTP transport.
 *
 * Required: `KANBOARD_URL` (http or https, no credentials, query or fragment;
 * trailing slashes are stripped).
 *
 * Optional: `KANBOARD_MCP_HTTP_HOST` (default `127.0.0.1`),
 * `KANBOARD_MCP_HTTP_PORT` (default `3001`), `KANBOARD_MCP_HTTP_ALLOWED_ORIGINS`
 * (comma-separated, default none), `KANBOARD_MCP_HTTP_ALLOW_APP_MODE` and
 * `KANBOARD_MCP_READ_ONLY` (`"true"` or `"false"`, default false),
 * `KANBOARD_TIMEOUT_MS` (default 15000), `LOG_LEVEL` (default info),
 * `KANBOARD_MCP_HTTP_DELEGATION` (`"true"` or `"false"`, default false),
 * `KANBOARD_MCP_HTTP_DELEGATE_USERS` (comma-separated usernames, default none;
 * required when delegation is on, and never `jsonrpc`),
 * `KANBOARD_MCP_HTTP_DELEGATION_CACHE_SECONDS` (0 to 60, default 60),
 * `KANBOARD_MCP_HTTP_MAX_IN_FLIGHT` (1 to 256, default 32),
 * `KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB` (8 to 4096, default 24),
 * `KANBOARD_MCP_ALL_PROJECTS_MAX` (1 to 200, default 50). An empty
 * optional variable counts as not set.
 *
 * `KANBOARD_USERNAME`, `KANBOARD_API_TOKEN` and `KANBOARD_AUTH_MODE` are
 * neither required nor read.
 *
 * @param env - Process environment object (defaults to `process.env`).
 * @returns Validated and typed {@link HttpEnvConfig}.
 * @throws {ConfigError} listing every failing variable; never a credential.
 */
export function loadHttpEnv(env: NodeJS.ProcessEnv = process.env): HttpEnvConfig {
  const result = HttpEnvSchema.safeParse(withoutEmpty(env, EMPTY_MEANS_UNSET));

  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `  • ${String(i.path[0] ?? "unknown")}: ${i.message}`)
      .join("\n");
    throw new ConfigError(`Environment configuration is invalid:\n${issues}`);
  }

  const issues = delegationIssues(result.data);
  if (issues.length > 0) {
    throw new ConfigError(`Environment configuration is invalid:\n${issues.join("\n")}`);
  }

  return result.data;
}

/**
 * Read one boolean variable the way {@link loadHttpEnv} does: exactly `"true"`
 * enables it; unset, empty or `"false"` disables it; anything else is an error,
 * so that a typo never silently turns a protection off. The stdio transport
 * reads `KANBOARD_MCP_READ_ONLY` with it.
 *
 * @throws {ConfigError} naming the variable for any other value.
 */
export function readEnvFlag(env: NodeJS.ProcessEnv, name: string): boolean {
  const raw = env[name];
  const result = flagSchema(name).safeParse(raw === "" ? undefined : raw);
  if (!result.success) {
    throw new ConfigError(`${name} must be "true" or "false" (or unset).`);
  }
  return result.data;
}
