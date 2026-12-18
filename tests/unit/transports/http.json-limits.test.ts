/**
 * What one JSON body may cost the HTTP transport (spec S10, finding N1 of the
 * T12 re-verification): a body with too many JSON values, or nested too
 * deeply, is refused before it is parsed; a legitimate large message still
 * passes; and the parsed message is released when its response closes,
 * without the MCP SDK ever missing it.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import pino from "pino";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  createHttpServer,
  DEFAULT_HTTP_LIMITS,
  type HttpServerOptions,
} from "../../../src/transports/http.js";
import { checkJsonShape } from "../../../src/transports/json-shape.js";
import { startFakeKanboard, type FakeKanboard, type FakeUser, type Hold } from "./fake-kanboard.js";

const MIB = 1024 * 1024;
const ALICE: FakeUser = { id: 11, username: "alice", token: "alice-json-limits-token-0123", name: "Alice", projectIds: [7] };
const basic = (username: string, token: string): string =>
  `Basic ${Buffer.from(`${username}:${token}`, "utf8").toString("base64")}`;
const AS_ALICE = basic(ALICE.username, ALICE.token);
/** Credentials nobody has: the limits hold for a caller Kanboard would refuse. */
const AS_MALLORY = basic("mallory", "made-up");
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const TOO_MANY_VALUES = "Invalid request: the message has too many JSON values (limit: 5000).";
const TOO_DEEP = "Invalid request: the message is nested too deeply (limit: 64 levels).";

interface Answer {
  status: number;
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

async function post(port: number, body: string | Buffer, authorization = AS_ALICE): Promise<Answer> {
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
  return { status: res.status, body: text === "" ? null : (JSON.parse(text) as Answer["body"]) };
}

async function health(port: number): Promise<number> {
  const res = await fetch(`http://127.0.0.1:${String(port)}/healthz`);
  await res.arrayBuffer();
  return res.status;
}

const message = (method: string, params?: unknown, id: number | null = 1): string =>
  JSON.stringify({ jsonrpc: "2.0", ...(id === null ? {} : { id }), method, ...(params === undefined ? {} : { params }) });
const call = (name: string, args: Record<string, unknown>, id = 1): string =>
  message("tools/call", { name, arguments: args }, id);
/** A `tools/list` that carries `x` where the MCP SDK accepts anything: in `params._meta`. */
const carrying = (x: string): string => `{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"_meta":{"x":${x}}}}`;
/** `n` numbers in an array: with the 3 objects around it and their 3 separators, `n + 7` counted values. */
const numbers = (n: number): string => `[${"1,".repeat(n - 1)}1]`;
const nested = (n: number): string => "[".repeat(n) + "]".repeat(n);
const commentsSince = (index: number): unknown[] =>
  kanboard.calls.slice(index).filter((c) => c.method === "createComment").map((c) => c.params["content"]);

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

describe("a body with too many JSON values", () => {
  it("is refused with 400 and -32600, naming the limit, for a caller without valid credentials", async () => {
    const port = await serve();
    const before = kanboard.calls.length;

    const answer = await post(port, carrying(numbers(4_994)), AS_MALLORY);

    expect(answer.status).toBe(400);
    expect(answer.body).toEqual({ jsonrpc: "2.0", error: { code: -32600, message: TOO_MANY_VALUES }, id: null });
    expect(kanboard.calls.length).toBe(before);
  });

  it("is served with exactly 5,000 values and refused with one more", async () => {
    const port = await serve();
    const atLimit = carrying(numbers(4_993));
    const oneOver = carrying(numbers(4_994));
    expect(DEFAULT_HTTP_LIMITS.maxJsonValues).toBe(5_000);
    expect(checkJsonShape(atLimit, 5_000, 64)).toBe("ok");
    expect(checkJsonShape(atLimit, 4_999, 64)).toBe("too_many_values");

    const served = await post(port, atLimit);
    const refused = await post(port, oneOver);

    expect(served.status).toBe(200);
    expect(served.body?.result?.["tools"]).toBeInstanceOf(Array);
    expect(refused.status).toBe(400);
    expect(refused.body?.error).toEqual({ code: -32600, message: TOO_MANY_VALUES });
  });

  it("is never given to JSON.parse", async () => {
    const port = await serve();
    const refusedBody = carrying(numbers(4_994));
    const servedBody = carrying(numbers(4_993));
    const n1Body = carrying(`[${"[],".repeat(349_000)}[]]`); // the body of finding N1: 1 MiB
    expect(Buffer.byteLength(n1Body)).toBeLessThanOrEqual(DEFAULT_HTTP_LIMITS.maxBodyBytes);
    const parse = vi.spyOn(JSON, "parse");
    const parsed = (text: string): boolean => parse.mock.calls.some(([given]) => given === text);

    const refused = await post(port, refusedBody, AS_MALLORY);
    const n1 = await post(port, n1Body, AS_MALLORY);
    const served = await post(port, servedBody, AS_MALLORY);
    const seen = { refused: parsed(refusedBody), n1: parsed(n1Body), served: parsed(servedBody) };
    parse.mockRestore();

    expect([refused.status, n1.status, served.status]).toEqual([400, 400, 200]);
    expect(n1.body?.error).toEqual({ code: -32600, message: TOO_MANY_VALUES });
    // The body that is served proves the spy sees what the server parses.
    expect(seen).toEqual({ refused: false, n1: false, served: true });
  });

  it("names the limit of the server it was sent to", async () => {
    const port = await serve({ limits: { maxJsonValues: 10, maxJsonDepth: 4 } });

    const served = await post(port, carrying(numbers(3)));
    const tooMany = await post(port, carrying(numbers(4)));
    const tooDeep = await post(port, carrying(nested(2)));

    expect(served.status).toBe(200);
    expect(tooMany.status).toBe(400);
    expect(tooMany.body?.error?.message).toBe("Invalid request: the message has too many JSON values (limit: 10).");
    expect(tooDeep.status).toBe(400);
    expect(tooDeep.body?.error?.message).toBe("Invalid request: the message is nested too deeply (limit: 4 levels).");
  });

  it("leaves the connection usable: the next request on it is served", async () => {
    const port = await serve();
    const request = (body: string): string =>
      [
        "POST /mcp HTTP/1.1",
        "Host: 127.0.0.1",
        "Content-Type: application/json",
        "Accept: application/json, text/event-stream",
        `Authorization: ${AS_ALICE}`,
        `Content-Length: ${String(Buffer.byteLength(body))}`,
        "",
        body,
      ].join("\r\n");
    const socket = connect(port, "127.0.0.1");
    let text = "";
    socket.on("data", (chunk: Buffer) => {
      text += chunk.toString("latin1");
    });
    socket.on("error", () => undefined);
    const statuses = (): string[] => [...text.matchAll(/HTTP\/1\.1 (\d{3})/g)].map((m) => m[1] ?? "");
    try {
      socket.write(request(carrying(numbers(4_994))));
      for (let i = 0; i < 100 && statuses().length < 1; i++) await pause(20);
      socket.write(request(message("ping")));
      for (let i = 0; i < 100 && statuses().length < 2; i++) await pause(20);
      expect(statuses()).toEqual(["400", "200"]);
    } finally {
      socket.destroy();
    }
  });
});

describe("a body that is nested too deeply", () => {
  it("is served 64 levels deep and refused with 400 and -32600 at 65", async () => {
    const port = await serve();
    // The message, `params` and `_meta` are 3 levels; the arrays inside add the rest.
    const atLimit = carrying(nested(61));
    const oneOver = carrying(nested(62));
    expect(checkJsonShape(atLimit, 5_000, 64)).toBe("ok");
    expect(checkJsonShape(atLimit, 5_000, 63)).toBe("too_deep");
    const before = kanboard.calls.length;

    const served = await post(port, atLimit, AS_MALLORY);
    const refused = await post(port, oneOver, AS_MALLORY);

    expect(served.status).toBe(200);
    expect(refused.status).toBe(400);
    expect(refused.body).toEqual({ jsonrpc: "2.0", error: { code: -32600, message: TOO_DEEP }, id: null });
    expect(kanboard.calls.length).toBe(before);
  });

  it("is refused for its depth, not parsed to find that it is not JSON", async () => {
    const port = await serve();
    const body = "[".repeat(100_000);
    const parse = vi.spyOn(JSON, "parse");

    const answer = await post(port, body, AS_MALLORY);
    const parsed = parse.mock.calls.some(([given]) => given === body);
    parse.mockRestore();

    expect(answer.status).toBe(400);
    expect(answer.body?.error).toEqual({ code: -32600, message: TOO_DEEP });
    expect(parsed).toBe(false);
  });
});

describe("what the JSON limits leave alone", () => {
  it("still answers -32700 for a body within the limits that is not JSON", async () => {
    const port = await serve();
    const answer = await post(port, '{"jsonrpc":"2.0","id":1,"method":');
    expect(answer.status).toBe(400);
    expect(answer.body?.error?.code).toBe(-32700);
  });

  it("still answers 413 for a body above the size limit, whatever it holds", async () => {
    const port = await serve();
    const answer = await post(port, carrying(`[${"[],".repeat(360_000)}[]]`), AS_MALLORY);
    expect(answer.status).toBe(413);
  });

  it("serves a tools/call with a 900 KiB string full of commas, brackets and quotes", async () => {
    const port = await serve();
    const content = '[[1,2],{3,4}],"x'.repeat(57_600);
    const body = call("create_comment", { task_id: 701, content });
    expect(content.length).toBe(900 * 1024);
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(DEFAULT_HTTP_LIMITS.maxBodyBytes);
    const before = kanboard.calls.length;

    const answer = await post(port, body);

    expect(answer.status).toBe(200);
    expect(answer.body?.result?.["isError"]).not.toBe(true);
    expect(commentsSince(before)).toEqual([content]);
  });

  /** `n` tasks as `create_tasks_batch` takes them, every one of the 12 fields set. */
  const batchOf = (n: number): string =>
    call("create_tasks_batch", {
      project_id: 7,
      tasks: Array.from({ length: n }, (_, i) => ({
        title: `Task ${String(i)}, with [brackets] and {braces}`,
        description: 'A "quoted" description, with commas, and a backslash \\',
        color_id: "blue",
        date_due: "2026-12-31T00:00:00+01:00",
        owner_id: 11,
        category_id: 3,
        column_id: 2,
        swimlane_id: 1,
        priority: 2,
        score: 5,
        reference: `REF-${String(i)}`,
        date_started: null,
      })),
    });

  it("lets the largest call a tool accepts through: a create_tasks_batch of 100 tasks with 12 fields each is 1,309 values", async () => {
    const port = await serve();
    const body = batchOf(100);
    expect(checkJsonShape(body, 1_309, 64)).toBe("ok");
    expect(checkJsonShape(body, 1_308, 64)).toBe("too_many_values");

    const answer = await post(port, body);

    // Not a refusal of the transport: the message reached the MCP server, and the
    // tool answered it as a tool result.
    expect(answer.status).toBe(200);
    expect(answer.body?.id).toBe(1);
    expect(answer.body?.result?.["content"]).toBeInstanceOf(Array);
  });

  it("still lets three times that through, and refuses five times that (6,509 values), which no tool accepts", async () => {
    const port = await serve();
    const threefold = batchOf(300);
    const fivefold = batchOf(500);
    expect(checkJsonShape(threefold, DEFAULT_HTTP_LIMITS.maxJsonValues, 64)).toBe("ok");
    expect(checkJsonShape(fivefold, 6_509, 64)).toBe("ok");
    expect(checkJsonShape(fivefold, 6_508, 64)).toBe("too_many_values");

    const served = await post(port, threefold);
    const refused = await post(port, fivefold);

    // 300 tasks are above what the tool takes in one call: its input schema says so, as a tool result.
    expect(served.status).toBe(200);
    expect(served.body?.result?.["content"]).toBeInstanceOf(Array);
    expect(refused.status).toBe(400);
    expect(refused.body?.error).toEqual({ code: -32600, message: TOO_MANY_VALUES });
  });
});

// ---------------------------------------------------------------------------
// Release of the parsed message
// ---------------------------------------------------------------------------

/** One message as the MCP SDK was given it. */
interface Watched {
  /** Its own keys when it was handed to the SDK. */
  keysWhenHandled: string[];
  /** Its own keys when its response had closed; `null` while it is open. */
  keysWhenClosed: string[] | null;
}

/**
 * Watch every message the transport hands to the MCP SDK: what it holds when
 * it is handed over, what it holds once its response has closed, and every
 * property anyone still looks up on it after that.
 */
function watchMessages(): { watched: Watched[]; lateReads: string[] } {
  const watched: Watched[] = [];
  const lateReads: string[] = [];
  const proto = StreamableHTTPServerTransport.prototype;
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called with its own `this` below
  const handleRequest = proto.handleRequest;
  vi.spyOn(proto, "handleRequest").mockImplementation(function (
    this: StreamableHTTPServerTransport,
    req: IncomingMessage,
    res: ServerResponse,
    parsedBody?: unknown,
  ): Promise<void> {
    const given = parsedBody as Record<string, unknown>;
    const entry: Watched = { keysWhenHandled: Object.keys(given), keysWhenClosed: null };
    watched.push(entry);
    // Registered after the listeners of the server: it runs when they have run.
    res.once("close", () => {
      entry.keysWhenClosed = Object.keys(given);
      // A lookup of a property the message no longer has ends at its prototype.
      const trap = new Proxy(Object.create(null) as object, {
        get: (_target, key) => {
          lateReads.push(String(key));
          return undefined;
        },
        has: (_target, key) => {
          lateReads.push(String(key));
          return false;
        },
      });
      Object.setPrototypeOf(given, trap);
    });
    return handleRequest.call(this, req, res, parsedBody);
  });
  return { watched, lateReads };
}

/** A request of each kind the server answers, and what its answer must hold. */
function mixed(i: number, id: number): { body: string; check: (answer: Answer) => void } {
  const answered = (answer: Answer): Record<string, unknown> => {
    expect(answer.status).toBe(200);
    expect(answer.body?.id).toBe(id);
    return answer.body?.result ?? {};
  };
  const text = (result: Record<string, unknown>): string =>
    (result["content"] as { text: string }[] | undefined)?.[0]?.text ?? "";
  switch (i % 7) {
    case 0:
      return {
        body: message("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } }, id),
        check: (answer) => {
          expect(answered(answer)["serverInfo"]).toEqual({ name: "kanboard-mcp", version: "9.9.9-test" });
        },
      };
    case 1:
      return {
        body: message("notifications/initialized", undefined, null),
        check: (answer) => {
          expect(answer).toEqual({ status: 202, body: null });
        },
      };
    case 2:
      return {
        body: message("ping", undefined, id),
        check: (answer) => {
          expect(answered(answer)).toEqual({});
        },
      };
    case 3:
      return {
        body: message("tools/list", { _meta: { progressToken: id } }, id),
        check: (answer) => {
          const tools = answered(answer)["tools"] as { name: string }[];
          expect(tools.map((tool) => tool.name)).toContain("list_projects");
        },
      };
    case 4:
      return {
        body: call("list_projects", {}, id),
        check: (answer) => {
          const result = answered(answer);
          expect(result["isError"]).not.toBe(true);
          expect(text(result)).toContain("ALPHA");
        },
      };
    case 5:
      return {
        body: call("create_comment", { task_id: 701, content: `mixed ${String(id)}` }, id),
        check: (answer) => {
          expect(answered(answer)["isError"]).not.toBe(true);
        },
      };
    default:
      return {
        body: call("no_such_tool", { anything: [1, { two: 2 }] }, id),
        check: (answer) => {
          const result = answered(answer);
          expect(result["isError"]).toBe(true);
          expect(text(result)).toContain("no_such_tool");
        },
      };
  }
}

describe("the parsed message is released when its response closes", () => {
  it("is emptied in place once the answer is out, and nothing reads it afterwards", async () => {
    const port = await serve();
    const { watched, lateReads } = watchMessages();

    const answer = await post(port, call("list_projects", {}));
    for (let i = 0; i < 100 && watched[0]?.keysWhenClosed == null; i++) await pause(10);
    await pause(50); // the timers the SDK leaves behind after a response have run

    expect(answer.status).toBe(200);
    expect(watched).toEqual([{ keysWhenHandled: ["jsonrpc", "id", "method", "params"], keysWhenClosed: [] }]);
    expect(lateReads).toEqual([]);
  });

  it("is emptied when the client goes away while its tool is still calling Kanboard, and the call ends quietly", async () => {
    const port = await serve();
    const { watched, lateReads } = watchMessages();
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on("unhandledRejection", onRejection);
    const hold = kanboard.hold((c) => c.method === "getMyProjects");
    const body = call("list_projects", {});
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(
        [
          "POST /mcp HTTP/1.1",
          "Host: 127.0.0.1",
          "Content-Type: application/json",
          "Accept: application/json, text/event-stream",
          `Authorization: ${AS_ALICE}`,
          `Content-Length: ${String(Buffer.byteLength(body))}`,
          "",
          body,
        ].join("\r\n"),
      );
    });
    socket.on("error", () => undefined);
    try {
      await hold.arrived;
      expect(watched[0]?.keysWhenClosed).toBeNull();
      socket.destroy();
      for (let i = 0; i < 100 && watched[0]?.keysWhenClosed == null; i++) await pause(10);
      hold.release();
      await pause(100);

      expect(watched).toEqual([{ keysWhenHandled: ["jsonrpc", "id", "method", "params"], keysWhenClosed: [] }]);
      expect(lateReads).toEqual([]);
      expect(rejections).toEqual([]);
      expect((await post(port, message("ping"))).status).toBe(200);
    } finally {
      socket.destroy();
      hold.release();
      process.off("unhandledRejection", onRejection);
    }
  });

  it("changes no answer: 200 requests of mixed methods one after another", async () => {
    const port = await serve();
    const { watched, lateReads } = watchMessages();
    const before = kanboard.calls.length;

    for (let i = 0; i < 200; i++) {
      const request = mixed(i, 1_000 + i);
      request.check(await post(port, request.body));
    }
    await pause(50);

    expect(watched).toHaveLength(200);
    expect(watched.every((m) => m.keysWhenHandled.length >= 2 && m.keysWhenClosed?.length === 0)).toBe(true);
    expect(lateReads).toEqual([]);
    const comments = Array.from({ length: 200 }, (_, i) => i).filter((i) => i % 7 === 5).map((i) => `mixed ${String(1_000 + i)}`);
    expect(commentsSince(before)).toEqual(comments);
  });

  it("changes no answer: 50 requests of mixed methods at the same time", async () => {
    const port = await serve();
    const { watched, lateReads } = watchMessages();
    const before = kanboard.calls.length;

    const requests = Array.from({ length: 50 }, (_, i) => mixed(i, 5_000 + i));
    const answers = await Promise.all(requests.map((request) => post(port, request.body)));
    answers.forEach((answer, i) => {
      requests[i]?.check(answer);
    });
    await pause(50);

    expect(watched).toHaveLength(50);
    expect(watched.every((m) => m.keysWhenHandled.length >= 2 && m.keysWhenClosed?.length === 0)).toBe(true);
    expect(lateReads).toEqual([]);
    const comments = Array.from({ length: 50 }, (_, i) => i).filter((i) => i % 7 === 5).map((i) => `mixed ${String(5_000 + i)}`);
    expect([...commentsSince(before)].sort()).toEqual([...comments].sort());
  });
});

// ---------------------------------------------------------------------------
// Heap
// ---------------------------------------------------------------------------

/** Collect garbage now, so that the heap in use is what is still reachable. */
function collector(): () => void {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  return () => {
    gc();
    gc();
  };
}

/**
 * A message that spends everything the limits allow: 5,000 counted values on
 * objects that each have a name of their own, 64 levels deep, and the rest of
 * the megabyte one string with a character that makes it take two bytes per
 * character in memory. (Objects whose member names are array indices cost
 * more per value: `http.n1-residual.test.ts` holds those in flight.)
 */
function worstAllowedMeta(seed: number): string {
  const objects = Array.from({ length: 1_642 }, (_, i) => `{"k${String(seed)}_${String(i)}":{}}`).join(",");
  const deep = nested(61);
  const head = `{"o":[${objects}],"d":${deep},"s":"€`;
  const tail = '"}';
  const envelope = Buffer.byteLength(call("list_projects", {})) + 64;
  const filler = MIB - envelope - Buffer.byteLength(head) - tail.length;
  return `${head}${"s".repeat(filler)}${tail}`;
}

describe("150 bodies just under every limit", () => {
  it("are all served, 30 at a time in flight, and leave nothing behind on the heap", async () => {
    const port = await serve();
    const collect = collector();
    // Just under the 32 a server serves at the same time.
    const inFlight = 30;
    const waves = 5;
    // `_meta` is where a message may carry anything; the tool is one that calls Kanboard.
    const worst = (i: number): string =>
      `{"jsonrpc":"2.0","id":${String(i)},"method":"tools/call","params":{"name":"list_projects","arguments":{},"_meta":${worstAllowedMeta(i)}}}`;
    // As bytes, outside the heap that is measured below.
    const bodies = Array.from({ length: inFlight }, (_, i) => Buffer.from(worst(i), "utf8"));
    const sample = worst(0);
    expect(Buffer.byteLength(sample)).toBeGreaterThan(MIB - 256);
    expect(Buffer.byteLength(sample)).toBeLessThanOrEqual(MIB);
    expect(checkJsonShape(sample, 5_000, 64)).toBe("ok");
    expect(checkJsonShape(sample, 4_998, 64)).toBe("too_many_values");
    expect(checkJsonShape(sample, 5_000, 63)).toBe("too_deep");

    collect();
    const idle = process.memoryUsage().heapUsed;
    let peakPerRequest = 0;

    for (let wave = 0; wave < waves; wave++) {
      const holds: Hold[] = bodies.map(() => kanboard.hold((c) => c.method === "getMyProjects"));
      const answers = bodies.map((body) => post(port, body));
      await Promise.all(holds.map((hold) => hold.arrived)); // all 30 are in flight
      collect();
      peakPerRequest = Math.max(peakPerRequest, (process.memoryUsage().heapUsed - idle) / inFlight);
      expect(await health(port)).toBe(200);
      for (const hold of holds) hold.release();
      const done = await Promise.all(answers);
      expect(done.map((answer) => answer.status)).toEqual(bodies.map(() => 200));
      expect(done.map((answer) => answer.body?.id)).toEqual(bodies.map((_, i) => i));
    }

    await pause(100);
    collect();
    const left = process.memoryUsage().heapUsed - idle;
    expect(await health(port)).toBe(200);
    expect((await post(port, message("ping"))).status).toBe(200);
    // Measured: 2.5 MiB per request in flight (the string, twice its length, and the
    // objects); with 20,000 values it was 3.5 MiB, and the body of finding N1 took
    // 13.4 MiB, with no limit to keep it from more.
    expect(peakPerRequest).toBeLessThan(4 * MIB);
    expect(left).toBeLessThan(32 * MIB);
  }, 60_000);
});
