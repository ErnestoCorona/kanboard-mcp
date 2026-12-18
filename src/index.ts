/**
 * CLI entry point for kanboard-mcp.
 *
 * Starts the MCP server over stdio (default) or HTTP (`--transport http` or
 * `KANBOARD_MCP_TRANSPORT=http`); `--read-only` registers only the read tools.
 * The argument handling lives in `./transports/main.ts`.
 *
 * On a usage error or a failed start the process exits non-zero after the
 * message is printed to stderr. A server that stopped normally is not forced
 * to exit: in stdio mode pending stdout writes (MCP frames) must not be cut.
 *
 * Stdout is reserved for MCP JSON-RPC frames — never written here.
 */

import { main } from "./transports/main.js";

main(process.argv.slice(2)).then(
  (code) => {
    if (code !== 0) process.exit(code);
  },
  (err: unknown) => {
    // main() reports its own errors; this only catches a bug in it.
    console.error("[kanboard-mcp] fatal:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  },
);
