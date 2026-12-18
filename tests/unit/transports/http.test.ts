/**
 * Tests for the HTTP transport (`createHttpServer`).
 *
 * A real server listens on a random loopback port. The MCP cases use the MCP
 * SDK client over Streamable HTTP, exactly as a consumer does; Kanboard is a
 * fake JSON-RPC server on another loopback port (`./fake-kanboard.ts`). The
 * logger writes to memory through a pino instance WITHOUT any redaction, so
 * the log assertions prove that the transport never hands a secret to the
 * logger in the first place.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { request as httpRequest, type Server } from "node:http";
import { connect as netConnect } from "node:net";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import pino from "pino";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  closeGracefully,
  createHttpServer,
  type HttpLimits,
  type HttpServerOptions,
} from "../../../src/transports/http.js";
import { startFakeKanboard, type FakeKanboard, type FakeUser } from "./fake-kanboard.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const VERSION = "9.9.9-test";
const ALLOWED_ORIGIN = "https://lotse.http-test.example";
const SMALL_BODY_LIMIT = 512;
const WWW_AUTHENTICATE = 'Basic realm="kanboard-mcp", charset="UTF-8"';

const ALICE: FakeUser = {
  id: 11,
  username: "alice",
  token: "alice-token-never-log-0123456789",
  name: "Alice Example",
  projectIds: [7],
};
const BOB: FakeUser = {
  id: 22,
  username: "bob",
  token: "bob-token-never-log-9876543210",
  name: "Bob Example",
  projectIds: [8],
};
const APP: FakeUser = {
  id: 1,
  username: "jsonrpc",
  token: "app-token-never-log-5555555555",
  name: "",
  projectIds: [7, 8],
};
/** Member of project 9, which holds more tasks than the default page over HTTP. */
const CAROL: FakeUser = {
  id: 33,
  username: "carol",
  token: "carol-token-never-log-1357924680",
  name: "Carol Example",
  projectIds: [9],
};
const GAMMA_TASKS = Array.from({ length: 30 }, (_, i) => `gamma task ${String(i + 1)}`);

interface Credentials {
  username: string;
  token: string;
}

const encoded = (c: Credentials): string =>
  Buffer.from(`${c.username}:${c.token}`, "utf8").toString("base64");
const basic = (c: Credentials): string => `Basic ${encoded(c)}`;

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "raw-test-client", version: "0" },
  },
};

// ---------------------------------------------------------------------------
// Servers, fake Kanboard and log capture
// ---------------------------------------------------------------------------

let kanboard: FakeKanboard;
let server: Server;
let smallBodyServer: Server;
let appModeServer: Server;
let readOnlyServer: Server;
let base: string;
let smallBodyBase: string;
let appModeBase: string;
let readOnlyBase: string;
let logChunks: string[];

function listen(s: Server): Promise<string> {
  return new Promise((resolve) => {
    s.listen(0, "127.0.0.1", () => {
      resolve(`http://127.0.0.1:${String((s.address() as AddressInfo).port)}`);
    });
  });
}

function close(s: Server): Promise<void> {
  return new Promise((resolve) => {
    s.close(() => {
      resolve();
    });
    s.closeAllConnections();
  });
}

function options(extra: Partial<HttpServerOptions> = {}): HttpServerOptions {
  return {
    version: VERSION,
    kanboardUrl: kanboard.url,
    timeoutMs: 5_000,
    logger: pino({ level: "silent" }, new PassThrough()),
    ...extra,
  };
}

beforeAll(async () => {
  kanboard = await startFakeKanboard(
    [ALICE, BOB, APP, CAROL],
    [
      { id: 7, name: "Alpha of alice", identifier: "ALPHA", tasks: ["alice task one"] },
      { id: 8, name: "Beta of bob", identifier: "BETA", tasks: ["bob task one"] },
      { id: 9, name: "Gamma of carol", identifier: "GAMMA", tasks: GAMMA_TASKS },
    ],
  );

  logChunks = [];
  const stream = new PassThrough();
  stream.on("data", (chunk: Buffer) => logChunks.push(chunk.toString("utf8")));
  const logger = pino({ level: "trace" }, stream);

  server = createHttpServer(options({ logger, allowedOrigins: [ALLOWED_ORIGIN] }));
  // A generous idle window: a stalled test runner must not look like a paused client.
  smallBodyServer = createHttpServer(
    options({ limits: { maxBodyBytes: SMALL_BODY_LIMIT, bodyDiscardIdleMs: 5_000 } }),
  );
  appModeServer = createHttpServer(options({ allowAppMode: true }));
  readOnlyServer = createHttpServer(options({ readOnly: true }));
  base = await listen(server);
  smallBodyBase = await listen(smallBodyServer);
  appModeBase = await listen(appModeServer);
  readOnlyBase = await listen(readOnlyServer);
});

afterAll(async () => {
  await close(server);
  await close(smallBodyServer);
  await close(appModeServer);
  await close(readOnlyServer);
  await kanboard.close();
});

function post(
  body: unknown,
  headers: Record<string, string> = {},
  url = `${base}/mcp`,
): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

interface JsonRpcErrorBody {
  jsonrpc: string;
  id: null;
  error: { code: number; message: string };
}

async function connect(credentials: Credentials, url = base): Promise<Client> {
  const client = new Client({ name: "http-test-client", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
      requestInit: { headers: { Authorization: basic(credentials) } },
    }),
  );
  return client;
}

interface ToolCallResult {
  isError?: boolean;
  content: { type: string; text: string }[];
}

async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string }> {
  const result = (await client.callTool({ name, arguments: args })) as ToolCallResult;
  return { isError: result.isError === true, text: result.content[0]?.text ?? "" };
}

/** Assert the three headers of every answer the server writes itself. */
function expectBaseHeaders(res: Response): void {
  expect(res.headers.get("content-type")).toContain("application/json");
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
}

// ---------------------------------------------------------------------------
// Health and routing
// ---------------------------------------------------------------------------

describe("GET /healthz", () => {
  it("answers 200 with exactly status, name and version, without credentials and without calling Kanboard", async () => {
    const before = kanboard.calls.length;

    const res = await fetch(`${base}/healthz`);

    expect(res.status).toBe(200);
    expectBaseHeaders(res);
    expect(await res.text()).toBe(
      JSON.stringify({ status: "ok", name: "kanboard-mcp", version: VERSION }),
    );
    expect(kanboard.calls.length).toBe(before);
  });

  it("answers 405 to other methods", async () => {
    const res = await fetch(`${base}/healthz`, { method: "POST" });

    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET");
    expectBaseHeaders(res);
  });
});

describe("routing", () => {
  it.each(["/", "/mcp/", "/mcp/extra", "/sse", "/healthz/x", "/jsonrpc.php"])(
    "answers 404 for %s",
    async (path) => {
      const res = await post(INITIALIZE, { Authorization: basic(ALICE) }, base + path);

      expect(res.status).toBe(404);
      expectBaseHeaders(res);
    },
  );

  it.each(["GET", "DELETE", "PUT"])(
    "answers 405 to %s /mcp (no SSE stream, no sessions)",
    async (method) => {
      const res = await fetch(`${base}/mcp`, {
        method,
        headers: { Authorization: basic(ALICE), Accept: "text/event-stream" },
      });

      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
      expectBaseHeaders(res);
      expect(((await res.json()) as JsonRpcErrorBody).jsonrpc).toBe("2.0");
    },
  );
});

// ---------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------

describe("authentication on POST /mcp", () => {
  const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");

  it.each([
    ["no Authorization header", {}],
    ["the Bearer scheme", { Authorization: `Bearer ${encoded(ALICE)}` }],
    ["the Token scheme", { Authorization: `Token alice:${ALICE.token}` }],
    ["invalid base64", { Authorization: "Basic not*base64" }],
    ["credentials without colon", { Authorization: `Basic ${b64(`alice${ALICE.token}`)}` }],
    ["an empty username", { Authorization: `Basic ${b64(`:${ALICE.token}`)}` }],
    ["an empty token", { Authorization: `Basic ${b64("alice:")}` }],
    [
      "the X-Kanboard headers of the old plan",
      { "X-Kanboard-Username": "alice", "X-Kanboard-Token": ALICE.token },
    ],
  ] as [string, Record<string, string>][])("answers 401 for %s", async (_name, headers) => {
    const before = kanboard.calls.length;

    const res = await post(INITIALIZE, headers);

    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(WWW_AUTHENTICATE);
    expectBaseHeaders(res);
    const body = (await res.json()) as JsonRpcErrorBody;
    expect(body).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32000 } });
    expect(body.error.message).toContain("Authorization: Basic base64(<username>:<api_token>)");
    expect(kanboard.calls.length).toBe(before);
  });

  it("never falls back to the credentials of the server's environment", async () => {
    vi.stubEnv("KANBOARD_USERNAME", ALICE.username);
    vi.stubEnv("KANBOARD_API_TOKEN", ALICE.token);
    try {
      const res = await post(INITIALIZE);

      expect(res.status).toBe(401);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("decides 401 before it reads the body", async () => {
    const res = await post("{ this is not json");

    expect(res.status).toBe(401);
  });
});

describe("app mode (username jsonrpc)", () => {
  it("is refused with 403 by default, before any call to Kanboard", async () => {
    const before = kanboard.calls.length;

    const res = await post(INITIALIZE, { Authorization: basic(APP) });

    expect(res.status).toBe(403);
    expectBaseHeaders(res);
    const body = (await res.json()) as JsonRpcErrorBody;
    expect(body).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32000 } });
    expect(body.error.message).toContain("jsonrpc");
    expect(kanboard.calls.length).toBe(before);
  });

  it("is served when the operator allows it, and Kanboard then sees user jsonrpc", async () => {
    const client = await connect(APP, appModeBase);
    const result = await callTool(client, "list_projects", {});
    await client.close();

    expect(result.isError).toBe(false);
    expect(result.text).toContain("Alpha of alice");
    expect(result.text).toContain("Beta of bob");
    const last = kanboard.calls.at(-1);
    expect(last).toMatchObject({ username: "jsonrpc", token: APP.token, method: "getMyProjects" });
  });
});

describe("Origin header on POST /mcp", () => {
  it("answers 403 to an origin that is not allowed, even with valid credentials", async () => {
    const res = await post(INITIALIZE, {
      Authorization: basic(ALICE),
      Origin: "https://evil.example",
    });

    expect(res.status).toBe(403);
    expectBaseHeaders(res);
    expect(((await res.json()) as JsonRpcErrorBody).error.message).toContain("Origin");
  });

  it("answers 403 before 401 for an origin that is not allowed", async () => {
    const res = await post(INITIALIZE, { Origin: "https://evil.example" });

    expect(res.status).toBe(403);
  });

  it("serves an allowed origin", async () => {
    const res = await post(INITIALIZE, { Authorization: basic(ALICE), Origin: ALLOWED_ORIGIN });

    expect(res.status).toBe(200);
  });

  it("refuses every origin when none is configured", async () => {
    const res = await post(
      INITIALIZE,
      { Authorization: basic(ALICE), Origin: ALLOWED_ORIGIN },
      `${smallBodyBase}/mcp`,
    );

    expect(res.status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
// Body
// ---------------------------------------------------------------------------

describe("request body on POST /mcp", () => {
  it("answers 400 with a JSON-RPC parse error for invalid JSON", async () => {
    const res = await post("{ this is not json", { Authorization: basic(ALICE) });

    expect(res.status).toBe(400);
    expectBaseHeaders(res);
    expect(((await res.json()) as JsonRpcErrorBody).error.code).toBe(-32700);
  });

  it.each([
    ["two requests", [1, 2]],
    ["a single request in an array", [1]],
    ["an empty array", []],
  ])("answers 400 to a batch of %s, without calling Kanboard", async (_name, ids) => {
    const before = kanboard.calls.length;

    const res = await post(
      ids.map((id) => ({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "list_projects", arguments: {} },
      })),
      { Authorization: basic(ALICE) },
    );

    expect(res.status).toBe(400);
    expectBaseHeaders(res);
    expect(((await res.json()) as JsonRpcErrorBody).error.code).toBe(-32600);
    expect(kanboard.calls.length).toBe(before);
  });

  it.each([
    ["a number", "5"],
    ["a string", '"tools/list"'],
    ["null", "null"],
  ])("answers 400 with an invalid-request error for %s", async (_name, body) => {
    const res = await post(body, { Authorization: basic(ALICE) });

    expect(res.status).toBe(400);
    expect(((await res.json()) as JsonRpcErrorBody).error.code).toBe(-32600);
  });

  it("answers 413 when the declared length exceeds the limit", async () => {
    const big = { ...INITIALIZE, padding: "x".repeat(SMALL_BODY_LIMIT) };

    const res = await post(big, { Authorization: basic(ALICE) }, `${smallBodyBase}/mcp`);

    expect(res.status).toBe(413);
    expectBaseHeaders(res);
  });

  it("answers 413 when a chunked body grows past the limit", async () => {
    const port = Number(new URL(smallBodyBase).port);
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          path: "/mcp",
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: basic(ALICE),
            "Transfer-Encoding": "chunked",
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.write(`{"padding":"${"x".repeat(SMALL_BODY_LIMIT * 4)}`);
      req.end('"}');
    });

    expect(status).toBe(413);
  });

  it("serves a body within the limit", async () => {
    const res = await post(INITIALIZE, { Authorization: basic(ALICE) }, `${smallBodyBase}/mcp`);

    expect(res.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// Limits for callers nobody has verified yet
// ---------------------------------------------------------------------------

describe("limits for a slow or silent client", () => {
  async function withServer(
    limits: Partial<HttpLimits>,
    fn: (port: number) => Promise<void>,
  ): Promise<void> {
    const limited = createHttpServer(options({ limits }));
    const url = await listen(limited);
    try {
      await fn(Number(new URL(url).port));
    } finally {
      await close(limited);
    }
  }

  const HEAD = (): string =>
    "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n" +
    `Authorization: ${basic(ALICE)}\r\n`;

  function talk(port: number, first: string): Promise<{ received: string; ms: number }> {
    return new Promise((resolve) => {
      const started = performance.now();
      let received = "";
      const socket = netConnect(port, "127.0.0.1", () => {
        socket.write(first);
      });
      socket.on("data", (chunk: Buffer) => {
        received += chunk.toString("latin1");
      });
      socket.on("error", () => undefined);
      socket.on("close", () => {
        resolve({ received, ms: performance.now() - started });
      });
    });
  }

  const QUICK = { headersTimeoutMs: 200, requestTimeoutMs: 400, timeoutCheckIntervalMs: 50 };

  it("closes a connection whose request head does not arrive in time", async () => {
    await withServer(QUICK, async (port) => {
      const { received, ms } = await talk(port, "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\n");

      expect(received).toMatch(/^HTTP\/1\.1 408 /);
      expect(ms).toBeLessThan(2_000);
    });
  });

  it("closes a connection whose body does not arrive in time", async () => {
    await withServer({ ...QUICK, bodyDiscardIdleMs: 5_000 }, async (port) => {
      const { received, ms } = await talk(port, `${HEAD()}Content-Length: 100\r\n\r\n{"jsonrpc":`);

      expect(received).toMatch(/^HTTP\/1\.1 408 /);
      expect(ms).toBeLessThan(2_000);
    });
  });

  it("answers 413 and closes when a refused body pauses", async () => {
    await withServer({ maxBodyBytes: 512, bodyDiscardIdleMs: 100 }, async (port) => {
      // Declared far over the limit, and not a single body byte is sent.
      const { received, ms } = await talk(port, `${HEAD()}Content-Length: 100000\r\n\r\n`);

      expect(received).toMatch(/^HTTP\/1\.1 413 /);
      expect(received.toLowerCase()).toContain("connection: close");
      expect(ms).toBeLessThan(2_000);
    });
  });

  it("answers 413 at once to a client that waits for 100 Continue", async () => {
    await withServer({ maxBodyBytes: 512 }, async (port) => {
      const { received, ms } = await talk(
        port,
        `${HEAD()}Content-Length: 100000\r\nExpect: 100-continue\r\n\r\n`,
      );

      expect(received).toMatch(/^HTTP\/1\.1 413 /);
      expect(received).not.toContain("100 Continue");
      expect(ms).toBeLessThan(2_000);
    });
  });
});

describe("requests during shutdown", () => {
  it("answers the request in flight with Connection: close and does not execute one pipelined behind it", async () => {
    const closing = createHttpServer(options());
    const port = Number(new URL(await listen(closing)).port);
    const requestOf = (message: unknown): string => {
      const body = JSON.stringify(message);
      return (
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n" +
        "Accept: application/json, text/event-stream\r\n" +
        `Authorization: ${basic(BOB)}\r\nContent-Length: ${String(body.length)}\r\n\r\n` +
        body
      );
    };
    const first = requestOf(INITIALIZE);
    // Node hands a pipelined request to the handler at once, before the first is answered.
    const second = requestOf({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "list_projects", arguments: {} },
    });
    const before = kanboard.calls.filter((c) => c.username === "bob").length;

    const received = await new Promise<string>((resolve) => {
      let text = "";
      const socket = netConnect(port, "127.0.0.1", () => {
        // The first request is in flight (its body is incomplete) when shutdown begins.
        socket.write(first.slice(0, -10), () => {
          setTimeout(() => {
            void closeGracefully(closing, 3_000);
            socket.write(first.slice(-10) + second);
          }, 50);
        });
      });
      socket.on("data", (chunk: Buffer) => {
        text += chunk.toString("latin1");
      });
      socket.on("error", () => undefined);
      socket.on("close", () => {
        resolve(text);
      });
    });
    await new Promise((r) => setTimeout(r, 100));

    expect(received).toMatch(/^HTTP\/1\.1 200 /);
    expect(received.toLowerCase()).toContain("connection: close");
    expect(received.match(/HTTP\/1\.1 /g)).toHaveLength(1);
    // The tool of the second request never ran: Kanboard was never called for it.
    expect(kanboard.calls.filter((c) => c.username === "bob").length).toBe(before);
  });
});

// ---------------------------------------------------------------------------
// MCP over Streamable HTTP
// ---------------------------------------------------------------------------

describe("MCP over Streamable HTTP", () => {
  it("initializes statelessly and reports the server name and version", async () => {
    const res = await post(INITIALIZE, { Authorization: basic(ALICE) });

    expect(res.status).toBe(200);
    expectBaseHeaders(res);
    expect(res.headers.get("mcp-session-id")).toBeNull();
    const body = (await res.json()) as { result: { serverInfo: unknown } };
    expect(body.result.serverInfo).toEqual({ name: "kanboard-mcp", version: VERSION });
  });

  it("initialize and tools/list make no call to Kanboard, even with a token Kanboard would refuse", async () => {
    const before = kanboard.calls.length;

    const client = await connect({ username: "alice", token: "a-wrong-token" });
    const { tools } = await client.listTools();
    await client.close();

    expect(tools.length).toBeGreaterThan(0);
    expect(kanboard.calls.length).toBe(before);
  });

  it("never lists attach_file_to_task (it reads a path on the server's disk)", async () => {
    const client = await connect(ALICE);
    const { tools } = await client.listTools();
    await client.close();

    const names = tools.map((t) => t.name);
    expect(names).not.toContain("attach_file_to_task");
    expect(names).toContain("create_task");
    expect(names).toContain("list_projects");
  });

  it("in read-only mode lists only tools annotated readOnlyHint: true", async () => {
    const client = await connect(ALICE, readOnlyBase);
    const { tools } = await client.listTools();
    await client.close();

    const names = tools.map((t) => t.name);
    expect(names).toContain("list_projects");
    expect(names).toContain("get_task");
    expect(names).not.toContain("create_task");
    expect(names).not.toContain("delete_task");
    expect(names).not.toContain("attach_file_to_task");
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
    }
  });

  it("calls Kanboard with the credentials of the request", async () => {
    const client = await connect(ALICE);
    const result = await callTool(client, "list_projects", {});
    await client.close();

    expect(result.isError).toBe(false);
    expect(result.text).toContain("Alpha of alice");
    expect(result.text).not.toContain("Beta of bob");
    expect(kanboard.calls.at(-1)).toMatchObject({
      username: "alice",
      token: ALICE.token,
      method: "getMyProjects",
      path: "/jsonrpc.php",
    });
  });

  it("pages a list called without limit by default (S19, L11): 25 tasks of 30, limit 25, total 30", async () => {
    const client = await connect(CAROL);
    const tasks = await callTool(client, "list_tasks", { project_id: 9 });
    const paged = await callTool(client, "list_tasks", { project_id: 9, limit: 10, offset: 25 });
    const projects = await callTool(client, "list_projects", {});
    await client.close();

    expect(tasks.isError, tasks.text).toBe(false);
    const first = JSON.parse(tasks.text) as { tasks: { id: number }[]; total: number; limit: number | null; offset: number };
    expect(first.tasks.map((t) => t.id)).toEqual(Array.from({ length: 25 }, (_, i) => 901 + i));
    expect(first).toMatchObject({ total: 30, limit: 25, offset: 0 });
    const last = JSON.parse(paged.text) as { tasks: { id: number }[]; total: number; limit: number | null };
    expect(last.tasks.map((t) => t.id)).toEqual([926, 927, 928, 929, 930]);
    expect(last).toMatchObject({ total: 30, limit: 10, offset: 25 });
    expect(JSON.parse(projects.text)).toMatchObject({ total: 1, limit: 100, offset: 0 });
  });

  it("reports credentials Kanboard refuses as AUTH_FAILED at the first tool call", async () => {
    const client = await connect({ username: "alice", token: "a-wrong-token" });
    const result = await callTool(client, "list_projects", {});
    await client.close();

    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/^AUTH_FAILED( \[[^\]]+\])?: /);
  });
});

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

function accessLines(from: number): Record<string, unknown>[] {
  return logChunks
    .slice(from)
    .join("")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line["msg"] === "http request");
}

describe("logging", () => {
  it("writes one access line per request with the username", async () => {
    const from = logChunks.length;

    await post(INITIALIZE, { Authorization: basic(ALICE) });

    const access = accessLines(from);
    expect(access).toHaveLength(1);
    expect(access[0]).toMatchObject({ method: "POST", path: "/mcp", status: 200, user: "alice" });
    expect(typeof access[0]?.["req_id"]).toBe("string");
    expect(typeof access[0]?.["duration_ms"]).toBe("number");
  });

  it("logs the username of a refused app-mode request, and no user for a 401", async () => {
    const from = logChunks.length;

    await post(INITIALIZE, { Authorization: basic(APP) });
    await post(INITIALIZE, { Authorization: "Basic ???" });

    const access = accessLines(from);
    expect(access).toHaveLength(2);
    expect(access[0]).toMatchObject({ status: 403, user: "jsonrpc" });
    expect(access[1]).toMatchObject({ status: 401 });
    expect(access[1]).not.toHaveProperty("user");
  });

  it("logs a request the client abandoned with status null, not 200", async () => {
    const from = logChunks.length;
    const port = Number(new URL(base).port);

    await new Promise<void>((resolve, reject) => {
      const socket = netConnect(port, "127.0.0.1", () => {
        // Headers and half of the declared body, then the client goes away.
        socket.write(
          "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n" +
            `Authorization: ${basic(ALICE)}\r\nContent-Length: 100\r\n\r\n{"jsonrpc":`,
          () => {
            setTimeout(() => {
              socket.destroy();
              resolve();
            }, 50);
          },
        );
      });
      socket.on("error", reject);
    });
    await vi.waitFor(() => {
      expect(logChunks.slice(from).join("")).toContain('"aborted":true');
    });

    const line = accessLines(from).find((l) => l["aborted"] === true);
    expect(line).toMatchObject({ method: "POST", path: "/mcp", status: null, aborted: true });
  });

  it("does not log the query string", async () => {
    const from = logChunks.length;

    await fetch(`${base}/nowhere?token=query-secret-value`);

    const log = logChunks.slice(from).join("");
    expect(log).toContain('"path":"/nowhere"');
    expect(log).not.toContain("query-secret-value");
  });

  it("never writes a token, the Authorization header or the encoded credentials", async () => {
    // Runs last: every request of this file, served or refused, is in the log.
    const client = await connect(BOB);
    await callTool(client, "list_projects", {});
    await client.close();
    await post(INITIALIZE, { Authorization: `Bearer ${encoded(BOB)}` });

    const log = logChunks.join("");
    expect(log).toContain("http request");
    expect(log).toContain('"user":"bob"');
    for (const user of [ALICE, BOB, APP]) {
      expect(log).not.toContain(user.token);
      expect(log).not.toContain(encoded(user));
    }
    expect(log.toLowerCase()).not.toContain("authorization");
    expect(log).not.toContain("a-wrong-token");
  });
});
