/**
 * CLI dispatcher: picks the transport and starts the MCP server over it.
 *
 * Arguments:
 *   --transport <stdio|http>   (also --transport=<stdio|http>) Overrides
 *                              KANBOARD_MCP_TRANSPORT. Default: stdio.
 *   --read-only                Register only the read tools. Same as
 *                              KANBOARD_MCP_READ_ONLY=true, and wins over it.
 *
 * An invalid transport value is an error (exit 1). An unknown argument is an
 * error for the HTTP transport: a mistyped option must never start a network
 * server other than the one that was asked for, nor one with its write tools
 * on. For stdio an unknown argument is only reported on stderr and ignored, as
 * in 0.3.6, so no existing local client configuration stops working.
 *
 * Kept apart from `../index.ts` so that it can be tested without starting a
 * server on import. Output goes to stderr only: in stdio mode stdout is the MCP
 * channel.
 */

import { ConfigError } from "../shared/errors.js";
import { runHttp } from "./http.js";
import { runStdio } from "./stdio.js";

/** The transports the MCP server can be started over. */
const TRANSPORTS = ["stdio", "http"] as const;
type TransportName = (typeof TRANSPORTS)[number];

/** Starts the server over one transport and resolves when it has stopped. */
export type Runner = (env: NodeJS.ProcessEnv) => Promise<void>;

/** One runner per transport; tests inject their own. */
export type Runners = Record<TransportName, Runner>;

const DEFAULT_RUNNERS: Runners = { stdio: runStdio, http: runHttp };

const PREFIX = "[kanboard-mcp]";

function isTransport(value: string): value is TransportName {
  return (TRANSPORTS as readonly string[]).includes(value);
}

type Parsed =
  | { ok: true; transport: TransportName; env: NodeJS.ProcessEnv; ignored: readonly string[] }
  | { ok: false; message: string };

/**
 * Resolve the transport and the environment to start it with.
 *
 * `--read-only` is passed on as `KANBOARD_MCP_READ_ONLY=true` in a copy of
 * `env`, so both transports read the setting the same way; without the flag
 * `env` is passed on unchanged.
 */
function parseArgs(args: readonly string[], env: NodeJS.ProcessEnv): Parsed {
  let flagTransport: string | undefined;
  let readOnly = false;
  const unknown: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--read-only") {
      readOnly = true;
      continue;
    }
    if (arg === "--transport") {
      const value = args[i + 1];
      if (value === undefined || value.startsWith("-")) {
        return { ok: false, message: "--transport requires a value: stdio or http." };
      }
      flagTransport = value;
      i++;
      continue;
    }
    if (arg.startsWith("--transport=")) {
      flagTransport = arg.slice("--transport=".length);
      continue;
    }
    unknown.push(arg);
  }

  let transport: TransportName = "stdio";
  if (flagTransport !== undefined) {
    if (!isTransport(flagTransport)) {
      return {
        ok: false,
        message: `--transport must be "stdio" or "http", not ${JSON.stringify(flagTransport)}.`,
      };
    }
    transport = flagTransport;
  } else {
    const fromEnv = env["KANBOARD_MCP_TRANSPORT"];
    if (fromEnv !== undefined && fromEnv !== "") {
      // Never fall back to another transport than the one that was asked for.
      if (!isTransport(fromEnv)) {
        return {
          ok: false,
          message: `KANBOARD_MCP_TRANSPORT must be "stdio" or "http", not ${JSON.stringify(fromEnv)}.`,
        };
      }
      transport = fromEnv;
    }
  }

  const firstUnknown = unknown[0];
  if (transport === "http" && firstUnknown !== undefined) {
    return {
      ok: false,
      message: `Unknown argument: ${JSON.stringify(firstUnknown)}. Valid: --transport <stdio|http>, --read-only.`,
    };
  }

  return {
    ok: true,
    transport,
    env: readOnly ? { ...env, KANBOARD_MCP_READ_ONLY: "true" } : env,
    ignored: unknown,
  };
}

/**
 * Parse the arguments, start the chosen transport and block until it stops.
 *
 * A usage error or a failed start is printed to stderr as
 * `[kanboard-mcp] <message>` / `[kanboard-mcp] fatal: <message>`. A
 * `ConfigError` is printed without its stack (its message names the variable,
 * never a credential); any other error with it.
 *
 * @param args - The command-line arguments (`process.argv.slice(2)`).
 * @param env - Process environment object (defaults to `process.env`).
 * @param runners - The transports' entry points (tests inject their own).
 * @returns 0 when the server stopped normally, 1 on a usage error or when it
 *   failed to start or run.
 */
export async function main(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  runners: Runners = DEFAULT_RUNNERS,
): Promise<number> {
  const parsed = parseArgs(args, env);
  if (!parsed.ok) {
    console.error(`${PREFIX} ${parsed.message}`);
    return 1;
  }
  for (const arg of parsed.ignored) {
    console.error(`${PREFIX} Ignoring unknown argument: ${JSON.stringify(arg)}.`);
  }

  try {
    await runners[parsed.transport](parsed.env);
    return 0;
  } catch (err: unknown) {
    // The Pino logger may not exist if loading the environment failed:
    // console.error (stderr) is the death-rattle.
    console.error(`${PREFIX} fatal: ${err instanceof Error ? err.message : String(err)}`);
    if (err instanceof Error && !(err instanceof ConfigError) && err.stack !== undefined) {
      console.error(err.stack);
    }
    return 1;
  }
}
