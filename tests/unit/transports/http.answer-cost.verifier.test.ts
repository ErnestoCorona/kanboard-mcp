/**
 * Probes of the independent check of 575b4bf (T16), kept as tests.
 *
 * 1. What a byte of a Kanboard answer costs depends on its text: comments made
 *    of `"` (or `\`) cost more than the 4.1 MiB per MiB the limits state,
 *    because the answer of the server escapes them once in `structuredContent`
 *    and twice in the text block. RED at 575b4bf: 6.1 MiB per MiB.
 * 2. Encoded answers are counted after decompression, and a compression bomb
 *    is dropped at the cap. GREEN at 575b4bf.
 * 3. Delegated mode (S32): a task the person may not see answers like one that
 *    does not exist, also when its answer does not fit. RED at 575b4bf.
 */

import { describe, it, expect, afterEach } from "vitest";
import { createServer, get as httpGet, type Server } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { PassThrough } from "node:stream";
import { gzipSync } from "node:zlib";
import pino from "pino";
import { VisibilityCache } from "../../../src/delegation/visibility.js";
import { createHttpServer, upstreamBytesInFlight, type HttpServerOptions } from "../../../src/transports/http.js";
import { startFakeKanboardAcl } from "../delegation/fake-kanboard-acl.js";
import { ANNA, DELEGATES, SERVICE, dataset } from "../delegation/fixtures.js";
import { startHttpChild } from "./http-child.js";

const MIB = 1024 * 1024;
/**
 * What the limits state for the default budget, with a tenth on top. At 575b4bf: 32 MiB of answers × 4.1.
 * Adapted with T18 to the new default and the measured factor: 24 MiB of answers × 6.1.
 */
const DEFAULT_BUDGET_MIB = 24;
const STATED_HEAP_FOR_FULL_BUDGET = DEFAULT_BUDGET_MIB * 6.1 * 1.1 * MIB;
/** One answer may have a quarter of the budget. */
const ANSWER_CAP = (DEFAULT_BUDGET_MIB / 4) * MIB;

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const listen = (server: Server): Promise<number> =>
  new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
const basic = (username: string, token: string): string => `Basic ${Buffer.from(`${username}:${token}`).toString("base64")}`;
const toolCall = (name: string, args: Record<string, unknown>): string =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
const request = (body: string, headers: Record<string, string>): string =>
  "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n" +
  "Accept: application/json, text/event-stream\r\n" +
  Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join("") +
  `Content-Length: ${String(Buffer.byteLength(body))}\r\n\r\n${body}`;

/** 100 comments whose JSON is just under `bytes`; `text(n)` is a comment that takes about n bytes there. */
function comments(bytes: number, text: (n: number) => string): Record<string, unknown>[] {
  const row = (comment: string): Record<string, unknown> => ({
    id: "1", task_id: "101", user_id: "7", date_creation: "1700000000", date_modification: "1700000000",
    comment, reference: "", visibility: "app-user", username: "alice", name: "Alice", email: null, avatar_path: null,
  });
  const empty = Buffer.byteLength(JSON.stringify(Array.from({ length: 100 }, () => row(""))));
  const comment = text(Math.floor((bytes - empty) / 100));
  return Array.from({ length: 100 }, () => row(comment));
}

async function postTool(port: number, body: string, headers: Record<string, string>): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${String(port)}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body,
  });
  const rpc = (await res.json()) as { result?: { content: { text: string }[] } };
  return rpc.result?.content[0]?.text ?? `HTTP ${String(res.status)}`;
}

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

function serve(kanboardUrl: string, extra: Partial<HttpServerOptions> = {}): Promise<{ server: Server; port: number }> {
  const server = createHttpServer({
    version: "9.9.9-test", kanboardUrl, timeoutMs: 5_000, logger: pino({ level: "silent" }, new PassThrough()), ...extra,
  });
  closers.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return listen(server).then((port) => ({ server, port }));
}

describe("what a byte of a Kanboard answer costs (verifier, T16)", () => {
  it("stays within what the limits state when the comments are made of quotes", async () => {
    // Each comment: one character outside Latin-1, then `"` only. Four answers of just under the cap fill the budget.
    const rows = JSON.stringify(comments(ANSWER_CAP - 8192, (n) => `Ā${'"'.repeat(Math.floor((n - 2) / 2))}`));
    const kanboard = createServer((req, res) => {
      let text = "";
      req.on("data", (chunk: Buffer) => {
        text += chunk.toString("utf8");
      });
      req.on("end", () => {
        const call = JSON.parse(text) as { id: number };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(`{"jsonrpc":"2.0","id":${String(call.id)},"result":${rows}}`);
      });
    });
    const kanboardPort = await listen(kanboard);
    // The child reports its heap in use after a full collection when it is sent SIGUSR2.
    const report =
      "data:text/javascript,process.on('SIGUSR2',()=>{gc();gc();process.stderr.write('LIVE '+process.memoryUsage().heapUsed+'\\n')})";
    const { port, child, stderr, exited } = await startHttpChild(
      { KANBOARD_URL: `http://127.0.0.1:${String(kanboardPort)}` },
      ["--max-old-space-size=512", "--expose-gc", "--import", report],
    );
    const sockets: Socket[] = [];
    const live = async (): Promise<number> => {
      const seen = stderr().split("LIVE ").length;
      child.kill("SIGUSR2");
      for (let i = 0; i < 200 && stderr().split("LIVE ").length === seen; i++) await pause(50);
      return Number(/LIVE (\d+)\n[^L]*$/.exec(stderr())?.[1] ?? Number.NaN);
    };
    try {
      const idle = await live();
      const wire = request(toolCall("list_comments", { task_id: 101, limit: 100 }), { Authorization: basic("alice", "alice-answer-cost-token-01") });
      for (let i = 0; i < 32; i++) {
        const socket = connect(port, "127.0.0.1", () => {
          socket.write(wire);
        });
        socket.pause();
        socket.on("error", () => undefined);
        sockets.push(socket);
      }
      await pause(6_000);
      const held = await live();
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
      expect(exited()).toBe(false);
      expect(health).toBe(200);
      // Observed at 575b4bf: 196 MiB for the 32 MiB of answers (6.1 MiB per MiB); stated: 4.1.
      expect(held - idle).toBeLessThan(STATED_HEAP_FOR_FULL_BUDGET);
    } finally {
      for (const socket of sockets) socket.destroy();
      child.kill("SIGKILL");
      kanboard.closeAllConnections();
      kanboard.close();
    }
  }, 60_000);
});

describe("an encoded answer of Kanboard (verifier, T16)", () => {
  it("is counted after decompression, and a compression bomb is dropped at the cap", async () => {
    let result = "";
    const kanboard = createServer((req, res) => {
      let text = "";
      req.on("data", (chunk: Buffer) => {
        text += chunk.toString("utf8");
      });
      req.on("end", () => {
        const call = JSON.parse(text) as { id: number };
        const body = gzipSync(`{"jsonrpc":"2.0","id":${String(call.id)},"result":${result}}`);
        res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "gzip", "Content-Length": String(body.length) });
        res.end(body);
      });
    });
    const kanboardPort = await listen(kanboard);
    closers.push(() => {
      kanboard.closeAllConnections();
      kanboard.close();
    });
    const { server, port } = await serve(`http://127.0.0.1:${String(kanboardPort)}`);
    const alice = { Authorization: basic("alice", "alice-answer-cost-token-01") };
    const list = toolCall("list_comments", { task_id: 101, limit: 100 });

    // Just under the cap of comments that travel as a few kilobytes: an unread answer holds what was decompressed.
    result = JSON.stringify(comments(ANSWER_CAP - 100_000, (n) => "x".repeat(n)));
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(request(list, alice));
    });
    socket.pause();
    socket.on("error", () => undefined);
    closers.push(() => socket.destroy());
    // T18: waits until the answer has arrived, not only its first bytes (under the load of the whole suite
    // the first poll that saw bytes could come while the rest was still being decompressed).
    for (let i = 0; i < 100 && upstreamBytesInFlight(server) <= ANSWER_CAP - 0.2 * MIB; i++) await pause(50);
    expect(upstreamBytesInFlight(server)).toBeGreaterThan(ANSWER_CAP - 0.2 * MIB);
    expect(upstreamBytesInFlight(server)).toBeLessThanOrEqual(ANSWER_CAP);
    socket.destroy();
    for (let i = 0; i < 100 && upstreamBytesInFlight(server) !== 0; i++) await pause(20);

    // 200 MiB that travel as 200 KiB: dropped at the cap, nothing held.
    result = `"${"x".repeat(200 * MIB)}"`;
    const answer = await postTool(port, list, alice);
    expect(answer).toContain(`larger than this server reads (limit: ${String(DEFAULT_BUDGET_MIB / 4)} MiB per answer)`);
    expect(upstreamBytesInFlight(server)).toBe(0);
  }, 60_000);
});

describe("a task the person may not see, when its answer does not fit (verifier, T16, S32)", () => {
  it("answers like a task that does not exist", async () => {
    const fake = await startFakeKanboardAcl(dataset());
    closers.push(() => fake.close());
    const delegation = { users: DELEGATES, cacheSeconds: 60, cache: new VisibilityCache() };
    const forAnna = { Authorization: basic(SERVICE.username, SERVICE.token), "X-Kanboard-On-Behalf-Of-User-Id": String(ANNA.id) };
    // The projects of the person are looked up by a server with room; the second server shares what was remembered.
    const roomy = await serve(fake.url, { delegation });
    expect(await postTool(roomy.port, toolCall("get_task", { task_id: 101 }), forAnna)).toContain("ALPHA-OPEN");
    // One answer may have 300 bytes here: `null` for a missing task fits, the row of task 201 (project P2) does not.
    const tight = await serve(fake.url, { delegation, limits: { maxUpstreamBytesInFlight: 1200 } });

    const hidden = await postTool(tight.port, toolCall("get_task", { task_id: 201 }), forAnna);
    const missing = await postTool(tight.port, toolCall("get_task", { task_id: 999 }), forAnna);

    expect(missing).toBe("NOT_FOUND: Task 999 not found.");
    // Observed at 575b4bf: "UPSTREAM_ERROR [getTask]: Kanboard's answer is larger than this server reads (limit: 300 bytes per answer). ..."
    expect(hidden).toBe("NOT_FOUND: Task 201 not found.");
  });
});
