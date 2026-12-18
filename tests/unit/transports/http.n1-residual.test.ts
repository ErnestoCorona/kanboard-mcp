/**
 * Probe of the re-verification of 2e3c721 (T13, finding N1), kept as a test:
 * a body that stays within the limits of a request must not exhaust a 512 MB
 * heap either.
 *
 * The probe as it was written, for a limit of 20,000 JSON values: about 115
 * objects whose member names are array indices, sized so that V8 keeps a holey
 * backing store for each (5.6 MiB parsed from 177 KiB of text), and a JSON-RPC
 * id of 870 KiB with one character outside Latin-1 (a two-byte string, echoed
 * in the answer). It took 5.9 MiB of heap per request in flight (finding B1).
 *
 * Changed with T15, which lowered the limit to 5,000 values and limited a
 * string id to 256 characters. The generator `holeObjects` is unchanged, but:
 *
 * - it is given the limit of the server (`maxJsonValues - 20`, as 19,980 was
 *   20,000 - 20), so the objects still spend all the values a body may hold;
 * - the id is as long as an id may be (256 characters, one outside Latin-1),
 *   and what is left of the megabyte is a two-byte string in `params._meta`
 *   instead of the id. The body is therefore still within EVERY limit and is
 *   served, not refused: the first test says so, and the burst checks that
 *   bodies were answered `200`;
 * - a third test holds 30 such requests in flight and measures what each one
 *   keeps on the heap.
 */

import { describe, it, expect } from "vitest";
import { get as httpGet } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { PassThrough } from "node:stream";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import pino from "pino";
import { createHttpServer } from "../../../src/transports/http.js";
import { checkJsonShape } from "../../../src/transports/json-shape.js";
import { DEFAULT_HTTP_LIMITS } from "../../../src/transports/http-shared.js";
import { startFakeKanboard, type FakeUser, type Hold } from "./fake-kanboard.js";
import { startHttpChild } from "./http-child.js";

const MIB = 1024 * 1024;
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Objects with only index keys: n members cost n + 1 counted values and up to 9 * capacity(n) element slots. */
function holeObjects(budget: number): string {
  const parts: string[] = [];
  let left = budget;
  while (left > 3) {
    let best = 1;
    let bestLength = 35;
    for (let n = Math.min(left - 1, 12_000); n >= 1; n--) {
      const need = n + (n >> 1);
      let capacity = 4;
      while (capacity < need) capacity *= 2;
      const length = 9 * capacity - 1;
      if (length / (n + 1) > bestLength / (best + 1)) {
        best = n;
        bestLength = length;
      }
    }
    const members = Array.from({ length: best - 1 }, (_, i) => `"${String(i)}":1`);
    members.push(`"${String(bestLength - 1)}":1`);
    parts.push(`{${members.join(",")}}`);
    left -= best + 1;
  }
  return `[${parts.join(",")}]`;
}

/** The id is as long as an id may be; a character outside Latin-1 makes it two bytes per character. */
const LONGEST_ID = `Ā${"i".repeat(DEFAULT_HTTP_LIMITS.maxIdLength - 1)}`;

/**
 * A body of exactly 1 MiB within every limit: the values spent on holey
 * objects, the longest id, and the rest a two-byte string.
 *
 * @param frame - The message, with `@ID` for the id, `@HOLES` for the objects and `@` for the filler.
 */
function withinLimits(frame: string): string {
  const holes = holeObjects(DEFAULT_HTTP_LIMITS.maxJsonValues - 20);
  const framed = frame.replace("@ID", JSON.stringify(LONGEST_ID)).replace("@HOLES", holes);
  return framed.replace("@", "a".repeat(MIB - Buffer.byteLength(framed) + 1));
}

function costlyBody(method: string): string {
  return withinLimits(`{"jsonrpc":"2.0","id":@ID,"method":"${method}","params":{"_meta":{"h":@HOLES,"s":"Ā@"}}}`);
}

describe("a body within the JSON limits from a caller without valid credentials (N1, re-verification)", () => {
  it("is within every limit and exactly 1 MiB", () => {
    const body = costlyBody("tools/list");
    const message = JSON.parse(body) as { id: string; params: { _meta: { h: unknown[]; s: string } } };

    expect(Buffer.byteLength(body)).toBe(DEFAULT_HTTP_LIMITS.maxBodyBytes);
    expect(checkJsonShape(body, DEFAULT_HTTP_LIMITS.maxJsonValues, DEFAULT_HTTP_LIMITS.maxJsonDepth)).toBe("ok");
    // It spends the values it may hold: 20 fewer would not be enough.
    expect(checkJsonShape(body, DEFAULT_HTTP_LIMITS.maxJsonValues - 20, DEFAULT_HTTP_LIMITS.maxJsonDepth)).toBe("too_many_values");
    expect(message.id).toHaveLength(DEFAULT_HTTP_LIMITS.maxIdLength);
    expect(message.params._meta.s.length).toBeGreaterThan(900 * 1024);
  });

  it.each(["tools/list", "ping"])("does not exhaust a 512 MB heap: 250 connections, 1 MiB each, %s", async (method) => {
    // Started again on another port if another test file took the one that was chosen (`startHttpChild`).
    // KANBOARD_URL is never called: tools/list and ping make no Kanboard call.
    const { port, child, stderr, exited } = await startHttpChild(
      { KANBOARD_URL: "http://127.0.0.1:9" },
      ["--max-old-space-size=512"],
    );
    const sockets: Socket[] = [];
    /** The head of each answer, as far as it arrived with the first bytes. */
    const answered: string[] = [];
    try {
      const body = Buffer.from(costlyBody(method), "utf8");
      const head =
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n" +
        "Accept: application/json, text/event-stream\r\n" +
        `Authorization: Basic ${Buffer.from("mallory:made-up").toString("base64")}\r\n` +
        `Content-Length: ${String(body.length)}\r\n\r\n`;
      const request = Buffer.concat([Buffer.from(head, "latin1"), body]);
      for (let i = 0; i < 250; i++) {
        const socket = connect(port, "127.0.0.1", () => {
          socket.write(request);
        });
        socket.once("data", (chunk: Buffer) => {
          answered.push(chunk.toString("latin1", 0, 400));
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
      // The bodies were served, not refused: the result (200) is among the answers, and no
      // answer is a refusal of the transport (a JSON answer other than 200 and the 503 above the
      // cap of requests in flight). An answer without JSON is not counted: on a machine that is
      // overloaded, Node's own parser answers some connections `400 Bad Request` by itself.
      const statuses = answered.map((head) => head.slice(0, 12));
      const refused = answered.filter(
        (head) => head.includes("application/json") && !head.startsWith("HTTP/1.1 200") && !head.startsWith("HTTP/1.1 503"),
      );
      expect(statuses).toContain("HTTP/1.1 200");
      expect(refused).toEqual([]);
    } finally {
      for (const socket of sockets) socket.destroy();
      child.kill("SIGKILL");
    }
  }, 60_000);

  it("keeps less than 4.5 MiB on the heap per request while 30 of them are in flight", async () => {
    const alice: FakeUser = { id: 11, username: "alice", token: "alice-n1-residual-token-012", name: "Alice", projectIds: [7] };
    const kanboard = await startFakeKanboard([alice], [{ id: 7, name: "Alpha", identifier: "ALPHA", tasks: ["one"] }]);
    const server = createHttpServer({
      version: "9.9.9-test",
      kanboardUrl: kanboard.url,
      timeoutMs: 30_000,
      logger: pino({ level: "silent" }, new PassThrough()),
    });
    const port = await new Promise<number>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        resolve((server.address() as AddressInfo).port);
      });
    });
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    const collect = (): number => {
      gc();
      gc();
      return process.memoryUsage().heapUsed;
    };
    const inFlight = 30;
    // A tool that calls Kanboard, so that the request stays in flight until the test lets it go.
    const body = Buffer.from(
      withinLimits(
        '{"jsonrpc":"2.0","id":@ID,"method":"tools/call","params":{"name":"list_projects","arguments":{},"_meta":{"h":@HOLES,"s":"Ā@"}}}',
      ),
      "utf8",
    );
    expect(body.length).toBe(DEFAULT_HTTP_LIMITS.maxBodyBytes);
    const send = async (): Promise<number> => {
      const res = await fetch(`http://127.0.0.1:${String(port)}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Basic ${Buffer.from(`${alice.username}:${alice.token}`).toString("base64")}`,
        },
        body,
      });
      await res.arrayBuffer();
      return res.status;
    };
    try {
      const idle = collect();
      const holds: Hold[] = Array.from({ length: inFlight }, () => kanboard.hold((c) => c.method === "getMyProjects"));
      const answers = holds.map(() => send());
      await Promise.all(holds.map((hold) => hold.arrived)); // all 30 are in flight

      const perRequest = (collect() - idle) / inFlight;
      for (const hold of holds) hold.release();
      const statuses = await Promise.all(answers);
      await pause(100);
      const left = collect() - idle;

      expect(statuses).toEqual(holds.map(() => 200));
      // Measured: 3.1 MiB (the megabyte, two bytes per character, and 1.0 MiB of backing stores); at the
      // limit of 20,000 values, with the megabyte as the id, it was 5.9 MiB.
      expect(perRequest).toBeGreaterThan(2 * MIB);
      expect(perRequest).toBeLessThan(4.5 * MIB);
      expect(left).toBeLessThan(16 * MIB);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
      await kanboard.close();
    }
  }, 60_000);
});
