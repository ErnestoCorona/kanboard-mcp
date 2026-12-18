/**
 * What Kanboard ANSWERS is bounded over HTTP (T16, finding F1): every byte of
 * an answer is counted for the request that caused it, against a cap per
 * answer and against one budget for all requests in flight; the bytes of a
 * request are released when its response closes, however it ends.
 *
 * The Kanboard of these tests answers whatever a test prepares, of any size,
 * and can keep a call waiting or stop in the middle of an answer. How many
 * bytes the server holds is read with `upstreamBytesInFlight`.
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import { createServer as createPlainServer, type Server, type ServerResponse } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { PassThrough } from "node:stream";
import pino from "pino";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { VisibilityCache } from "../../../src/delegation/visibility.js";
import {
  closeGracefully,
  createHttpServer,
  DEFAULT_HTTP_LIMITS,
  upstreamBytesInFlight,
  type HttpServerOptions,
} from "../../../src/transports/http.js";
import { answerCapOf } from "../../../src/transports/upstream-budget.js";
import { startFakeKanboardAcl, type FakeKanboardAcl } from "../delegation/fake-kanboard-acl.js";
import { ANNA, DELEGATES, P1, SERVICE, dataset } from "../delegation/fixtures.js";
import { ON_BEHALF_OF, basic as basicOf } from "../delegation/harness.js";
import { startHttpChild } from "./http-child.js";

const MIB = 1024 * 1024;

const tooLarge = (limit: string): string =>
  `Kanboard's answer is larger than this server reads (limit: ${limit} per answer). ` +
  "Narrow the request: use a search, or a smaller project scope.";
const BUSY =
  "This server is holding too much Kanboard data for other requests right now. " +
  "Repeat the call in a moment; narrow it (a search, a smaller project scope) if it keeps failing.";

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, ms = 5_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) return false;
    await pause(10);
  }
  return true;
}

// ---------------------------------------------------------------------------
// A Kanboard that answers what the test prepares
// ---------------------------------------------------------------------------

interface Hold {
  /** Resolves when the call has arrived and is kept waiting. */
  arrived: Promise<void>;
  release: () => void;
}

interface PreparedKanboard {
  url: string;
  /** The result of each method; a method without one is answered `null`. */
  results: Map<string, unknown>;
  /** Methods that are answered with this HTTP status instead. */
  statuses: Map<string, number>;
  /** Send every answer in pieces, without a declared length. */
  inPieces: boolean;
  /** Keep the next call of `method` waiting until it is released. */
  hold: (method: string) => Hold;
  /** Send only the first `bytes` of the next answer to `method`, and never the rest. */
  stall: (method: string, bytes: number) => void;
  /** Methods called so far. */
  calls: string[];
  /** Bytes of answer bodies sent so far. */
  sent: () => number;
  /** Calls whose connection ended before they were answered completely. */
  abandoned: () => number;
  close: () => Promise<void>;
}

async function startPreparedKanboard(): Promise<PreparedKanboard> {
  const results = new Map<string, unknown>();
  const statuses = new Map<string, number>();
  const holds = new Map<string, { arrived: () => void; released: Promise<void> }[]>();
  const stalls = new Map<string, number>();
  const calls: string[] = [];
  const open = new Set<ServerResponse>();
  let sent = 0;
  let abandoned = 0;
  const fake: Pick<PreparedKanboard, "inPieces"> = { inPieces: false };

  const server = createPlainServer((req, res) => {
    open.add(res);
    res.on("close", () => {
      open.delete(res);
      if (!res.writableEnded) abandoned++;
    });
    const parts: Buffer[] = [];
    req.on("data", (chunk: Buffer) => parts.push(chunk));
    req.on("end", () => {
      void (async (): Promise<void> => {
        const call = JSON.parse(Buffer.concat(parts).toString("utf8")) as { id: unknown; method: string };
        calls.push(call.method);
        const hold = holds.get(call.method)?.shift();
        if (hold !== undefined) {
          hold.arrived();
          await hold.released;
        }
        const status = statuses.get(call.method);
        if (status !== undefined) {
          res.writeHead(status, { "Content-Type": "text/plain" });
          res.end("failed");
          return;
        }
        const body = Buffer.from(
          JSON.stringify({ jsonrpc: "2.0", id: call.id, result: results.get(call.method) ?? null }),
          "utf8",
        );
        const stallAt = stalls.get(call.method);
        if (stallAt !== undefined) {
          stalls.delete(call.method);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.write(body.subarray(0, stallAt));
          sent += stallAt;
          return;
        }
        if (fake.inPieces) {
          res.writeHead(200, { "Content-Type": "application/json" });
          for (let at = 0; at < body.length; at += 256) res.write(body.subarray(at, at + 256));
          res.end();
        } else {
          res.writeHead(200, { "Content-Type": "application/json", "Content-Length": String(body.length) });
          res.end(body);
        }
        sent += body.length;
      })();
    });
  });
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve((server.address() as AddressInfo).port);
    });
  });

  return {
    url: `http://127.0.0.1:${String(port)}`,
    results,
    statuses,
    get inPieces(): boolean {
      return fake.inPieces;
    },
    set inPieces(value: boolean) {
      fake.inPieces = value;
    },
    hold: (method) => {
      let arrived: () => void = () => undefined;
      let release: () => void = () => undefined;
      const arrivedPromise = new Promise<void>((resolve) => {
        arrived = resolve;
      });
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      holds.set(method, [...(holds.get(method) ?? []), { arrived, released }]);
      return { arrived: arrivedPromise, release };
    },
    stall: (method, bytes) => {
      stalls.set(method, bytes);
    },
    calls,
    sent: () => sent,
    abandoned: () => abandoned,
    close: () =>
      new Promise((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      }),
  };
}

/** A user as `getMe` returns it; `name` as long as the test needs the answer to be. */
const user = (nameLength = 5): Record<string, unknown> => ({
  id: "11", username: "alice", name: "A".repeat(nameLength), email: "", role: "app-user",
  is_active: "1", is_admin: "0", avatar_path: null,
});

/** `count` comments of task 101, each `length` characters, one of them outside Latin-1. */
const comments = (count: number, length: number): Record<string, unknown>[] =>
  Array.from({ length: count }, (_, i) => ({
    id: String(i + 1), task_id: "101", user_id: "11", date_creation: "1700000000", date_modification: "1700000000",
    comment: `Ā${"x".repeat(length - 1)}`, reference: "", visibility: "app-user", username: "alice", name: "Alice",
    email: null, avatar_path: null,
  }));

// ---------------------------------------------------------------------------
// The server under test and its clients
// ---------------------------------------------------------------------------

const AS_ALICE = `Basic ${Buffer.from("alice:alice-upstream-budget-token-01").toString("base64")}`;

const toolCall = (name: string, args: Record<string, unknown>): string =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
const CREATE_COMMENT = toolCall("create_comment", { task_id: 101, content: "hello" });
const LIST_COMMENTS = toolCall("list_comments", { task_id: 101, limit: 100 });

interface ToolAnswer {
  status: number;
  isError: boolean;
  text: string;
}

/** A client that takes its answer. */
async function callTool(port: number, body: string, headers: Record<string, string> = {}): Promise<ToolAnswer> {
  const res = await fetch(`http://127.0.0.1:${String(port)}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: AS_ALICE,
      ...headers,
    },
    body,
  });
  const text = await res.text();
  try {
    const rpc = JSON.parse(text) as { result?: { isError?: boolean; content: { text: string }[] } };
    if (rpc.result !== undefined) {
      return {
        status: res.status,
        isError: rpc.result.isError === true,
        text: rpc.result.content.map((item) => item.text).join("\n"),
      };
    }
  } catch {
    /* not a tool result: reported as it is */
  }
  return { status: res.status, isError: true, text };
}

const sockets: Socket[] = [];

/** A client on its own connection that sends `body` and reads nothing until it is told to. */
function silentClient(port: number, body: string): Socket {
  const request =
    "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n" +
    "Accept: application/json, text/event-stream\r\n" +
    `Authorization: ${AS_ALICE}\r\nContent-Length: ${String(Buffer.byteLength(body))}\r\n\r\n${body}`;
  const socket = connect(port, "127.0.0.1", () => {
    socket.write(request);
  });
  socket.pause();
  socket.on("error", () => undefined);
  sockets.push(socket);
  return socket;
}

const servers: Server[] = [];
const kanboards: { close: () => Promise<void> }[] = [];

async function prepared(): Promise<PreparedKanboard> {
  const kanboard = await startPreparedKanboard();
  kanboards.push(kanboard);
  return kanboard;
}

async function serve(kanboardUrl: string, extra: Partial<HttpServerOptions> = {}): Promise<{ server: Server; port: number }> {
  const server = createHttpServer({
    version: "9.9.9-test",
    kanboardUrl,
    timeoutMs: 5_000,
    logger: pino({ level: "silent" }, new PassThrough()),
    ...extra,
  });
  servers.push(server);
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
  return { server, port };
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
  for (const kanboard of kanboards.splice(0)) await kanboard.close();
});

// ---------------------------------------------------------------------------
// Counting
// ---------------------------------------------------------------------------

describe("the Kanboard bytes of a request in flight", () => {
  it("are counted as they were sent, for as long as the request is in flight, and released when its response closes", async () => {
    const kanboard = await prepared();
    kanboard.results.set("getMe", user(500));
    kanboard.results.set("createComment", 4711);
    const { server, port } = await serve(kanboard.url);
    expect(upstreamBytesInFlight(server)).toBe(0);
    const hold = kanboard.hold("createComment");

    const running = callTool(port, CREATE_COMMENT);
    await hold.arrived;

    // Kanboard has answered getMe; the answer to createComment is still to come.
    expect(kanboard.sent()).toBeGreaterThan(500);
    expect(upstreamBytesInFlight(server)).toBe(kanboard.sent());

    hold.release();
    const answer = await running;

    expect(answer).toEqual({ status: 200, isError: false, text: "Comment 4711 created on task 101." });
    expect(await until(() => upstreamBytesInFlight(server) === 0)).toBe(true);
  });

  it.each([-1, 1.5, Number.NaN])("a server cannot be created with a budget of %d bytes", (maxUpstreamBytesInFlight) => {
    expect(() =>
      createHttpServer({
        version: "9.9.9-test",
        kanboardUrl: "http://127.0.0.1:9",
        timeoutMs: 5_000,
        logger: pino({ level: "silent" }, new PassThrough()),
        limits: { maxUpstreamBytesInFlight },
      }),
    ).toThrow(RangeError);
  });

  it("is zero for a server that is not one of this transport", () => {
    expect(upstreamBytesInFlight(createPlainServer())).toBe(0);
  });

  it("has a budget of 24 MiB by default, so one answer may have 6 MiB", () => {
    expect(DEFAULT_HTTP_LIMITS.maxUpstreamBytesInFlight).toBe(24 * MIB);
    expect(answerCapOf(DEFAULT_HTTP_LIMITS.maxUpstreamBytesInFlight)).toBe(6 * MIB);
  });
});

// ---------------------------------------------------------------------------
// The cap per answer
// ---------------------------------------------------------------------------

describe("an answer of Kanboard above a quarter of the budget", () => {
  it.each([
    ["that declares its length", false],
    ["that comes in pieces, without a declared length", true],
  ])("%s is an UPSTREAM_ERROR that says how to narrow the request; it is not asked for again", async (_name, inPieces) => {
    const kanboard = await prepared();
    kanboard.inPieces = inPieces;
    kanboard.results.set("getAllComments", comments(10, 300));
    const { server, port } = await serve(kanboard.url, { limits: { maxUpstreamBytesInFlight: 4_000 } });

    const answer = await callTool(port, LIST_COMMENTS);

    expect(answer).toEqual({
      status: 200,
      isError: true,
      text: `UPSTREAM_ERROR [getAllComments]: ${tooLarge("1000 bytes")}`,
    });
    // getAllComments is a read: a failure of the connection would have been tried three times.
    expect(kanboard.calls).toEqual(["getAllComments"]);
    expect(await until(() => upstreamBytesInFlight(server) === 0)).toBe(true);

    // The same server still serves what is within the limit.
    kanboard.results.set("getAllComments", comments(2, 100));
    const small = await callTool(port, LIST_COMMENTS);
    expect(small.isError).toBe(false);
    expect(small.text).toContain("Ā");
  });

  it("is served by a server whose budget allows it: nothing is cut from a successful result", async () => {
    const kanboard = await prepared();
    kanboard.results.set("getAllComments", comments(10, 300));
    const { port } = await serve(kanboard.url, { limits: { maxUpstreamBytesInFlight: 40_000 } });

    const answer = await callTool(port, LIST_COMMENTS);

    expect(answer.isError).toBe(false);
    expect(answer.text.split("Ā")).toHaveLength(11);
  });
});

// ---------------------------------------------------------------------------
// The budget of all requests
// ---------------------------------------------------------------------------

describe("requests in flight that hold the whole budget", () => {
  it("make one more fail with an UPSTREAM_ERROR that keeps no bytes; it is served once another response is closed", async () => {
    const kanboard = await prepared();
    // Each getMe answer is about 900 bytes: four fit into 4,000, a fifth does not.
    kanboard.results.set("getMe", user(760));
    kanboard.results.set("createComment", 4711);
    const { server, port } = await serve(kanboard.url, { limits: { maxUpstreamBytesInFlight: 4_000 } });
    const holds = [1, 2, 3, 4].map(() => kanboard.hold("createComment"));

    const running = holds.map(() => callTool(port, CREATE_COMMENT));
    await Promise.all(holds.map((hold) => hold.arrived));
    const each = kanboard.sent() / 4;
    expect(each).toBeGreaterThan(800);
    expect(each).toBeLessThan(990);
    expect(upstreamBytesInFlight(server)).toBe(4 * each);

    const fifth = await callTool(port, CREATE_COMMENT);

    expect(fifth).toEqual({ status: 200, isError: true, text: `UPSTREAM_ERROR [getMe]: ${BUSY}` });
    // Asked once, not three times; and nothing was written for it.
    expect(kanboard.calls.filter((method) => method === "getMe")).toHaveLength(5);
    expect(kanboard.calls.filter((method) => method === "createComment")).toHaveLength(4);
    // The request that was refused keeps nothing, also while the others are still in flight.
    await pause(100);
    expect(upstreamBytesInFlight(server)).toBe(4 * each);

    // One of the four is answered (whichever reached Kanboard first), and its response closes.
    holds[0]?.release();
    expect((await Promise.race(running)).isError).toBe(false);
    expect(await until(() => upstreamBytesInFlight(server) === 3 * each)).toBe(true);

    const again = await callTool(port, CREATE_COMMENT);
    expect(again).toEqual({ status: 200, isError: false, text: "Comment 4711 created on task 101." });

    for (const hold of holds) hold.release();
    expect((await Promise.all(running)).map((answer) => answer.isError)).toEqual([false, false, false, false]);
    expect(await until(() => upstreamBytesInFlight(server) === 0)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Every way a request ends
// ---------------------------------------------------------------------------

describe("the bytes of a request are released however it ends", () => {
  it("the client goes away in the middle of an answer of Kanboard: the call to Kanboard ends with it", async () => {
    const kanboard = await prepared();
    kanboard.results.set("getAllComments", comments(10, 300));
    kanboard.stall("getAllComments", 600);
    const { server, port } = await serve(kanboard.url);

    const client = silentClient(port, LIST_COMMENTS);
    expect(await until(() => upstreamBytesInFlight(server) === 600)).toBe(true);

    client.destroy();

    expect(await until(() => upstreamBytesInFlight(server) === 0)).toBe(true);
    expect(await until(() => kanboard.abandoned() === 1)).toBe(true);
  });

  it("the client goes away while a later call to Kanboard is pending", async () => {
    const kanboard = await prepared();
    kanboard.results.set("getMe", user(500));
    const hold = kanboard.hold("createComment");
    const { server, port } = await serve(kanboard.url);

    const client = silentClient(port, CREATE_COMMENT);
    await hold.arrived;
    expect(upstreamBytesInFlight(server)).toBe(kanboard.sent());
    expect(kanboard.sent()).toBeGreaterThan(500);

    client.destroy();

    expect(await until(() => upstreamBytesInFlight(server) === 0)).toBe(true);
    hold.release();
  });

  it("the client does not take its answer: the time limit for taking it ends the request", async () => {
    const kanboard = await prepared();
    // 5.8 million characters: more than a connection buffers for a client that does not read,
    // and still an answer of Kanboard the server reads (6 MiB with the default budget).
    kanboard.results.set("getAllComments", comments(100, 58_000));
    const { server, port } = await serve(kanboard.url, { limits: { responseFlushTimeoutMs: 1_000 } });

    silentClient(port, LIST_COMMENTS);

    expect(await until(() => kanboard.sent() > 5.5 * MIB && upstreamBytesInFlight(server) === kanboard.sent())).toBe(true);
    // Still held a moment later: the answer is written, but nobody takes it.
    await pause(300);
    expect(upstreamBytesInFlight(server)).toBe(kanboard.sent());
    expect(await until(() => upstreamBytesInFlight(server) === 0)).toBe(true);
  });

  it("the server shuts down and the grace period ends before Kanboard has answered", async () => {
    const kanboard = await prepared();
    kanboard.results.set("getMe", user(500));
    const hold = kanboard.hold("createComment");
    const { server, port } = await serve(kanboard.url);

    silentClient(port, CREATE_COMMENT);
    await hold.arrived;
    expect(upstreamBytesInFlight(server)).toBe(kanboard.sent());

    await closeGracefully(server, 100);

    expect(await until(() => upstreamBytesInFlight(server) === 0, 1_000)).toBe(true);
    hold.release();
  });

  it("the handler of the request fails while it holds bytes", async () => {
    const kanboard = await prepared();
    kanboard.results.set("getMe", user(500));
    const hold = kanboard.hold("createComment");
    const { server, port } = await serve(kanboard.url);
    // Called with the transport it was taken from (`apply` below).
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const handle = StreamableHTTPServerTransport.prototype.handleRequest;
    let heldWhenItFailed = -1;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(StreamableHTTPServerTransport.prototype, "handleRequest").mockImplementation(async function (
      this: StreamableHTTPServerTransport,
      ...args
    ) {
      // The request runs as it would, up to its second call to Kanboard; then its handler fails.
      void handle.apply(this, args).catch(() => undefined);
      await hold.arrived;
      heldWhenItFailed = upstreamBytesInFlight(server);
      throw new Error("the handler failed");
    });

    const answer = await callTool(port, CREATE_COMMENT);

    expect(answer.status).toBe(500);
    expect(heldWhenItFailed).toBe(kanboard.sent());
    expect(heldWhenItFailed).toBeGreaterThan(500);
    expect(await until(() => upstreamBytesInFlight(server) === 0)).toBe(true);
    hold.release();
  });

  it("Kanboard fails after it has answered an earlier call of the request", async () => {
    const kanboard = await prepared();
    kanboard.results.set("getMe", user(500));
    kanboard.statuses.set("createComment", 500);
    const { server, port } = await serve(kanboard.url);

    const answer = await callTool(port, CREATE_COMMENT);

    expect(answer).toEqual({ status: 200, isError: true, text: "UPSTREAM_ERROR [createComment]: HTTP 500 error" });
    expect(await until(() => upstreamBytesInFlight(server) === 0)).toBe(true);
  });

  it("an answer of Kanboard is refused in the middle: what was read of it is given back at once", async () => {
    const kanboard = await prepared();
    // Kanboard sends 256 bytes at a time. Four requests hold most of 8,000 bytes; the answer to
    // one more is within the 2,000 bytes one answer may have, but only its beginning fits.
    kanboard.inPieces = true;
    kanboard.results.set("getMe", user(1_700));
    const { server, port } = await serve(kanboard.url, { limits: { maxUpstreamBytesInFlight: 8_000 } });
    const holds = [1, 2, 3, 4].map(() => kanboard.hold("createComment"));
    const holding = holds.map(() => callTool(port, CREATE_COMMENT));
    await Promise.all(holds.map((hold) => hold.arrived));
    const held = upstreamBytesInFlight(server);
    const result = comments(1, 1_250);
    const size = Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
    expect(held).toBe(kanboard.sent());
    expect(8_000 - held).toBeGreaterThan(256);
    expect(size).toBeGreaterThan(8_000 - held);
    expect(size).toBeLessThanOrEqual(2_000);

    kanboard.results.set("getAllComments", result);
    const refused = await callTool(port, LIST_COMMENTS);

    expect(refused.text).toBe(`UPSTREAM_ERROR [getAllComments]: ${BUSY}`);
    expect(upstreamBytesInFlight(server)).toBe(held);
    for (const hold of holds) hold.release();
    await Promise.all(holding);
  });
});

// ---------------------------------------------------------------------------
// Delegated mode
// ---------------------------------------------------------------------------

describe("a request on behalf of a person (delegated mode)", () => {
  const ON_BEHALF_OF_ANNA = { Authorization: basicOf(SERVICE), [ON_BEHALF_OF]: String(ANNA.id) };
  const LIST_TASKS = toolCall("list_tasks", { project_id: P1 });

  async function delegatedServer(
    limits: HttpServerOptions["limits"] = {},
  ): Promise<{ fake: FakeKanboardAcl; server: Server; port: number }> {
    const fake = await startFakeKanboardAcl(dataset());
    kanboards.push(fake);
    const { server, port } = await serve(fake.url, {
      delegation: { users: DELEGATES, cacheSeconds: 60, cache: new VisibilityCache() },
      limits,
    });
    return { fake, server, port };
  }

  it("counts the answers to the lookup of the person's projects, and releases them with the response", async () => {
    const { fake, server, port } = await delegatedServer();
    let arrived: () => void = () => undefined;
    let release: () => void = () => undefined;
    const atSecondTrip = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    fake.beforeTrip = async () => {
      // The second round trip of the lookup: the roles of the person, project by project.
      if (fake.trips.length !== 2) return;
      arrived();
      await released;
    };

    const running = callTool(port, LIST_TASKS, ON_BEHALF_OF_ANNA);
    await atSecondTrip;

    // Only the first batch of the lookup has been answered so far: who the account is, and its projects.
    expect(fake.trips).toEqual([["getMe", "getMyProjects"], expect.arrayContaining(["getProjectUserRole"])]);
    const afterFirstBatch = upstreamBytesInFlight(server);
    expect(afterFirstBatch).toBeGreaterThan(0);

    release();
    const answer = await running;

    expect(answer.isError).toBe(false);
    expect(answer.text).toContain("ALPHA-OPEN");
    expect(await until(() => upstreamBytesInFlight(server) === 0)).toBe(true);
  });

  it("fails closed when the lookup answers more than the cap: no data, and the lookup is not repeated", async () => {
    const { fake, server, port } = await delegatedServer({ maxUpstreamBytesInFlight: 40 });

    const answer = await callTool(port, LIST_TASKS, ON_BEHALF_OF_ANNA);

    expect(answer).toEqual({ status: 200, isError: true, text: `UPSTREAM_ERROR [getMe]: ${tooLarge("10 bytes")}` });
    expect(fake.trips).toEqual([["getMe", "getMyProjects"]]);
    expect(await until(() => upstreamBytesInFlight(server) === 0)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// The operator's setting
// ---------------------------------------------------------------------------

describe("KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB on a server started from the environment", () => {
  it("is the budget: an answer above a quarter of it is refused, and the listening line names it", async () => {
    const kanboard = await prepared();
    // 2.6 MiB: above the 2 MiB a budget of 8 MiB allows for one answer, far below the default.
    kanboard.results.set("getAllComments", comments(42, 65_000));
    const started = await startHttpChild({ KANBOARD_URL: kanboard.url, KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB: "8" });
    try {
      const answer = await callTool(started.port, LIST_COMMENTS);

      expect(answer).toEqual({
        status: 200,
        isError: true,
        text: `UPSTREAM_ERROR [getAllComments]: ${tooLarge("2 MiB")}`,
      });
      const listening = started.stderr().split("\n").find((line) => line.includes("listening (http transport)")) ?? "{}";
      expect(JSON.parse(listening)).toMatchObject({ upstream_budget_mb: 8, max_in_flight: 32 });
    } finally {
      started.child.kill("SIGKILL");
    }
  }, 60_000);
});
