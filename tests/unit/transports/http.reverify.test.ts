/**
 * Probes of the T12 re-verification (hardening commit d5c67b4), kept as tests:
 * the waiting rule serves a request exactly once, a failing handler gives its
 * slot back, a retry in its backoff ends with the client, exact routing, and
 * (N1) a burst of large nested JSON bodies must not exhaust the heap.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { createServer as createPlainServer, get as httpGet, type Server } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { PassThrough } from "node:stream";
import pino from "pino";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createHttpServer, type HttpServerOptions } from "../../../src/transports/http.js";
import { startFakeKanboard, type FakeKanboard, type FakeUser } from "./fake-kanboard.js";
import { startHttpChild } from "./http-child.js";

const ALICE: FakeUser = { id: 11, username: "alice", token: "alice-reverify-token-01234", name: "Alice", projectIds: [7] };
const basic = (username: string, token: string): string =>
  `Basic ${Buffer.from(`${username}:${token}`, "utf8").toString("base64")}`;
const AS_ALICE = `Authorization: ${basic(ALICE.username, ALICE.token)}`;
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const rpc = (method: string, params?: unknown): string =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params === undefined ? {} : { params }) });
const comment = (content: string): string =>
  rpc("tools/call", { name: "create_comment", arguments: { task_id: 701, content } });
const HEALTH = "GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n";

function post(target: string, headers: string[], body: string): string {
  return [
    `POST ${target} HTTP/1.1`,
    "Host: 127.0.0.1",
    "Content-Type: application/json",
    "Accept: application/json, text/event-stream",
    ...headers,
    `Content-Length: ${String(Buffer.byteLength(body))}`,
    "",
    body,
  ].join("\r\n");
}

/** Send raw bytes; resolve with the statuses answered until the server closes or `waitMs` pass. */
function raw(port: number, data: string, waitMs = 1_000): Promise<{ statuses: string[]; closed: boolean }> {
  return new Promise((resolve) => {
    let text = "";
    let closed = false;
    const socket: Socket = connect(port, "127.0.0.1", () => {
      socket.write(data);
    });
    const done = (): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve({ statuses: [...text.matchAll(/HTTP\/1\.1 (\d{3})/g)].map((m) => m[1] ?? ""), closed });
    };
    const timer = setTimeout(done, waitMs);
    socket.on("data", (chunk: Buffer) => {
      text += chunk.toString("latin1");
    });
    socket.on("close", () => {
      closed = true;
      done();
    });
    socket.on("error", () => undefined);
  });
}

let kanboard: FakeKanboard;
const servers: Server[] = [];

function listen(server: Server): Promise<number> {
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function serve(extra: Partial<HttpServerOptions> = {}, kanboardUrl = kanboard.url): Promise<number> {
  return listen(
    createHttpServer({
      version: "9.9.9-test",
      kanboardUrl,
      timeoutMs: 5_000,
      logger: pino({ level: "silent" }, new PassThrough()),
      ...extra,
    }),
  );
}

const commentsSince = (index: number): unknown[] =>
  kanboard.calls.slice(index).filter((c) => c.method === "createComment").map((c) => c.params["content"]);

beforeAll(async () => {
  kanboard = await startFakeKanboard([ALICE], [{ id: 7, name: "Alpha", identifier: "ALPHA", tasks: ["one"] }]);
});

afterAll(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
  await kanboard.close();
});

describe("a request that waits for the answer before it (T12, F1)", () => {
  it("is served exactly once, after that answer", async () => {
    const port = await serve();
    const before = kanboard.calls.length;
    const answer = await raw(port, HEALTH + post("/mcp", [AS_ALICE], comment("A")));
    expect(answer.statuses).toEqual(["200", "200"]);
    expect(commentsSince(before)).toEqual(["A"]);
    expect(kanboard.calls.slice(before).filter((c) => c.method === "getMe")).toHaveLength(1);
  });

  it("never lets a third request of the same write be executed", async () => {
    const port = await serve();
    const before = kanboard.calls.length;
    const answer = await raw(port, HEALTH + post("/mcp", [AS_ALICE], comment("A")) + post("/mcp", [AS_ALICE], comment("B")));
    expect(answer.closed).toBe(true);
    expect(answer.statuses.length).toBeLessThanOrEqual(2);
    expect(commentsSince(before)).not.toContain("B");
    expect(commentsSince(before).length).toBeLessThanOrEqual(1);
  });
});

describe("a handler that fails (T12, F2)", () => {
  it("answers 500 and gives its slot back", async () => {
    const port = await serve({ limits: { maxInFlightRequests: 2 } });
    const failing = vi
      .spyOn(StreamableHTTPServerTransport.prototype, "handleRequest")
      .mockRejectedValue(new Error("injected"));
    try {
      for (let i = 0; i < 6; i++) {
        const answer = await raw(port, post("/mcp", [AS_ALICE, "Connection: close"], rpc("ping")));
        expect(answer.statuses).toEqual(["500"]);
      }
    } finally {
      failing.mockRestore();
    }
    const holds = [kanboard.hold((c) => c.method === "getMyProjects"), kanboard.hold((c) => c.method === "getMyProjects")];
    const list = rpc("tools/call", { name: "list_projects", arguments: {} });
    const running = [raw(port, post("/mcp", [AS_ALICE], list), 5_000), raw(port, post("/mcp", [AS_ALICE], list), 5_000)];
    await Promise.all(holds.map((h) => h.arrived)); // both are executed: no slot was lost
    const third = await raw(port, post("/mcp", [AS_ALICE, "Connection: close"], rpc("ping")));
    expect(third.statuses).toEqual(["503"]);
    for (const h of holds) h.release();
    await Promise.all(running);
  });
});

describe("a retry that waits for its backoff (T12, F4)", () => {
  it("is given up when the client goes", async () => {
    let hits = 0;
    const failingKanboard = createPlainServer((req, res) => {
      req.resume();
      req.on("end", () => {
        hits++;
        res.writeHead(503).end("busy");
      });
    });
    const port = await serve({}, `http://127.0.0.1:${String(await listen(failingKanboard))}`);
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(post("/mcp", [AS_ALICE], rpc("tools/call", { name: "list_projects", arguments: {} })));
    });
    socket.on("error", () => undefined);
    await pause(150); // first attempt answered, 300 ms backoff running
    socket.destroy();
    await pause(1_600); // both backoffs (300 + 900 ms) would be over
    expect(hits).toBe(1);
  });
});

describe("exact routing (T12, F6)", () => {
  it.each(["/mcp#x", "/mcp;x", "/mcp%3Fx", "/mcp/", "//mcp", "http://127.0.0.1/mcp", "/healthz#", "/healthz/"])(
    "answers 404 for %s",
    async (target) => {
      const port = await serve();
      const answer = await raw(port, post(target, [AS_ALICE, "Connection: close"], rpc("ping")));
      expect(answer.statuses).toEqual(["404"]);
    },
  );

  it.each([
    ["/mcp?", "200"],
    ["/mcp?/../healthz", "200"],
    ["/healthz?/mcp", "405"],
  ])("routes %s by what stands before the first ?", async (target, status) => {
    const port = await serve();
    const answer = await raw(port, post(target, [AS_ALICE, "Connection: close"], rpc("ping")));
    expect(answer.statuses).toEqual([status]);
  });
});

describe("large nested JSON bodies from a caller without valid credentials (N1)", () => {
  it("do not exhaust a 512 MB heap: 200 connections, 1 MiB each", async () => {
    // Started again on another port if another test file took the one that was chosen (`startHttpChild`).
    const { port, child, stderr, exited } = await startHttpChild({ KANBOARD_URL: kanboard.url }, ["--max-old-space-size=512"]);
    const sockets: Socket[] = [];
    try {
      const body = `{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"_meta":{"x":[${"[],".repeat(349_000)}[]]}}}`;
      const request = Buffer.from(post("/mcp", [`Authorization: ${basic("mallory", "made-up")}`], body));
      for (let i = 0; i < 200; i++) {
        const socket = connect(port, "127.0.0.1", () => {
          socket.write(request);
        });
        socket.on("data", () => undefined);
        socket.on("error", () => undefined);
        sockets.push(socket);
      }
      await pause(5_000);
      const health = await new Promise<number>((resolve) => {
        const req = httpGet({ host: "127.0.0.1", port, path: "/healthz", agent: false, timeout: 3_000 }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("timeout", () => req.destroy());
        req.on("error", () => {
          resolve(0);
        });
      });
      expect(stderr()).not.toContain("heap out of memory");
      expect(exited()).toBe(false);
      expect(health).toBe(200);
    } finally {
      for (const socket of sockets) socket.destroy();
      child.kill("SIGKILL");
    }
  }, 60_000);
});
