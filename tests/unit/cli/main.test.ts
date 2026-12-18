/**
 * Tests for the CLI entry: transport selection (`--transport`,
 * `KANBOARD_MCP_TRANSPORT`), `--read-only`, and how a failed start is reported.
 *
 * `main` is tested with injected runners; a few cases run the real entry point
 * (`src/index.ts` through tsx) in a child process to pin exit codes and stderr.
 * The child gets a minimal environment, never the developer's.
 */

import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from "vitest";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { ConfigError } from "../../../src/shared/errors.js";
import { main, type Runners } from "../../../src/transports/main.js";

const SECRET = "cli-test-token-never-print-0123456789";

let stderr: MockInstance<(...args: unknown[]) => void>;

function printed(): string {
  return stderr.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
}

function fakeRunners(): Runners & {
  stdio: ReturnType<typeof vi.fn>;
  http: ReturnType<typeof vi.fn>;
} {
  return {
    stdio: vi.fn(() => Promise.resolve()),
    http: vi.fn(() => Promise.resolve()),
  };
}

beforeEach(() => {
  stderr = vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Transport selection
// ---------------------------------------------------------------------------

describe("main — transport selection", () => {
  it("starts stdio by default, with the environment unchanged", async () => {
    const runners = fakeRunners();
    const env = { KANBOARD_URL: "https://kanboard.example.com" };

    const code = await main([], env, runners);

    expect(code).toBe(0);
    expect(runners.stdio).toHaveBeenCalledOnce();
    expect(runners.stdio).toHaveBeenCalledWith(env);
    expect(runners.http).not.toHaveBeenCalled();
  });

  it.each([
    [["--transport", "http"], {}, "http"],
    [["--transport=http"], {}, "http"],
    [["--transport", "stdio"], {}, "stdio"],
    [[], { KANBOARD_MCP_TRANSPORT: "http" }, "http"],
    [[], { KANBOARD_MCP_TRANSPORT: "stdio" }, "stdio"],
    [[], { KANBOARD_MCP_TRANSPORT: "" }, "stdio"],
    [["--transport", "stdio"], { KANBOARD_MCP_TRANSPORT: "http" }, "stdio"],
    [["--transport", "http"], { KANBOARD_MCP_TRANSPORT: "stdio" }, "http"],
  ] as [string[], NodeJS.ProcessEnv, "stdio" | "http"][])(
    "args %j with env %j start %s (the flag wins over the variable)",
    async (args, env, expected) => {
      const runners = fakeRunners();

      const code = await main(args, env, runners);

      expect(code).toBe(0);
      expect(runners[expected]).toHaveBeenCalledOnce();
      expect(runners[expected === "http" ? "stdio" : "http"]).not.toHaveBeenCalled();
    },
  );

  it.each([
    [["--transport", "sse"], {}, '--transport must be "stdio" or "http", not "sse".'],
    [["--transport", "HTTP"], {}, '--transport must be "stdio" or "http", not "HTTP".'],
    [["--transport"], {}, "--transport requires a value: stdio or http."],
    [["--transport", "--read-only"], {}, "--transport requires a value: stdio or http."],
    [[], { KANBOARD_MCP_TRANSPORT: "sse" }, 'KANBOARD_MCP_TRANSPORT must be "stdio" or "http", not "sse".'],
    [["--transport", "http", "--readonly"], {}, 'Unknown argument: "--readonly".'],
    [["--readonly"], { KANBOARD_MCP_TRANSPORT: "http" }, 'Unknown argument: "--readonly".'],
  ] as [string[], NodeJS.ProcessEnv, string][])(
    "args %j with env %j exit 1 without starting anything",
    async (args, env, message) => {
      const runners = fakeRunners();

      const code = await main(args, env, runners);

      expect(code).toBe(1);
      expect(runners.stdio).not.toHaveBeenCalled();
      expect(runners.http).not.toHaveBeenCalled();
      expect(printed()).toContain(message);
    },
  );
});

describe("main — unknown arguments with stdio (0.3.6 behaviour kept)", () => {
  it.each([[["--readonly"]], [["http"]], [["--foo", "bar"]]] as [string[]][])(
    "args %j still start stdio and only warn on stderr",
    async (args) => {
      const runners = fakeRunners();

      const code = await main(args, {}, runners);

      expect(code).toBe(0);
      expect(runners.stdio).toHaveBeenCalledOnce();
      expect(runners.http).not.toHaveBeenCalled();
      expect(printed()).toContain(`Ignoring unknown argument: ${JSON.stringify(args[0])}`);
    },
  );
});

// ---------------------------------------------------------------------------
// --read-only
// ---------------------------------------------------------------------------

describe("main — --read-only", () => {
  it.each(["stdio", "http"] as const)(
    "sets KANBOARD_MCP_READ_ONLY=true for the %s transport, over any value of the variable",
    async (transport) => {
      const runners = fakeRunners();
      const env = { KANBOARD_URL: "https://kanboard.example.com", KANBOARD_MCP_READ_ONLY: "false" };

      const code = await main(["--read-only", "--transport", transport], env, runners);

      expect(code).toBe(0);
      expect(runners[transport]).toHaveBeenCalledWith({
        KANBOARD_URL: "https://kanboard.example.com",
        KANBOARD_MCP_READ_ONLY: "true",
      });
      // The caller's environment object is not changed.
      expect(env.KANBOARD_MCP_READ_ONLY).toBe("false");
    },
  );

  it("passes KANBOARD_MCP_READ_ONLY through unchanged without the flag", async () => {
    const runners = fakeRunners();
    const env = { KANBOARD_MCP_READ_ONLY: "true" };

    await main([], env, runners);

    expect(runners.stdio).toHaveBeenCalledWith(env);
  });
});

// ---------------------------------------------------------------------------
// Failed start
// ---------------------------------------------------------------------------

describe("main — a transport that fails to start", () => {
  it("prints the configuration error without a stack and exits 1", async () => {
    const runners = fakeRunners();
    runners.http.mockRejectedValue(new ConfigError("KANBOARD_URL is required"));

    const code = await main(["--transport", "http"], {}, runners);

    expect(code).toBe(1);
    expect(printed()).toBe("[kanboard-mcp] fatal: KANBOARD_URL is required");
  });

  it("prints an unexpected error with its stack and exits 1", async () => {
    const runners = fakeRunners();
    const err = new Error("listen EADDRINUSE: address already in use 127.0.0.1:3001");
    runners.http.mockRejectedValue(err);

    const code = await main(["--transport", "http"], {}, runners);

    expect(code).toBe(1);
    expect(printed()).toContain("[kanboard-mcp] fatal: listen EADDRINUSE");
    expect(printed()).toContain(err.stack ?? "no stack");
  });

  it("http with an invalid environment: exit 1, names the variable, never prints the token", async () => {
    const code = await main(["--transport", "http"], {
      KANBOARD_API_TOKEN: SECRET,
      KANBOARD_USERNAME: "alice",
      KANBOARD_MCP_HTTP_PORT: "not-a-port",
    });

    expect(code).toBe(1);
    expect(printed()).toContain("KANBOARD_URL");
    expect(printed()).toContain("KANBOARD_MCP_HTTP_PORT");
    expect(printed()).not.toContain(SECRET);
  });
});

// ---------------------------------------------------------------------------
// The real entry point in a child process
// ---------------------------------------------------------------------------

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

interface Exit {
  code: number | null;
  stderr: string;
}

/** Run `src/index.ts` through tsx with exactly `env` (plus PATH) and stdin closed at once. */
function runEntry(
  args: string[],
  env: Record<string, string>,
  whileRunning?: (stderr: () => string, kill: (signal: NodeJS.Signals) => void) => Promise<void>,
): Promise<Exit> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts", ...args], {
      cwd: ROOT,
      env: { PATH: process.env["PATH"] ?? "", ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let err = "";
    child.stderr.on("data", (chunk: Buffer) => {
      err += chunk.toString("utf8");
    });
    child.stdout.resume();
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stderr: err });
    });
    if (whileRunning === undefined) {
      child.stdin.end();
      return;
    }
    whileRunning(
      () => err,
      (signal) => child.kill(signal),
    ).catch((e: unknown) => {
      child.kill("SIGKILL");
      reject(e instanceof Error ? e : new Error(String(e)));
    });
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close(() => {
        resolve(port);
      });
    });
  });
}

describe("src/index.ts (child process)", () => {
  it("defaults to stdio and exits 0 when stdin closes", async () => {
    const { code, stderr: err } = await runEntry([], { LOG_LEVEL: "info" });

    expect(code).toBe(0);
    expect(err).toContain("starting stdio transport");
  }, 30_000);

  it("exits 1 for an unknown transport", async () => {
    const { code, stderr: err } = await runEntry(["--transport", "sse"], {});

    expect(code).toBe(1);
    expect(err).toContain('--transport must be "stdio" or "http", not "sse".');
  }, 30_000);

  it("exits 1 for an invalid http environment and never prints the token", async () => {
    const { code, stderr: err } = await runEntry([], {
      KANBOARD_MCP_TRANSPORT: "http",
      KANBOARD_API_TOKEN: SECRET,
    });

    expect(code).toBe(1);
    expect(err).toContain("KANBOARD_URL");
    expect(err).not.toContain(SECRET);
  }, 30_000);

  it("--transport http serves /healthz and stops cleanly on SIGTERM", async () => {
    const port = await freePort();
    const { code, stderr: err } = await runEntry(
      ["--transport", "http"],
      {
        KANBOARD_URL: "http://kanboard.cli-test.invalid",
        KANBOARD_MCP_HTTP_PORT: String(port),
        KANBOARD_API_TOKEN: SECRET,
      },
      async (output, kill) => {
        await vi.waitFor(
          () => {
            expect(output()).toContain("kanboard-mcp listening (http transport)");
          },
          { timeout: 20_000, interval: 100 },
        );
        const res = await fetch(`http://127.0.0.1:${String(port)}/healthz`);
        expect(res.status).toBe(200);
        expect(((await res.json()) as { name: string }).name).toBe("kanboard-mcp");
        kill("SIGTERM");
      },
    );

    expect(code).toBe(0);
    expect(err).toContain("KANBOARD_API_TOKEN");
    expect(err).toContain("ignored by the http transport");
    expect(err).not.toContain(SECRET);
  }, 30_000);
});
