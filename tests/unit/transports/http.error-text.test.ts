/**
 * An error answer repeats at most `maxErrorTextLength` characters of its
 * request (spec S10, finding B1 of the re-verification of T13): the MCP SDK
 * writes the value it refuses into the error text (the name of an unknown
 * tool, an argument outside an enum, once per alternative of a union, the name
 * of an argument nobody knows), and an answer nobody reads is held for as long
 * as the client is given to take it.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import pino from "pino";
import {
  createHttpServer,
  DEFAULT_HTTP_LIMITS,
  type HttpServerOptions,
} from "../../../src/transports/http.js";
import { startFakeKanboard, type FakeKanboard, type FakeUser } from "./fake-kanboard.js";

const MIB = 1024 * 1024;
const LIMIT = 4_096;
const MARK = "… (truncated)";
const LONG_NAME = `Project ${"n".repeat(6_000)}`;
const ALICE: FakeUser = { id: 11, username: "alice", token: "alice-error-text-token-0123", name: "Alice", projectIds: [7] };
const basic = (username: string, token: string): string =>
  `Basic ${Buffer.from(`${username}:${token}`, "utf8").toString("base64")}`;
const AS_ALICE = basic(ALICE.username, ALICE.token);
const AS_MALLORY = basic("mallory", "made-up");

interface Answer {
  status: number;
  text: string;
  body: {
    id?: unknown;
    result?: { content?: { type: string; text: string }[]; isError?: boolean; tools?: unknown[] };
    error?: { code: number; message: string; data?: unknown };
  };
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
  return { status: res.status, text, body: JSON.parse(text) as Answer["body"] };
}

const call = (name: string, args: Record<string, unknown>): string =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
const errorText = (answer: Answer): string => answer.body.result?.content?.[0]?.text ?? "";
/** A megabyte of text, almost: what is left of the body limit, with a character outside Latin-1. */
const megabyte = (tag: string): string => `Ā${tag}${"m".repeat(MIB - 2_048)}`;
/** The same, made of quotes: each one is written with a backslash, twice over, in an error text. */
const quotes = (tag: string): string => `Ā${tag}${'"'.repeat(MIB / 2 - 2_048)}`;

beforeAll(async () => {
  kanboard = await startFakeKanboard([ALICE], [{ id: 7, name: LONG_NAME, identifier: "ALPHA", tasks: ["one"] }]);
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

describe("an error answer that repeats what it was sent", () => {
  it("is left exactly as it was at 4,096 characters, and cut with one more", async () => {
    const port = await serve();
    // "MCP error -32602: Tool " and " not found" are 33 characters.
    const atLimit = "t".repeat(LIMIT - 33);

    const whole = await post(port, call(atLimit, {}));
    const cut = await post(port, call(`${atLimit}u`, {}));

    expect(whole.status).toBe(200);
    expect(whole.text).toBe(
      `{"result":{"content":[{"type":"text","text":"MCP error -32602: Tool ${atLimit} not found"}],"isError":true},"jsonrpc":"2.0","id":1}`,
    );
    expect(errorText(whole)).toHaveLength(LIMIT);
    expect(cut.status).toBe(200);
    expect(cut.body).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: `MCP error -32602: Tool ${atLimit}u not foun${MARK}` }], isError: true },
    });
    expect(errorText(cut)).toHaveLength(LIMIT + MARK.length);
  });

  it("leaves a short error byte for byte as it always was", async () => {
    const port = await serve();

    const unknownTool = await post(port, call("nope", {}));
    const unknownArgument = await post(port, call("list_projects", { zzz: 1 }));
    const unknownMethod = await post(port, '{"jsonrpc":"2.0","id":1,"method":"no/such"}');

    expect(unknownTool.text).toBe(
      '{"result":{"content":[{"type":"text","text":"MCP error -32602: Tool nope not found"}],"isError":true},"jsonrpc":"2.0","id":1}',
    );
    expect(unknownArgument.text).toBe(
      '{"result":{"content":[{"type":"text","text":"MCP error -32602: Input validation error: Invalid arguments for tool list_projects: ' +
        '[\\n  {\\n    \\"code\\": \\"unrecognized_keys\\",\\n    \\"keys\\": [\\n      \\"zzz\\"\\n    ],\\n    \\"path\\": [],\\n    ' +
        '\\"message\\": \\"Unrecognized key(s) in object: \'zzz\'\\"\\n  }\\n]"}],"isError":true},"jsonrpc":"2.0","id":1}',
    );
    expect(unknownMethod.text).toBe('{"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"Method not found"}}');
  });

  it.each([
    ["the name of an unknown tool", (v: string) => call(v, {})],
    ["an argument outside an enum (get_task include)", (v: string) => call("get_task", { task_id: 1, include: [v] })],
    ["an argument outside a union of two (list_tasks status_id)", (v: string) => call("list_tasks", { project_id: 1, status_id: v })],
    ["an argument outside a union of three (create_subtask status)", (v: string) => call("create_subtask", { task_id: 1, title: "x", status: v })],
    ["the name of an argument nobody knows", (v: string) => call("list_projects", { [v]: 1 })],
  ])("is short however long %s is: a megabyte, and a megabyte of quotes", async (_name, body) => {
    const port = await serve();
    const before = kanboard.calls.length;

    for (const value of [megabyte("plain"), quotes("quoted")]) {
      const request = body(value);
      expect(Buffer.byteLength(request)).toBeLessThanOrEqual(DEFAULT_HTTP_LIMITS.maxBodyBytes);
      expect(Buffer.byteLength(request)).toBeGreaterThan(MIB - 4_096);

      const answer = await post(port, request);

      expect(answer.status).toBe(200);
      expect(answer.body.result?.isError).toBe(true);
      expect(errorText(answer).startsWith("MCP error -32602: ")).toBe(true);
      expect(errorText(answer).endsWith(MARK)).toBe(true);
      expect(errorText(answer)).toHaveLength(LIMIT + MARK.length);
      // Every quote of the text is written as two characters in the answer: 3 * 4,096 at most, and the frame.
      expect(answer.text.length).toBeLessThan(3 * LIMIT + 512);
    }
    expect(kanboard.calls.length).toBe(before);
  });

  it("is short when it is a JSON-RPC error: a member name the MCP SDK reports in the path of its error", async () => {
    const port = await serve();
    const key = `Ā${"k".repeat(MIB - 2_048)}`;
    const initialize = (name: string): string =>
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", clientInfo: { name: "t", version: "1" }, capabilities: { experimental: { [name]: 5 } } },
      });

    const short = await post(port, initialize("kkk"));
    const long = await post(port, initialize(key));

    expect(short.status).toBe(200);
    expect(short.body.error?.message).toContain('"kkk"');
    expect(short.body.error?.message.endsWith(MARK)).toBe(false);
    expect(long.status).toBe(200);
    expect(long.body.error?.message).toHaveLength(LIMIT + MARK.length);
    expect(long.body.error?.message.endsWith(MARK)).toBe(true);
    expect(long.body.error?.code).toBe(short.body.error?.code);
    expect(long.body.error?.data).toBeUndefined();
    expect(long.text.length).toBeLessThan(3 * LIMIT + 512);
  });

  it("uses the limit of the server it was sent to", async () => {
    const port = await serve({ limits: { maxErrorTextLength: 40 } });

    const cut = await post(port, call("a-tool-with-a-rather-long-name", {}));
    const whole = await post(port, call("short", {}));

    expect(errorText(cut)).toBe(`MCP error -32602: Tool a-tool-with-a-rat${MARK}`);
    expect(errorText(whole)).toBe("MCP error -32602: Tool short not found");
  });
});

describe("what the limit on error texts leaves alone", () => {
  it("does not cut a successful result, however long", async () => {
    const port = await serve();

    const listing = await post(port, '{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
    const projects = await post(port, call("list_projects", {}), AS_ALICE);

    expect(listing.status).toBe(200);
    expect(listing.text.length).toBeGreaterThan(10 * LIMIT);
    expect(listing.body.result?.tools?.length).toBeGreaterThan(30);
    expect(projects.body.result?.isError).not.toBe(true);
    expect(errorText(projects).length).toBeGreaterThan(6_000);
    expect(errorText(projects)).toContain(LONG_NAME);
    expect(projects.text).not.toContain(MARK);
  });

  it("does not cut the answer of a tool that fails with a short text", async () => {
    const port = await serve();

    const refused = await post(port, call("list_projects", {}));

    expect(refused.body.result?.isError).toBe(true);
    expect(errorText(refused).startsWith("AUTH_FAILED")).toBe(true);
    expect(refused.text).not.toContain(MARK);
  });
});
