/**
 * Regression tests for mode 1 (S26): stdio, personal or app mode, must keep
 * working exactly as in 0.3.6 — same environment, same defaults.
 *
 * Every case starts the real CLI (`src/index.ts` through tsx) as a child
 * process with no arguments and no `KANBOARD_MCP_*` variable, and talks MCP to
 * it with the SDK's own stdio client, against the fake Kanboard of
 * `./fake-kanboard.ts`. The child gets the SDK client's default inherited
 * variables (HOME, PATH, ...) plus exactly the `KANBOARD_*` variables of the
 * case, never the developer's, and runs in a fresh `mkdtemp` directory, so a
 * `.kanboard.yaml` there is the one it finds.
 *
 * App mode: Kanboard's application token is used with the username `jsonrpc`;
 * the fake knows `jsonrpc` as one more user, so it records those credentials
 * like any other.
 *
 * stdout: the SDK client parses every stdout line as a JSON-RPC message and
 * reports anything else through `onerror`, so "no transport error" means that
 * stdout carried only MCP frames.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { allTools } from "../../../src/tools/index.js";
import { TOOL_ANNOTATIONS } from "../../../src/tools/annotations.js";
import { startFakeKanboard, type FakeCall, type FakeKanboard, type FakeUser } from "./fake-kanboard.js";

// ---------------------------------------------------------------------------
// Child process
// ---------------------------------------------------------------------------

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const ENTRY = join(ROOT, "src", "index.ts");
/** tsx's loader by absolute URL: the child runs in a temp dir, where `--import tsx` would not resolve. */
const TSX_LOADER = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

const START_TIMEOUT_MS = 20_000;
const REQUEST_TIMEOUT_MS = 10_000;
const HOOK_TIMEOUT_MS = 30_000;

interface Running {
  client: Client;
  /** Everything the child wrote to stderr so far. */
  stderr: () => string;
  /** Errors the client's transport reported (a non-JSON-RPC stdout line is one). */
  transportErrors: Error[];
}

const running = new Set<Client>();
const tempDirs: string[] = [];

/** Start `src/index.ts` over stdio in `cwd` with `env` (plus the SDK's default inherited variables). */
async function startStdio(env: Record<string, string>, cwd: string): Promise<Running> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", TSX_LOADER, ENTRY],
    env,
    cwd,
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const client = new Client({ name: "stdio-regression-test", version: "0.0.0" });
  const transportErrors: Error[] = [];
  client.onerror = (err): void => {
    transportErrors.push(err);
  };
  running.add(client);
  try {
    await client.connect(transport, { timeout: START_TIMEOUT_MS });
  } catch (err) {
    await stop(client);
    throw new Error(`the stdio server did not start: ${String(err)}\nstderr:\n${stderr}`);
  }
  return { client, stderr: () => stderr, transportErrors };
}

/** Close the client: stdin is ended, then the SDK sends SIGTERM / SIGKILL if the child is still there. */
async function stop(client: Client): Promise<void> {
  running.delete(client);
  await client.close();
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "kanboard-mcp-stdio-regression-"));
  tempDirs.push(dir);
  return dir;
}

afterAll(async () => {
  await Promise.all([...running].map(stop));
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
}, HOOK_TIMEOUT_MS);

// ---------------------------------------------------------------------------
// MCP helpers
// ---------------------------------------------------------------------------

interface ToolResult {
  isError: boolean;
  text: string;
  structured: Record<string, unknown> | undefined;
}

async function callTool(client: Client, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: REQUEST_TIMEOUT_MS });
  const content = Array.isArray(result.content) ? (result.content as { text?: unknown }[]) : [];
  return {
    isError: result.isError === true,
    text: content.map((c) => (typeof c.text === "string" ? c.text : "")).join("\n"),
    structured: result.structuredContent as Record<string, unknown> | undefined,
  };
}

async function toolNames(client: Client): Promise<string[]> {
  const listed = await client.listTools(undefined, { timeout: REQUEST_TIMEOUT_MS });
  expect(listed.nextCursor).toBeUndefined();
  return listed.tools.map((t) => t.name).sort();
}

/** The pino line of the startup banner, parsed. */
function banner(stderr: string): Record<string, unknown> | undefined {
  for (const line of stderr.split("\n")) {
    try {
      const entry = JSON.parse(line) as Record<string, unknown>;
      if (typeof entry["msg"] === "string" && entry["msg"].startsWith("starting stdio transport")) return entry;
    } catch {
      /* not a pino line */
    }
  }
  return undefined;
}

/** Resolves when `condition` holds, or after `timeoutMs` (the assertion that follows reports it). */
async function waitUntil(condition: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const ALL_TOOL_NAMES = allTools.map((t) => t.name).sort();
const WRITE_TOOL_NAMES = ALL_TOOL_NAMES.filter((name) => TOOL_ANNOTATIONS[name]?.readOnlyHint !== true);

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const PROJECT = { id: 5, name: "Regression project", identifier: "REGR", tasks: ["first task", "second task"] };
/** Task ids of the fake: project id * 100 + index + 1. */
const TASK_IDS = [501, 502];
/** More tasks than the default page over HTTP (25): over stdio a list without `limit` returns them all. */
const BIG_PROJECT = {
  id: 7,
  name: "Big regression project",
  identifier: "BIG",
  tasks: Array.from({ length: 40 }, (_, i) => `big task ${String(i + 1)}`),
};
const BIG_TASK_IDS = BIG_PROJECT.tasks.map((_, i) => BIG_PROJECT.id * 100 + i + 1);

const ALICE: FakeUser = {
  id: 31,
  username: "alice",
  token: "alice-stdio-regression-token-0123",
  name: "Alice Example",
  projectIds: [PROJECT.id, BIG_PROJECT.id],
};
const APP: FakeUser = {
  id: 1,
  username: "jsonrpc",
  token: "app-stdio-regression-token-456789",
  name: "",
  projectIds: [PROJECT.id, BIG_PROJECT.id],
};

interface Mode {
  mode: "personal" | "app";
  user: FakeUser;
  env: (kanboardUrl: string) => Record<string, string>;
  /** Same mode with the credentials missing. */
  degradedEnv: (kanboardUrl: string) => Record<string, string>;
}

const MODES: Mode[] = [
  {
    mode: "personal",
    user: ALICE,
    env: (url) => ({ KANBOARD_URL: url, KANBOARD_USERNAME: ALICE.username, KANBOARD_API_TOKEN: ALICE.token }),
    degradedEnv: (url) => ({ KANBOARD_URL: url }),
  },
  {
    mode: "app",
    user: APP,
    env: (url) => ({ KANBOARD_URL: url, KANBOARD_AUTH_MODE: "app", KANBOARD_API_TOKEN: APP.token }),
    degradedEnv: (url) => ({ KANBOARD_URL: url, KANBOARD_AUTH_MODE: "app" }),
  },
];

const methods = (calls: readonly FakeCall[]): string[] => calls.map((c) => c.method);

// ---------------------------------------------------------------------------
// Credentialed start, per mode
// ---------------------------------------------------------------------------

describe.each(MODES)("stdio regression, $mode mode (S26)", ({ mode, user, env }) => {
  let kanboard: FakeKanboard;
  let server: Running;
  let childEnv: Record<string, string>;
  /** The calls Kanboard had received once the server was up, before any tool call. */
  let callsBeforeAnyTool: FakeCall[];

  beforeAll(async () => {
    kanboard = await startFakeKanboard([user], [PROJECT, BIG_PROJECT]);
    const cwd = await tempDir();
    await writeFile(join(cwd, ".kanboard.yaml"), `project_id: ${String(PROJECT.id)}\n`, "utf8");
    childEnv = env(kanboard.url);
    server = await startStdio(childEnv, cwd);
    await waitUntil(() => kanboard.calls.length > 0, START_TIMEOUT_MS);
    callsBeforeAnyTool = [...kanboard.calls];
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await stop(server.client);
    await kanboard.close();
  }, HOOK_TIMEOUT_MS);

  it("1. tools/list lists every tool, write tools and attach_file_to_task included, with no flag and no KANBOARD_MCP_* variable", async () => {
    const inherited = { ...getDefaultEnvironment(), ...childEnv };
    expect(Object.keys(inherited).filter((name) => name.startsWith("KANBOARD_MCP_"))).toEqual([]);

    const names = await toolNames(server.client);

    expect(names).toHaveLength(allTools.length);
    expect(names).toEqual(ALL_TOOL_NAMES);
    expect(WRITE_TOOL_NAMES.length).toBeGreaterThan(0);
    expect(names).toEqual(expect.arrayContaining([...WRITE_TOOL_NAMES, "attach_file_to_task"]));
    expect(server.client.getServerVersion()?.name).toBe("kanboard-mcp");
  });

  it("2. a tool call without project_id uses the project of the .kanboard.yaml in the working directory", async () => {
    const from = kanboard.calls.length;

    const result = await callTool(server.client, "list_tasks", {});

    expect(result.isError, result.text).toBe(false);
    expect(result.structured?.["project_id"]).toBe(PROJECT.id);
    const tasks = result.structured?.["tasks"] as { id: number }[];
    expect(tasks.map((t) => t.id)).toEqual(TASK_IDS);
    const calls = kanboard.calls.slice(from);
    expect(calls.filter((c) => c.method === "getAllTasks").map((c) => c.params["project_id"])).toEqual([PROJECT.id]);
  });

  it("2b. without a .kanboard.yaml and without project_id, the error points at .kanboard.yaml", async () => {
    const other = await startStdio(env(kanboard.url), await tempDir());
    try {
      const from = kanboard.calls.length;

      const result = await callTool(other.client, "list_tasks", {});

      expect(result.isError).toBe(true);
      expect(result.text).toContain(".kanboard.yaml");
      expect(methods(kanboard.calls.slice(from))).not.toContain("getAllTasks");
    } finally {
      await stop(other.client);
    }
  });

  it("2c. list_tasks without limit returns every task of the project, as 0.3.6 did (no default paging over stdio, L11)", async () => {
    const result = await callTool(server.client, "list_tasks", { project_id: BIG_PROJECT.id });

    expect(result.isError, result.text).toBe(false);
    const tasks = result.structured?.["tasks"] as { id: number }[];
    expect(tasks.map((t) => t.id)).toEqual(BIG_TASK_IDS);
    expect(result.structured).toMatchObject({ project_id: BIG_PROJECT.id, total: 40, limit: null, offset: 0 });
  });

  it("2d. list_my_tasks without project_id searches the project of the .kanboard.yaml only, as in 0.4.0 (0.4.1 searches all projects over HTTP only)", async () => {
    const from = kanboard.calls.length;

    const result = await callTool(server.client, "list_my_tasks", {});

    expect(result.isError, result.text).toBe(false);
    const tasks = result.structured?.["tasks"] as { id: number }[];
    expect(tasks.map((t) => t.id)).toEqual(TASK_IDS);
    expect(result.structured).toMatchObject({ total: 2, limit: null, offset: 0 });
    const calls = kanboard.calls.slice(from);
    expect(calls.filter((c) => c.method === "searchTasks").map((c) => c.params)).toEqual([
      { project_id: PROJECT.id, query: "assignee:me status:open" },
    ]);
    expect(methods(calls)).not.toContain("getMyProjects");
  });

  it("3. every Kanboard call carries the Basic credentials of the environment", async () => {
    const result = await callTool(server.client, "list_tasks", { project_id: PROJECT.id });

    expect(result.isError, result.text).toBe(false);
    expect(kanboard.calls.length).toBeGreaterThan(0);
    for (const call of kanboard.calls) {
      expect({ method: call.method, username: call.username, token: call.token, path: call.path }).toEqual({
        method: call.method,
        username: user.username,
        token: user.token,
        path: "/jsonrpc.php",
      });
    }
  });

  it("4. getMe is called eagerly at start, before any tool call", () => {
    expect(methods(callsBeforeAnyTool)).toEqual(["getMe"]);
    expect(callsBeforeAnyTool[0]?.username).toBe(user.username);
  });

  if (mode === "personal") {
    // Not in app mode: a real Kanboard refuses getMe for the application user,
    // so create_comment (author = getMe) has no meaningful app-mode result.
    it("5. a write tool runs over stdio (create_comment), with the cached getMe user as author", async () => {
      const from = kanboard.calls.length;

      const result = await callTool(server.client, "create_comment", { task_id: TASK_IDS[0], content: "stdio regression" });

      expect(result.isError, result.text).toBe(false);
      expect(result.structured).toEqual({ comment_id: 1000 + user.id });
      const comments = kanboard.calls.slice(from).filter((c) => c.method === "createComment");
      expect(comments.map((c) => c.params)).toEqual([
        expect.objectContaining({ task_id: TASK_IDS[0], content: "stdio regression", user_id: user.id }),
      ]);
      // The getMe of the start is reused: the tool call makes none of its own.
      expect(methods(kanboard.calls.slice(from))).not.toContain("getMe");
    });
  }

  it("7. stdout carries only MCP frames and the banner goes to stderr, without the token", async () => {
    await toolNames(server.client);
    await callTool(server.client, "list_tasks", {});

    expect(server.transportErrors).toEqual([]);
    expect(banner(server.stderr())).toMatchObject({
      name: "kanboard-mcp",
      mode,
      target: new URL(kanboard.url).host,
    });
    expect(banner(server.stderr())).not.toHaveProperty("read_only");
    expect(server.stderr()).not.toContain(user.token);
  });
});

// ---------------------------------------------------------------------------
// Missing credentials, per mode
// ---------------------------------------------------------------------------

describe.each(MODES)("stdio regression, $mode mode without credentials (S26)", ({ user, degradedEnv }) => {
  let kanboard: FakeKanboard;
  let server: Running;

  beforeAll(async () => {
    kanboard = await startFakeKanboard([user], [PROJECT]);
    server = await startStdio(degradedEnv(kanboard.url), await tempDir());
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await stop(server.client);
    await kanboard.close();
  }, HOOK_TIMEOUT_MS);

  it("6. starts degraded: tools/list works, a tool call returns CONFIG_ERROR, Kanboard is never called", async () => {
    const names = await toolNames(server.client);
    const result = await callTool(server.client, "list_projects", {});

    expect(names).toEqual(ALL_TOOL_NAMES);
    expect(result.isError).toBe(true);
    expect(result.text.startsWith("CONFIG_ERROR"), result.text).toBe(true);
    expect(result.text).toContain("KANBOARD_API_TOKEN");
    expect(kanboard.calls).toEqual([]);
    expect(server.transportErrors).toEqual([]);
    expect(server.stderr()).toContain("DEGRADED");
  });
});
