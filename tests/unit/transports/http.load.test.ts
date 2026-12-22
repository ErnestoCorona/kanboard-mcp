/**
 * What a caller can make the HTTP transport hold, start or keep running
 * (T12, findings F1-F5 of the T7 verification):
 *
 * - one request in flight per connection: a pipelined request is never
 *   executed, and its connection is closed after the answer in flight;
 * - a cap on the `/mcp` requests being executed;
 * - a time limit for an answer the client does not read;
 * - the Kanboard calls of a request end with the request (client gone, end of
 *   the shutdown grace period);
 * - a redirect of the Kanboard endpoint is not followed.
 *
 * Every assertion counts calls, answers and connections; none measures memory.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { EventEmitter } from "node:events";
import { Agent, createServer as createPlainServer, request as httpRequest, type Server } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { PassThrough } from "node:stream";
import pino from "pino";
import { ApiClient } from "../../../src/handler/api-client.js";
import {
  createHttpServer,
  serveUntilSignal,
  SHUTDOWN_GRACE_MS,
  type HttpServerOptions,
} from "../../../src/transports/http.js";
import {
  startFakeKanboard,
  type FakeCall,
  type FakeKanboard,
  type FakeUser,
  type Hold,
} from "./fake-kanboard.js";
import { startHttpChild } from "./http-child.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const ALICE: FakeUser = {
  id: 11,
  username: "alice",
  token: "alice-load-token-0123456789",
  name: "Alice Example",
  projectIds: [7],
};
const AUTHORIZATION = `Basic ${Buffer.from(`${ALICE.username}:${ALICE.token}`, "utf8").toString("base64")}`;
const BUSY_MESSAGE = "Server busy: too many requests are being served. Retry in a moment.";

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait until `check` holds; `false` when it does not within `ms`. */
async function until(check: () => boolean, ms = 3_000): Promise<boolean> {
  const end = performance.now() + ms;
  while (!check()) {
    if (performance.now() > end) return false;
    await pause(10);
  }
  return true;
}

/** Wait for a held Kanboard call; fail with `why` instead of hanging when it never comes. */
async function arrival(hold: Hold, why: string): Promise<FakeCall> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(why));
    }, 5_000);
  });
  try {
    return await Promise.race([hold.arrived, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const toolCall = (name: string, args: Record<string, unknown> = {}): string =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });

/** The bytes of one keep-alive request to `/mcp`. */
function mcpRequest(body: string, authorization: string | null = AUTHORIZATION): string {
  return [
    "POST /mcp HTTP/1.1",
    "Host: 127.0.0.1",
    "Content-Type: application/json",
    "Accept: application/json, text/event-stream",
    ...(authorization === null ? [] : [`Authorization: ${authorization}`]),
    `Content-Length: ${String(Buffer.byteLength(body))}`,
    "",
    body,
  ].join("\r\n");
}

const HEALTH_REQUEST = "GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n";

const statuses = (text: string): string[] =>
  [...text.matchAll(/HTTP\/1\.1 (\d{3})/g)].map((m) => m[1] ?? "");

const methodsSince = (index: number, of: FakeKanboard = kanboard): string[] =>
  of.calls.slice(index).map((c) => c.method);

const isMethod = (method: string) => (call: FakeCall): boolean => call.method === method;

// ---------------------------------------------------------------------------
// Servers
// ---------------------------------------------------------------------------

let kanboard: FakeKanboard;
const servers: Server[] = [];

type LogLine = Record<string, unknown>;

interface Started {
  server: Server;
  port: number;
  /** Every log line the server wrote so far (level info and above). */
  logs: () => LogLine[];
}

async function start(extra: Partial<HttpServerOptions> = {}, kanboardUrl = kanboard.url): Promise<Started> {
  const chunks: string[] = [];
  const stream = new PassThrough();
  stream.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));
  const server = createHttpServer({
    version: "9.9.9-test",
    kanboardUrl,
    timeoutMs: 5_000,
    logger: pino({ level: "info" }, stream),
    ...extra,
  });
  servers.push(server);
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
  return {
    server,
    port,
    logs: () =>
      chunks
        .join("")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as LogLine),
  };
}

function stop(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
    server.closeAllConnections();
  });
}

function connections(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.getConnections((err, count) => {
      if (err === null) resolve(count);
      else reject(err);
    });
  });
}

/** A raw connection: what the server sent so far, and whether it has closed. */
interface Wire {
  socket: Socket;
  text: () => string;
  isClosed: () => boolean;
}

/** Open a connection. `reading: false` is a client that never reads what it is sent. */
function open(port: number, reading = true): Promise<Wire> {
  return new Promise((resolve, reject) => {
    let text = "";
    let closed = false;
    const socket = connect(port, "127.0.0.1", () => {
      resolve({ socket, text: () => text, isClosed: () => closed });
    });
    if (reading) {
      socket.on("data", (chunk: Buffer) => {
        text += chunk.toString("latin1");
      });
    } else {
      socket.pause();
    }
    socket.on("close", () => {
      closed = true;
    });
    socket.on("error", reject);
  });
}

interface Answer {
  status: number;
  headers: Headers;
  text: string;
}

async function post(port: number, body: string, authorization: string | null = AUTHORIZATION): Promise<Answer> {
  const res = await fetch(`http://127.0.0.1:${String(port)}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(authorization === null ? {} : { Authorization: authorization }),
    },
    body,
  });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

beforeAll(async () => {
  kanboard = await startFakeKanboard(
    [ALICE],
    [{ id: 7, name: "Alpha of alice", identifier: "ALPHA", tasks: ["alice task one"] }],
  );
});

afterAll(async () => {
  await Promise.all(servers.map(stop));
  await kanboard.close();
});

// ---------------------------------------------------------------------------
// F1: one request in flight per connection
// ---------------------------------------------------------------------------

describe("pipelined requests", () => {
  it("executes only the first of ten requests written at once, answers it and closes the connection", async () => {
    const { port, logs } = await start();
    const hold = kanboard.hold(isMethod("getMyProjects"));
    const from = kanboard.calls.length;
    const wire = await open(port);

    wire.socket.write(mcpRequest(toolCall("list_projects")).repeat(10));
    await arrival(hold, "the first request never reached Kanboard");
    await pause(300);
    const whileHeld = kanboard.calls.length - from;
    hold.release();
    const closed = await until(wire.isClosed);
    await pause(200);

    expect(whileHeld).toBe(1);
    expect(methodsSince(from)).toEqual(["getMyProjects"]);
    expect(closed).toBe(true);
    expect(statuses(wire.text())).toEqual(["200"]);
    expect(wire.text().toLowerCase()).toContain("connection: close");
    expect(wire.text()).toContain("Alpha of alice");
    // One access line, for the request that was served; one warning for the connection.
    const lines = logs();
    expect(lines.filter((line) => line["msg"] === "http request")).toHaveLength(1);
    expect(lines.filter((line) => line["level"] === 40)).toHaveLength(1);
    expect(JSON.stringify(lines)).not.toContain(ALICE.token);
  });

  it("executes at most one of the requests written behind a refused one, and closes the connection", async () => {
    const { port } = await start();
    const from = kanboard.calls.length;
    const wire = await open(port);

    // The 401 is out completely before Node reads on, so the request behind it
    // may be served like the next request of a keep-alive client. Whatever
    // comes while that one is in flight is not.
    wire.socket.write(
      mcpRequest(toolCall("list_projects"), null) + mcpRequest(toolCall("list_projects")).repeat(9),
    );
    const closed = await until(wire.isClosed);
    await pause(200);

    expect(closed).toBe(true);
    const answers = statuses(wire.text());
    expect(answers[0]).toBe("401");
    expect(answers.length).toBeLessThanOrEqual(2);
    expect(kanboard.calls.length - from).toBeLessThanOrEqual(1);
  });

  it("never serves /healthz as a pipelined request either", async () => {
    const { port } = await start();
    const wire = await open(port);

    // The second request could wait for the first answer to go out; with more
    // behind it, the client is pipelining and none of them is served.
    wire.socket.write(HEALTH_REQUEST.repeat(5));
    const closed = await until(wire.isClosed);

    expect(closed).toBe(true);
    expect(statuses(wire.text())).toEqual(["200"]);
  });

  it("serves a request that arrives while the previous answer is written but not yet out, once it is out", async () => {
    // A client that waits for each answer can still be ahead of the server: it may have the
    // whole answer, and send its next request, before the server has learned that the answer
    // went out. Two requests in one piece, the first answered at once, are that situation:
    // the second must wait for the first answer, not be thrown away.
    const { port, logs } = await start();
    const from = kanboard.calls.length;
    const wire = await open(port);

    wire.socket.write(HEALTH_REQUEST + mcpRequest(toolCall("list_projects")));
    const answered = await until(() => statuses(wire.text()).length === 2);
    await pause(100);
    const stillOpen = !wire.isClosed();
    // The connection is an ordinary keep-alive connection afterwards.
    wire.socket.write(mcpRequest(toolCall("list_projects")));
    const answeredAgain = await until(() => statuses(wire.text()).length === 3);
    wire.socket.destroy();

    expect(answered).toBe(true);
    expect(stillOpen).toBe(true);
    expect(answeredAgain).toBe(true);
    expect(statuses(wire.text())).toEqual(["200", "200", "200"]);
    expect(wire.text().toLowerCase()).not.toContain("connection: close");
    expect(methodsSince(from)).toEqual(["getMyProjects", "getMyProjects"]);
    expect(logs().filter((line) => line["level"] === 40)).toEqual([]);
    expect(logs().filter((line) => line["msg"] === "http request")).toHaveLength(2);
  });

  it("does not serve a request that waits behind an answer that closes the connection", async () => {
    const { port } = await start();
    const from = kanboard.calls.length;
    const wire = await open(port);
    const closing = "GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n";

    const begun = performance.now();
    wire.socket.write(closing + mcpRequest(toolCall("list_projects")));
    const closed = await until(wire.isClosed);
    const elapsed = performance.now() - begun;
    await pause(200);

    expect(closed).toBe(true);
    // Closed with the answer, not by a timeout later.
    expect(elapsed).toBeLessThan(1_000);
    expect(statuses(wire.text())).toEqual(["200"]);
    expect(kanboard.calls.length).toBe(from);
  });

  it("cuts a connection at once that sends a burst of requests behind one in flight, and cancels that one", async () => {
    const { port } = await start();
    const hold = kanboard.hold(isMethod("getMyProjects"));
    const from = kanboard.calls.length;
    const cancelledBefore = kanboard.abandoned();
    const wire = await open(port);

    wire.socket.write(mcpRequest(toolCall("list_projects")));
    await arrival(hold, "the first request never reached Kanboard");
    wire.socket.write(HEALTH_REQUEST.repeat(500));
    // The call to Kanboard is still held: only the burst can have closed the connection.
    const closed = await until(wire.isClosed);
    const cancelled = await until(() => kanboard.abandoned() > cancelledBefore);
    hold.release();
    await pause(500);

    expect(closed).toBe(true);
    expect(cancelled).toBe(true);
    expect(statuses(wire.text())).toEqual([]);
    expect(methodsSince(from)).toEqual(["getMyProjects"]);
  });

  it("executes nothing of a burst that arrives in one piece", async () => {
    const { port } = await start();
    const from = kanboard.calls.length;
    const wire = await open(port);

    wire.socket.write(mcpRequest(toolCall("list_projects")) + HEALTH_REQUEST.repeat(500));
    const closed = await until(wire.isClosed);
    await pause(300);

    expect(closed).toBe(true);
    expect(statuses(wire.text())).toEqual([]);
    expect(kanboard.calls.length).toBe(from);
  });

  it("keeps serving a keep-alive client that sends one request after another: 50 on one connection", async () => {
    const { port, logs } = await start();
    const from = kanboard.calls.length;
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const body = toolCall("list_projects");
    const localPorts = new Set<number | undefined>();
    const answers: number[] = [];

    try {
      for (let i = 0; i < 50; i++) {
        const status = await new Promise<number>((resolve, reject) => {
          const req = httpRequest(
            {
              host: "127.0.0.1",
              port,
              path: "/mcp",
              method: "POST",
              agent,
              headers: {
                "Content-Type": "application/json",
                Accept: "application/json, text/event-stream",
                Authorization: AUTHORIZATION,
                "Content-Length": Buffer.byteLength(body),
              },
            },
            (res) => {
              localPorts.add(res.socket.localPort);
              res.resume();
              res.on("end", () => {
                resolve(res.statusCode ?? 0);
              });
            },
          );
          req.on("error", reject);
          req.end(body);
        });
        answers.push(status);
      }
    } finally {
      agent.destroy();
    }

    expect(answers).toEqual(Array.from({ length: 50 }, () => 200));
    expect(localPorts.size).toBe(1);
    expect(methodsSince(from)).toEqual(Array.from({ length: 50 }, () => "getMyProjects"));
    expect(logs().filter((line) => line["level"] === 40)).toEqual([]);
  });

  it("keeps serving such a client when each answer is too large to be written in one go", async () => {
    // A project name of 2 MiB: every answer is over 4 MiB and leaves the server in several writes.
    const large = await startFakeKanboard(
      [ALICE],
      [{ id: 7, name: "y".repeat(2 * 1024 * 1024), identifier: "LARGE", tasks: [] }],
    );
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const { port, logs } = await start({}, large.url);
      const body = toolCall("list_projects");
      const localPorts = new Set<number | undefined>();
      const answers: [number, boolean][] = [];

      for (let i = 0; i < 8; i++) {
        const answer = await new Promise<[number, boolean]>((resolve, reject) => {
          const req = httpRequest(
            {
              host: "127.0.0.1",
              port,
              path: "/mcp",
              method: "POST",
              agent,
              headers: {
                "Content-Type": "application/json",
                Accept: "application/json, text/event-stream",
                Authorization: AUTHORIZATION,
                "Content-Length": Buffer.byteLength(body),
              },
            },
            (res) => {
              localPorts.add(res.socket.localPort);
              let bytes = 0;
              res.on("data", (chunk: Buffer) => {
                bytes += chunk.length;
              });
              res.on("end", () => {
                resolve([res.statusCode ?? 0, bytes > 4 * 1024 * 1024]);
              });
              res.on("error", reject);
            },
          );
          req.on("error", reject);
          req.end(body);
        });
        answers.push(answer);
      }

      expect(answers).toEqual(Array.from({ length: 8 }, () => [200, true]));
      expect(localPorts.size).toBe(1);
      expect(large.calls).toHaveLength(8);
      expect(logs().filter((line) => line["level"] === 40)).toEqual([]);
      // The server may learn that the last answer went out a moment after the client has it.
      await until(() => logs().filter((line) => line["msg"] === "http request").length === 8);
      const access = logs().filter((line) => line["msg"] === "http request");
      expect(access).toHaveLength(8);
      expect(access.some((line) => "aborted" in line)).toBe(false);
    } finally {
      agent.destroy();
      await large.close();
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------
// F2: requests in flight
// ---------------------------------------------------------------------------

describe("requests being executed at the same time", () => {
  it("refuses one above the cap with 503 and Retry-After, calls Kanboard for none of them, and frees the slot afterwards", async () => {
    const { port } = await start({ limits: { maxInFlightRequests: 2 } });
    const holdOne = kanboard.hold(isMethod("getMyProjects"));
    const holdTwo = kanboard.hold(isMethod("getMyProjects"));

    const first = post(port, toolCall("list_projects"));
    await arrival(holdOne, "the first request never reached Kanboard");
    const second = post(port, toolCall("list_projects"));
    await arrival(holdTwo, "the second request never reached Kanboard");
    const from = kanboard.calls.length;

    const third = await post(port, toolCall("list_projects"));
    const listing = await post(port, JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }));
    // The checks that come before the cap still answer as always: they need no body.
    const anonymous = await post(port, toolCall("list_projects"), null);
    // A body is only measured and parsed for a request that has a slot (T15): without one
    // a batch is answered like any other request above the cap, unparsed.
    const batch = await post(port, "[]");
    const health = await fetch(`http://127.0.0.1:${String(port)}/healthz`);

    expect(third.status).toBe(503);
    expect(third.headers.get("retry-after")).toBe("1");
    expect(third.headers.get("content-type")).toContain("application/json");
    expect(JSON.parse(third.text)).toEqual({
      jsonrpc: "2.0",
      error: { code: -32000, message: BUSY_MESSAGE },
      id: null,
    });
    expect(listing.status).toBe(503);
    expect(anonymous.status).toBe(401);
    expect(batch.status).toBe(503);
    expect(health.status).toBe(200);
    expect(kanboard.calls.length).toBe(from);

    holdOne.release();
    expect((await first).status).toBe(200);
    // A slot is free again: this one is executed (and no hold is left for it).
    const fourth = await post(port, toolCall("list_projects"));
    expect(fourth.status).toBe(200);
    expect(fourth.text).toContain("Alpha of alice");

    holdTwo.release();
    expect((await second).status).toBe(200);
  });

  it("frees the slot of a request whose client went away", async () => {
    const { port } = await start({ limits: { maxInFlightRequests: 1 } });
    const hold = kanboard.hold(isMethod("getMyProjects"));
    const cancelledBefore = kanboard.abandoned();
    const wire = await open(port);

    wire.socket.write(mcpRequest(toolCall("list_projects")));
    await arrival(hold, "the first request never reached Kanboard");
    const refused = await post(port, toolCall("list_projects"));
    wire.socket.destroy();
    // The server has noticed once it has cancelled the call it was making for that client.
    const noticed = await until(() => kanboard.abandoned() > cancelledBefore);
    const next = await post(port, JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }));
    hold.release();

    expect(refused.status).toBe(503);
    expect(noticed).toBe(true);
    expect(next.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// F3: an answer nobody reads
// ---------------------------------------------------------------------------

describe("an answer the client does not read", () => {
  it("closes the connection when the answer is not taken within the limit", async () => {
    // One project with a name of 5.5 MiB: far more than a loopback connection buffers, and still
    // an answer of Kanboard the server reads (one answer may have 6 MiB with the default budget).
    const big = await startFakeKanboard(
      [ALICE],
      [{ id: 7, name: "x".repeat(5.5 * 1024 * 1024), identifier: "BIG", tasks: [] }],
    );
    try {
      const { server, port, logs } = await start({ limits: { responseFlushTimeoutMs: 300 } }, big.url);
      const wire = await open(port, false);

      wire.socket.write(mcpRequest(toolCall("list_projects")));
      const called = await until(() => big.calls.length === 1, 10_000);
      let remaining = await connections(server);
      const end = performance.now() + 10_000;
      while (remaining > 0 && performance.now() < end) {
        await pause(25);
        remaining = await connections(server);
      }

      expect(called).toBe(true);
      expect(remaining).toBe(0);
      // The answer was written, but never delivered. The server stops counting a connection when it
      // destroys it, and writes the access line when the connection reports its close, a moment later.
      const access = (): LogLine[] => logs().filter((line) => line["msg"] === "http request");
      await until(() => access().length > 0);
      expect(access()).toHaveLength(1);
      expect(access()[0]).toMatchObject({ status: 200, aborted: true, user: "alice" });
      wire.socket.destroy();
    } finally {
      await big.close();
    }
  }, 40_000);

  it("leaves an answer alone that is read in time", async () => {
    const { port, logs } = await start({ limits: { responseFlushTimeoutMs: 300 } });

    const answer = await post(port, toolCall("list_projects"));
    await pause(500);

    expect(answer.status).toBe(200);
    expect(answer.text).toContain("Alpha of alice");
    const access = logs().filter((line) => line["msg"] === "http request");
    expect(access).toHaveLength(1);
    expect(access[0]).toMatchObject({ status: 200 });
    expect(access[0]).not.toHaveProperty("aborted");
  });
});

// ---------------------------------------------------------------------------
// F4: the calls of a request end with the request
// ---------------------------------------------------------------------------

describe("a request nobody waits for any more", () => {
  it("makes no further Kanboard call once its client has gone, and does not retry the pending one", async () => {
    const { port } = await start();
    // create_comment asks Kanboard who the caller is (getMe), then writes the comment.
    const hold = kanboard.hold(isMethod("getMe"));
    const from = kanboard.calls.length;
    const cancelledBefore = kanboard.abandoned();
    const wire = await open(port);

    wire.socket.write(mcpRequest(toolCall("create_comment", { task_id: 701, content: "never written" })));
    await arrival(hold, "getMe never reached Kanboard");
    wire.socket.destroy();
    const cancelled = await until(() => kanboard.abandoned() > cancelledBefore);
    hold.release();
    // Longer than both retry pauses of an idempotent call (300 ms, 900 ms).
    await pause(1_500);

    expect(cancelled).toBe(true);
    expect(methodsSince(from)).toEqual(["getMe"]);
  });

  it("cancels a pending Kanboard call when the shutdown grace period ends", async () => {
    const { server, port } = await start();
    const signals = new EventEmitter();
    const logger = pino({ level: "silent" }, new PassThrough());
    const stopped = serveUntilSignal(server, logger, 300, signals);
    const hold = kanboard.hold(isMethod("getMyProjects"));
    const from = kanboard.calls.length;
    const cancelledBefore = kanboard.abandoned();
    const wire = await open(port);

    wire.socket.write(mcpRequest(toolCall("list_projects")));
    await arrival(hold, "the request never reached Kanboard");
    const begun = performance.now();
    signals.emit("SIGTERM");
    await stopped;
    const elapsed = performance.now() - begun;
    const cancelled = await until(() => kanboard.abandoned() > cancelledBefore, 1_000);
    hold.release();
    await pause(1_500);

    expect(elapsed).toBeGreaterThanOrEqual(250);
    expect(elapsed).toBeLessThan(2_000);
    expect(cancelled).toBe(true);
    expect(methodsSince(from)).toEqual(["getMyProjects"]);
    expect(await until(wire.isClosed)).toBe(true);
  });

  it("the process exits within the grace period after SIGTERM while a Kanboard call is pending", async () => {
    const hold = kanboard.hold(isMethod("getMyProjects"));
    // Started again on another port if another test file took the one that was chosen
    // (`startHttpChild`, which fails with the log of the child when the server does not start).
    const { port, child } = await startHttpChild({
      KANBOARD_URL: kanboard.url,
      // Far beyond the grace period: only cancelling the call lets the process end in time.
      KANBOARD_TIMEOUT_MS: "25000",
    });
    let exit: { code: number | null; at: number } | undefined;
    child.once("exit", (code) => {
      exit = { code, at: performance.now() };
    });

    try {
      const wire = await open(port);
      wire.socket.write(mcpRequest(toolCall("list_projects")));
      await arrival(hold, "the request never reached Kanboard");

      const begun = performance.now();
      child.kill("SIGTERM");
      await until(() => exit !== undefined, SHUTDOWN_GRACE_MS + 4_000);

      expect(exit?.code).toBe(0);
      const elapsed = (exit?.at ?? Infinity) - begun;
      expect(elapsed).toBeGreaterThanOrEqual(SHUTDOWN_GRACE_MS - 500);
      expect(elapsed).toBeLessThan(SHUTDOWN_GRACE_MS + 2_500);
    } finally {
      hold.release();
      if (exit === undefined) child.kill("SIGKILL");
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------
// F5: redirects of the Kanboard endpoint
// ---------------------------------------------------------------------------

/** A Kanboard address whose endpoint has moved: it redirects every call to another path of its own. */
interface MovedKanboard {
  url: string;
  /** Requests to the configured endpoint (`/jsonrpc.php`). */
  redirected: () => number;
  /** Requests that followed the redirect, with what they carried. */
  followed: { authorization: string | undefined; body: string }[];
  close: () => Promise<void>;
}

async function startMovedKanboard(): Promise<MovedKanboard> {
  let redirected = 0;
  const followed: MovedKanboard["followed"] = [];
  let url = "";
  const server = createPlainServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      if (req.url === "/jsonrpc.php") {
        redirected++;
        res.writeHead(307, { Location: `${url}/moved-elsewhere/jsonrpc.php` });
        res.end();
        return;
      }
      followed.push({ authorization: req.headers.authorization, body });
      const id = (JSON.parse(body) as { id: number }).id;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result: "1.2.59" }));
    });
  });
  url = await new Promise<string>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}`);
    });
  });
  return { url, redirected: () => redirected, followed, close: () => stop(server) };
}

describe("a Kanboard endpoint that answers with a redirect", () => {
  it("is not followed over HTTP: credentials and body are sent once, and the caller is told why", async () => {
    const moved = await startMovedKanboard();
    try {
      const { port, logs } = await start({}, moved.url);

      const answer = await post(port, toolCall("list_projects"));
      await pause(1_500);

      expect(answer.status).toBe(200);
      expect(answer.text).toContain("UPSTREAM_ERROR");
      expect(answer.text).toContain("redirect");
      expect(answer.text).toContain("KANBOARD_URL");
      // Where Kanboard pointed to is for the operator's log, not for the caller.
      expect(answer.text).not.toContain("moved-elsewhere");
      expect(moved.followed).toEqual([]);
      // Not retried either, although the call is idempotent.
      expect(moved.redirected()).toBe(1);
      const warning = logs().find((line) => line["level"] === 40);
      expect(warning).toMatchObject({ status: 307, location: `${moved.url}/moved-elsewhere/jsonrpc.php` });
      expect(JSON.stringify(logs())).not.toContain(ALICE.token);
    } finally {
      await moved.close();
    }
  });

  it("is still followed by a client built with the defaults, as the stdio transport builds it", async () => {
    const moved = await startMovedKanboard();
    try {
      const client = new ApiClient({
        config: { url: moved.url, apiToken: ALICE.token, mode: "personal", username: ALICE.username },
        logger: pino({ level: "silent" }, new PassThrough()),
      });

      const version = await client.call<string>("getVersion");

      expect(version).toBe("1.2.59");
      expect(moved.redirected()).toBe(1);
      expect(moved.followed).toHaveLength(1);
      expect(moved.followed[0]?.authorization).toBe(AUTHORIZATION);
      expect(JSON.parse(moved.followed[0]?.body ?? "{}")).toMatchObject({ method: "getVersion" });
    } finally {
      await moved.close();
    }
  });
});
