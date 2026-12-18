/**
 * The HTTP transport as its own process, for the tests that need one (a heap
 * limit, a signal, the environment): `src/index.ts --transport http` on a
 * loopback port.
 *
 * The server takes its port from the environment, so the port has to be chosen
 * before the process starts: one that was free a moment ago. Between that
 * moment and the moment the child binds it, anything else may take it; test
 * files run in parallel, and each of them opens servers on free ports. A child
 * that finds its port taken ends with `EADDRINUSE`; it is then started again
 * on another port. The child that is returned has logged that it listens, so
 * the port is its own.
 *
 * Not a test file itself (no `.test.ts`).
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";

/** What the server logs once it accepts connections. */
const LISTENING = "listening (http transport)";

/** A child is started at most this often; only a port that was taken meanwhile is a reason to start another. */
const MAX_STARTS = 5;

/** A child has this long to log that it listens. */
const START_TIMEOUT_MS = 20_000;

export interface HttpChild {
  /** The port the child listens on. */
  port: number;
  child: ChildProcess;
  /** Everything the child has written to stderr so far (its log). */
  stderr: () => string;
  /** Whether the child has ended. */
  exited: () => boolean;
}

/** A loopback port that was free a moment ago. */
export async function freePort(): Promise<number> {
  const probe = createServer();
  const port = await new Promise<number>((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      resolve((probe.address() as AddressInfo).port);
    });
  });
  await new Promise<void>((resolve) => {
    probe.close(() => {
      resolve();
    });
  });
  return port;
}

/**
 * Start the HTTP transport as a child process and wait until it listens.
 *
 * The child gets `PATH`, `HOME` and `TMPDIR` of this process, `env`, and
 * `KANBOARD_MCP_HTTP_PORT`; nothing else of the environment. The caller ends
 * it (`child.kill`).
 *
 * @param env - Variables of the server; `KANBOARD_URL` is required by it.
 * @param nodeArgs - Options of Node itself, e.g. `--max-old-space-size=512`.
 * @param pickPort - Chooses the port of each start; default {@link freePort}.
 * @throws {Error} when the child ends for another reason than a taken port,
 *   does not listen in time, or found its port taken on every start.
 */
export async function startHttpChild(
  env: Readonly<Record<string, string>>,
  nodeArgs: readonly string[] = [],
  pickPort: () => Promise<number> = freePort,
): Promise<HttpChild> {
  const entry = fileURLToPath(new URL("../../../src/index.ts", import.meta.url));
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

  for (let start = 1; start <= MAX_STARTS; start++) {
    const port = await pickPort();
    const child = spawn(process.execPath, [...nodeArgs, "--import", tsx, entry, "--transport", "http"], {
      env: {
        PATH: process.env["PATH"] ?? "",
        HOME: process.env["HOME"] ?? "",
        ...(process.env["TMPDIR"] === undefined ? {} : { TMPDIR: process.env["TMPDIR"] }),
        ...env,
        KANBOARD_MCP_HTTP_PORT: String(port),
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    // `closed` comes after `exited`, when everything the child wrote has been read.
    const state = { stderr: "", exited: false, closed: false };
    child.stderr.on("data", (chunk: Buffer) => {
      state.stderr += chunk.toString("utf8");
    });
    child.once("exit", () => {
      state.exited = true;
    });
    child.once("close", () => {
      state.closed = true;
    });

    const deadline = Date.now() + START_TIMEOUT_MS;
    while (!state.stderr.includes(LISTENING) && !state.closed && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (state.stderr.includes(LISTENING) && !state.exited) {
      return { port, child, stderr: () => state.stderr, exited: () => state.exited };
    }

    child.kill("SIGKILL");
    if (!(state.closed && state.stderr.includes("EADDRINUSE"))) {
      throw new Error(`the http server did not start on port ${String(port)}:\n${state.stderr}`);
    }
  }
  throw new Error(`the http server found its port taken on each of ${String(MAX_STARTS)} starts`);
}
