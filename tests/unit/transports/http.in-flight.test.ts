/**
 * What a request costs before it is known to be worth serving (spec S10,
 * finding B1 of the re-verification of T13):
 *
 * - a request takes its slot among the requests in flight BEFORE its body is
 *   measured and parsed, so a request over the cap is answered `503` with its
 *   body unparsed, and no more parsed messages exist than there are slots;
 * - a slot taken for a body that is then refused with `400` is given back;
 * - a JSON-RPC `id` that is a string longer than the limit is refused, and
 *   never echoed.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import pino from "pino";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  createHttpServer,
  DEFAULT_HTTP_LIMITS,
  type HttpServerOptions,
} from "../../../src/transports/http.js";
import { startFakeKanboard, type FakeKanboard, type FakeUser } from "./fake-kanboard.js";
import { startHttpChild } from "./http-child.js";

const ALICE: FakeUser = { id: 11, username: "alice", token: "alice-in-flight-token-01234", name: "Alice", projectIds: [7] };
const basic = (username: string, token: string): string =>
  `Basic ${Buffer.from(`${username}:${token}`, "utf8").toString("base64")}`;
const AS_ALICE = basic(ALICE.username, ALICE.token);
/** Credentials nobody has: all of this holds for a caller Kanboard would refuse. */
const AS_MALLORY = basic("mallory", "made-up");

const BUSY = {
  jsonrpc: "2.0",
  error: { code: -32000, message: "Server busy: too many requests are being served. Retry in a moment." },
  id: null,
};
const ID_TOO_LONG = "Invalid request: the id of the message is too long (limit: 256 characters).";

interface Answer {
  status: number;
  retryAfter: string | null;
  text: string;
  body: {
    id?: unknown;
    result?: Record<string, unknown>;
    error?: { code: number; message: string };
  } | null;
}

let kanboard: FakeKanboard;
const servers: Server[] = [];

async function serve(extra: Partial<HttpServerOptions> = {}): Promise<number> {
  const server = createHttpServer({
    version: "9.9.9-test",
    kanboardUrl: kanboard.url,
    timeoutMs: 5_000,
    logger: pino({ level: "silent" }, new PassThrough()),
    ...extra,
  });
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
}

async function post(port: number, body: string, authorization = AS_MALLORY): Promise<Answer> {
  const res = await fetch(`http://127.0.0.1:${String(port)}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: authorization,
    },
    body,
  });
  const text = await res.text();
  return {
    status: res.status,
    retryAfter: res.headers.get("retry-after"),
    text,
    body: text === "" ? null : (JSON.parse(text) as Answer["body"]),
  };
}

const withId = (id: string, method = "ping"): string => `{"jsonrpc":"2.0","id":${id},"method":"${method}"}`;
const PING = withId("1");
const LIST_PROJECTS = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_projects", arguments: {} } });
/** A `ping` that carries `x` where the MCP SDK accepts anything: in `params._meta`. */
const carrying = (x: string, tag: string): string =>
  `{"jsonrpc":"2.0","id":"${tag}","method":"ping","params":{"_meta":{"x":${x}}}}`;

/** One body for every `400` the transport answers once a body is complete, each unlike any other text. */
function refusedBodies(tag: string): { name: string; body: string; code: number }[] {
  return [
    { name: "too many values", body: carrying(`[${"1,".repeat(DEFAULT_HTTP_LIMITS.maxJsonValues)}1]`, tag), code: -32600 },
    { name: "too deep", body: carrying("[".repeat(80) + "]".repeat(80), tag), code: -32600 },
    { name: "not JSON", body: `{"jsonrpc":"2.0","id":"${tag}","method":`, code: -32700 },
    { name: "a batch", body: `[${carrying("1", tag)}]`, code: -32600 },
    { name: "a string", body: `"${tag}"`, code: -32600 },
    { name: "null", body: `null${" ".repeat(tag.length + 1)}`, code: -32600 },
    { name: "an id that is too long", body: withId(`"${tag}${"i".repeat(257)}"`), code: -32600 },
  ];
}

beforeAll(async () => {
  kanboard = await startFakeKanboard([ALICE], [{ id: 7, name: "Alpha", identifier: "ALPHA", tasks: ["one"] }]);
});

afterEach(() => {
  vi.restoreAllMocks();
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

describe("a request above the cap of requests in flight", () => {
  it("is answered 503 with Retry-After whatever its body holds, and its body is never given to JSON.parse", async () => {
    const port = await serve({ limits: { maxInFlightRequests: 1 } });
    const hold = kanboard.hold((c) => c.method === "getMyProjects");
    const running = post(port, LIST_PROJECTS, AS_ALICE);
    await hold.arrived; // the one slot is taken
    const bodies = [
      ...refusedBodies("over-the-cap"),
      { name: "a served message", body: carrying("1", "over-the-cap-served"), code: 0 },
    ];
    const parse = vi.spyOn(JSON, "parse");
    const parsed = (text: string): boolean => parse.mock.calls.some(([given]) => given === text);
    const handled = vi.spyOn(StreamableHTTPServerTransport.prototype, "handleRequest");

    const answers: Answer[] = [];
    for (const { body } of bodies) answers.push(await post(port, body));
    const seenWhileBusy = bodies.map(({ body }) => parsed(body));
    const handledWhileBusy = handled.mock.calls.length;

    hold.release();
    const first = await running;
    // The same bodies once the slot is free: each gets the answer of its own check, and the spy
    // sees every one of them that passes the shape check. That proves the spy would have seen them.
    const afterwards: Answer[] = [];
    for (const { body } of bodies) afterwards.push(await post(port, body));
    const seenAfterwards = bodies.map(({ body }) => parsed(body));
    parse.mockRestore();

    expect(answers.map((answer) => answer.status)).toEqual(bodies.map(() => 503));
    expect(answers.map((answer) => answer.retryAfter)).toEqual(bodies.map(() => "1"));
    expect(answers.map((answer) => answer.body)).toEqual(bodies.map(() => BUSY));
    expect(seenWhileBusy).toEqual(bodies.map(() => false));
    expect(handledWhileBusy).toBe(0);
    expect(first.status).toBe(200);
    expect(afterwards.map((answer) => answer.status)).toEqual([400, 400, 400, 400, 400, 400, 400, 200]);
    expect(afterwards.map((answer) => answer.body?.error?.code)).toEqual([...refusedBodies("").map((b) => b.code), undefined]);
    // Too many values and too deep are refused by the text alone; everything else was parsed.
    expect(seenAfterwards).toEqual([false, false, true, true, true, true, true, true]);
  });

  it("is still refused first by the checks that need no body: 401 without credentials, 413 for a declared body above the limit", async () => {
    const port = await serve({ limits: { maxInFlightRequests: 1 } });
    const hold = kanboard.hold((c) => c.method === "getMyProjects");
    const running = post(port, LIST_PROJECTS, AS_ALICE);
    await hold.arrived;

    const anonymous = await post(port, PING, "Bearer nothing");
    const tooLarge = await post(port, carrying(`"${"x".repeat(DEFAULT_HTTP_LIMITS.maxBodyBytes)}"`, "big"));
    const health = await fetch(`http://127.0.0.1:${String(port)}/healthz`);
    await health.arrayBuffer();
    hold.release();

    expect(anonymous.status).toBe(401);
    expect(tooLarge.status).toBe(413);
    expect(health.status).toBe(200);
    expect((await running).status).toBe(200);
  });
});

describe("a slot taken for a body that is refused with 400", () => {
  it.each(refusedBodies("one-slot").map((b) => [b.name, b.body, b.code] as const))(
    "is given back: %s, five times on a server with one slot",
    async (_name, body, code) => {
      const port = await serve({ limits: { maxInFlightRequests: 1 } });

      const refused: Answer[] = [];
      for (let i = 0; i < 5; i++) refused.push(await post(port, body));
      const served = await post(port, PING);

      expect(refused.map((answer) => answer.status)).toEqual([400, 400, 400, 400, 400]);
      expect(refused.map((answer) => answer.body?.error?.code)).toEqual([code, code, code, code, code]);
      expect(refused.every((answer) => answer.body?.id === null)).toBe(true);
      expect(served.status).toBe(200);
      expect(served.body).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    },
  );

  it("is given back when 70 such bodies arrive at the same time: none is answered 503, and both slots serve afterwards", async () => {
    const port = await serve({ limits: { maxInFlightRequests: 2 } });
    const bodies = Array.from({ length: 10 }, (_, i) => refusedBodies(`burst-${String(i)}`)).flat();

    const answers = await Promise.all(bodies.map(({ body }) => post(port, body)));
    const holds = [kanboard.hold((c) => c.method === "getMyProjects"), kanboard.hold((c) => c.method === "getMyProjects")];
    const running = [post(port, LIST_PROJECTS, AS_ALICE), post(port, LIST_PROJECTS, AS_ALICE)];
    await Promise.all(holds.map((hold) => hold.arrived)); // both slots are there to be taken
    const third = await post(port, PING);
    for (const hold of holds) hold.release();
    const done = await Promise.all(running);

    expect(answers.map((answer) => answer.status)).toEqual(bodies.map(() => 400));
    expect(done.map((answer) => answer.status)).toEqual([200, 200]);
    expect(third.status).toBe(503);
  });
});

describe("a JSON-RPC id that is a string", () => {
  it("is refused with 400 and -32600 above 256 characters, naming the limit and not echoing the id", async () => {
    const port = await serve();
    const id = `long-id-${"Ā".repeat(300)}`;
    const before = kanboard.calls.length;
    const handled = vi.spyOn(StreamableHTTPServerTransport.prototype, "handleRequest");

    const answer = await post(port, withId(JSON.stringify(id), "tools/list"));

    expect(answer.status).toBe(400);
    expect(answer.body).toEqual({ jsonrpc: "2.0", error: { code: -32600, message: ID_TOO_LONG }, id: null });
    expect(answer.text).not.toContain("long-id-");
    expect(answer.text).not.toContain("Ā");
    // Nothing was built for it, and nothing was asked of Kanboard.
    expect(handled).not.toHaveBeenCalled();
    expect(kanboard.calls.length).toBe(before);
  });

  it("is served and echoed with exactly 256 characters, and refused with one more", async () => {
    const port = await serve();
    const atLimit = "Ā".repeat(256);

    const served = await post(port, withId(JSON.stringify(atLimit)));
    const refused = await post(port, withId(JSON.stringify(`${atLimit}x`)));

    expect(served.status).toBe(200);
    expect(served.body).toEqual({ jsonrpc: "2.0", id: atLimit, result: {} });
    expect(refused.status).toBe(400);
    expect(refused.body?.error).toEqual({ code: -32600, message: ID_TOO_LONG });
  });

  it("is refused whatever else the message is: a tool call, a response, a message without method", async () => {
    const port = await serve();
    const id = JSON.stringify("i".repeat(257));
    const before = kanboard.calls.length;

    const answers = [
      await post(port, `{"jsonrpc":"2.0","id":${id},"method":"tools/call","params":{"name":"list_projects","arguments":{}}}`, AS_ALICE),
      await post(port, `{"jsonrpc":"2.0","id":${id},"result":{}}`),
      await post(port, `{"id":${id}}`),
    ];

    expect(answers.map((answer) => answer.status)).toEqual([400, 400, 400]);
    expect(answers.map((answer) => answer.body?.error?.message)).toEqual([ID_TOO_LONG, ID_TOO_LONG, ID_TOO_LONG]);
    expect(kanboard.calls.length).toBe(before);
  });

  it("names the limit of the server it was sent to", async () => {
    const port = await serve({ limits: { maxIdLength: 8 } });

    const served = await post(port, withId('"12345678"'));
    const refused = await post(port, withId('"123456789"'));

    expect(served.body).toEqual({ jsonrpc: "2.0", id: "12345678", result: {} });
    expect(refused.status).toBe(400);
    expect(refused.body?.error?.message).toBe("Invalid request: the id of the message is too long (limit: 8 characters).");
  });

  it("is 256 characters by default", () => {
    expect(DEFAULT_HTTP_LIMITS.maxIdLength).toBe(256);
  });
});

describe("an id that is not a string", () => {
  it("is served as before when it is a number, however it is written", async () => {
    const port = await serve();

    const small = await post(port, withId("7"));
    const large = await post(port, withId("9007199254740991"));
    const long = await post(port, withId(`1${"0".repeat(300)}.${"0".repeat(300)}e-300`));

    expect(small.body).toEqual({ jsonrpc: "2.0", id: 7, result: {} });
    expect(large.body).toEqual({ jsonrpc: "2.0", id: 9007199254740991, result: {} });
    expect(long.status).toBe(200);
    expect(long.body).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
  });

  it("is left to the MCP SDK when it is null, a fraction, an array or an object, and a message without id is a notification", async () => {
    const port = await serve();
    const sdkRefusal = { jsonrpc: "2.0", error: { code: -32700, message: "Parse error: Invalid JSON-RPC message" }, id: null };

    const nullId = await post(port, withId("null"));
    const fractionId = await post(port, withId("1.5"));
    const arrayId = await post(port, withId(`["${"i".repeat(300)}"]`));
    const objectId = await post(port, withId(`{"id":"${"i".repeat(300)}"}`));
    const notification = await post(port, '{"jsonrpc":"2.0","method":"notifications/initialized"}');

    expect(nullId).toMatchObject({ status: 400, body: sdkRefusal });
    expect(fractionId).toMatchObject({ status: 400, body: sdkRefusal });
    expect(arrayId).toMatchObject({ status: 400, body: sdkRefusal });
    expect(objectId).toMatchObject({ status: 400, body: sdkRefusal });
    expect(notification).toMatchObject({ status: 202, body: null });
  });
});

describe("the number of requests in flight", () => {
  it("is 32 by default", () => {
    expect(DEFAULT_HTTP_LIMITS.maxInFlightRequests).toBe(32);
  });

  it("is 32 on a server started without a limit: the 33rd request is answered 503", async () => {
    const port = await serve();
    const holds = Array.from({ length: 32 }, () => kanboard.hold((c) => c.method === "getMyProjects"));
    const running = holds.map(() => post(port, LIST_PROJECTS, AS_ALICE));
    await Promise.all(holds.map((hold) => hold.arrived));

    const oneMore = await post(port, PING);
    for (const hold of holds) hold.release();
    const done = await Promise.all(running);

    expect(oneMore.status).toBe(503);
    expect(done.map((answer) => answer.status)).toEqual(holds.map(() => 200));
  });

  it("is what KANBOARD_MCP_HTTP_MAX_IN_FLIGHT says on a server started from the environment", async () => {
    // Started again on another port if another test file took the one that was chosen (`startHttpChild`).
    const { port, child, stderr } = await startHttpChild({
      KANBOARD_URL: kanboard.url,
      KANBOARD_MCP_HTTP_MAX_IN_FLIGHT: "2",
    });
    const holds = [kanboard.hold((c) => c.method === "getMyProjects"), kanboard.hold((c) => c.method === "getMyProjects")];
    try {
      const running = holds.map(() => post(port, LIST_PROJECTS, AS_ALICE));
      await Promise.all(holds.map((hold) => hold.arrived));

      const third = await post(port, PING);
      for (const hold of holds) hold.release();
      const done = await Promise.all(running);

      expect(third.status).toBe(503);
      expect(third.retryAfter).toBe("1");
      expect(done.map((answer) => answer.status)).toEqual([200, 200]);
      const listening = stderr().split("\n").find((line) => line.includes("listening (http transport)")) ?? "{}";
      expect(JSON.parse(listening)).toMatchObject({ max_in_flight: 2 });
    } finally {
      for (const hold of holds) hold.release();
      child.kill("SIGKILL");
    }
  }, 60_000);
});
