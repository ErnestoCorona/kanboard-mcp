/**
 * What the server answers to a message the MCP SDK refuses or routes itself,
 * with a megabyte in the field it looks at (T18 item 6, native review of the
 * HTTP server).
 *
 * The SDK writes some answers itself, past the transport's `send`, so the cut
 * of error texts (`capErrorAnswers`) does not reach them. Measured with SDK
 * 1.29.0: none of them repeats the value. A `jsonrpc` that is not "2.0" is
 * refused with a fixed text; a `method` of a megabyte is answered "Method not
 * found" (through `send`) or, as a notification, with `202` and no body. These
 * tests pin the size of each answer, so an SDK that starts to echo the value
 * fails here.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import pino from "pino";
import { createHttpServer } from "../../../src/transports/http.js";

const MIB = 1024 * 1024;

/** Most bytes an answer may have here: a fixed error text and its envelope. */
const SMALL_ANSWER_BYTES = 200;

let server: Server;
let port: number;

beforeAll(async () => {
  server = createHttpServer({
    version: "0.0.0-test",
    // Never called: nothing here reaches a tool.
    kanboardUrl: "http://127.0.0.1:9",
    timeoutMs: 1_000,
    logger: pino({ level: "silent" }, new PassThrough()),
  });
  port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
});

function post(body: string): Promise<{ status: number; bytes: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path: "/mcp",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Basic ${Buffer.from("mallory:made-up").toString("base64")}`,
          "Content-Length": Buffer.byteLength(body),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const all = Buffer.concat(chunks);
          resolve({ status: res.statusCode ?? 0, bytes: all.length, text: all.toString("utf8") });
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

/** `frame` with `@` replaced by as many `char` as make the body just under 1 MiB (within the body limit). */
const nearMegabyte = (frame: string, char = "a"): string =>
  frame.replace("@", char.repeat(Math.floor((MIB - Buffer.byteLength(frame) - 64) / Buffer.byteLength(char))));

describe("a megabyte in a field the MCP SDK checks itself (T18 item 6)", () => {
  it.each([
    ["ASCII", "a"],
    ["with a character outside Latin-1", "Ā"],
  ])("a jsonrpc value of ~1 MiB (%s): 400 -32700 with a fixed text of a hundred bytes", async (_name, char) => {
    const body = nearMegabyte('{"jsonrpc":"@","id":1,"method":"tools/list"}', char);

    const answer = await post(body);

    expect(Buffer.byteLength(body)).toBeGreaterThan(MIB - 4096);
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(MIB);
    expect(answer.status).toBe(400);
    expect(JSON.parse(answer.text)).toEqual({
      jsonrpc: "2.0",
      error: { code: -32700, message: "Parse error: Invalid JSON-RPC message" },
      id: null,
    });
    expect(answer.bytes).toBeLessThan(SMALL_ANSWER_BYTES);
  });

  it("a jsonrpc value of ~1 MiB in a message shaped as a response: the same fixed refusal", async () => {
    const answer = await post(nearMegabyte('{"jsonrpc":"@","id":1,"result":{}}'));

    expect(answer.status).toBe(400);
    expect(answer.bytes).toBeLessThan(SMALL_ANSWER_BYTES);
  });

  it.each([
    ["ASCII", "a"],
    ["with a character outside Latin-1", "Ā"],
  ])("a method of ~1 MiB (%s) in a request: Method not found, without the name", async (_name, char) => {
    const answer = await post(nearMegabyte('{"jsonrpc":"2.0","id":1,"method":"@"}', char));

    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not found" } });
    expect(answer.bytes).toBeLessThan(SMALL_ANSWER_BYTES);
  });

  it("a method of ~1 MiB in a notification: 202 and no body", async () => {
    const answer = await post(nearMegabyte('{"jsonrpc":"2.0","method":"@"}'));

    expect(answer.status).toBe(202);
    expect(answer.bytes).toBe(0);
  });

  it("an error message of ~1 MiB in a message shaped as a response: 202 and no body", async () => {
    const answer = await post(nearMegabyte('{"jsonrpc":"2.0","id":1,"error":{"code":1,"message":"@"}}'));

    expect(answer.status).toBe(202);
    expect(answer.bytes).toBe(0);
  });
});
