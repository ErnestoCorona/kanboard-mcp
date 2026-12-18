/**
 * `capErrorAnswer`: what an error answer may repeat of its request (spec S10,
 * finding B1 of the re-verification of T13). The MCP SDK writes the value it
 * refuses into the error text, a megabyte of it if that is what was sent.
 */

import { describe, it, expect } from "vitest";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { capErrorAnswer, DEFAULT_HTTP_LIMITS, TRUNCATED_MARK } from "../../../src/transports/http-shared.js";

const MIB = 1024 * 1024;
const LIMIT = 16;
const long = (n: number, tag = ""): string => `${tag}${"x".repeat(n - tag.length)}`;
const errorResult = (...texts: string[]): Record<string, unknown> => ({
  jsonrpc: "2.0",
  id: 7,
  result: { content: texts.map((text) => ({ type: "text", text })), isError: true },
});
const rpcError = (message: string, data?: unknown): Record<string, unknown> => ({
  jsonrpc: "2.0",
  id: 7,
  error: { code: -32603, message, ...(data === undefined ? {} : { data }) },
});

describe("capErrorAnswer", () => {
  it("is 4,096 characters by default, and marks what it cut", () => {
    expect(DEFAULT_HTTP_LIMITS.maxErrorTextLength).toBe(4_096);
    expect(TRUNCATED_MARK).toBe("… (truncated)");
  });

  it.each([
    ["a tool error at the limit", errorResult(long(LIMIT))],
    ["a tool error under the limit", errorResult("NOT_FOUND: Task 5 not found.".slice(0, LIMIT), "")],
    ["a JSON-RPC error at the limit", rpcError(long(LIMIT))],
    ["a JSON-RPC error with small data", rpcError("short", { reason: "x" })],
    ["a JSON-RPC error with data at the limit", rpcError("short", long(LIMIT))],
    ["a successful result, however long", { jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text: long(500) }] } }],
    ["a successful result that says so", { jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text: long(500) }], isError: false } }],
    ["a result without content", { jsonrpc: "2.0", id: 7, result: {} }],
    ["an error result whose content is no array", { jsonrpc: "2.0", id: 7, result: { isError: true, content: long(500) } }],
    ["a notification", { jsonrpc: "2.0", method: "notifications/message", params: { data: long(500) } }],
    ["a request", { jsonrpc: "2.0", id: 1, method: "ping", params: { message: long(500) } }],
    ["no object", long(500)],
    ["null", null],
  ])("returns %s as it is: the same value, unchanged", (_name, message) => {
    const before = JSON.stringify(message);

    const capped = capErrorAnswer(message, LIMIT);

    expect(capped).toBe(message);
    expect(JSON.stringify(capped)).toBe(before);
  });

  it("cuts a JSON-RPC error message to the limit and marks it", () => {
    const message = rpcError(long(LIMIT + 1, "abc"));

    const capped = capErrorAnswer(message, LIMIT);

    expect(capped).toEqual({ jsonrpc: "2.0", id: 7, error: { code: -32603, message: `${long(LIMIT, "abc")}… (truncated)` } });
  });

  it("cuts every text of a tool error that is too long, and leaves the other items alone", () => {
    const image = { type: "image", data: long(500), mimeType: "image/png" };
    const message = {
      jsonrpc: "2.0",
      id: 7,
      result: {
        content: [{ type: "text", text: long(40, "one") }, { type: "text", text: "short" }, image, { type: "text", text: long(17, "two") }],
        isError: true,
        _meta: { kept: true },
      },
    };

    const capped = capErrorAnswer(message, LIMIT);

    expect(capped).toEqual({
      jsonrpc: "2.0",
      id: 7,
      result: {
        content: [
          { type: "text", text: `${long(LIMIT, "one")}… (truncated)` },
          { type: "text", text: "short" },
          image,
          { type: "text", text: `${long(LIMIT, "two")}… (truncated)` },
        ],
        isError: true,
        _meta: { kept: true },
      },
    });
    expect(capped.result.content[2]).toBe(image);
  });

  it("cuts error data that is a string, and drops error data that is larger than the limit as JSON", () => {
    const text = capErrorAnswer(rpcError("short", long(LIMIT + 1, "abc")), LIMIT);
    const object = capErrorAnswer(rpcError("short", { received: long(LIMIT) }), LIMIT);
    const array = capErrorAnswer(rpcError(long(LIMIT + 5, "abc"), [long(LIMIT)]), LIMIT);

    expect(text).toEqual(rpcError("short", `${long(LIMIT, "abc")}… (truncated)`));
    expect(object).toEqual(rpcError("short"));
    expect(array).toEqual(rpcError(`${long(LIMIT, "abc")}… (truncated)`));
  });

  it("does not change the message it was given", () => {
    const message = errorResult(long(40));
    const before = JSON.stringify(message);

    capErrorAnswer(message, LIMIT);

    expect(JSON.stringify(message)).toBe(before);
  });

  it("never cuts between the two halves of a character outside the BMP", () => {
    const text = `${"x".repeat(LIMIT - 1)}\u{1F600}${"y".repeat(10)}`;

    const capped = capErrorAnswer(rpcError(text), LIMIT) as { error: { message: string } };

    expect(capped.error.message).toBe(`${"x".repeat(LIMIT - 1)}… (truncated)`);
    expect(capErrorAnswer(rpcError(`${"x".repeat(LIMIT - 2)}\u{1F600}yy`), LIMIT)).toEqual(
      rpcError(`${"x".repeat(LIMIT - 2)}\u{1F600}… (truncated)`),
    );
  });

  it("keeps nothing of the text it cut: the megabytes behind a short answer can be collected", () => {
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    const collect = (): number => {
      gc();
      gc();
      return process.memoryUsage().heapUsed;
    };
    // 16 texts of 2 MiB characters, each with a character outside Latin-1: 4 MiB on the heap each.
    const build = (i: number): unknown => errorResult(`Ā${String(i)}${"x".repeat(2 * MIB)}`);
    // In a function of its own: nothing of the uncut messages is left on this function's stack.
    const cutAll = (n: number): unknown[] => Array.from({ length: n }, (_, i) => capErrorAnswer(build(i), 4_096));
    const idle = collect();

    const kept = cutAll(16);
    const held = collect() - idle;

    expect(kept).toHaveLength(16);
    expect(JSON.stringify(kept[15])).toContain("Ā15xxx");
    // 16 uncut texts are 64 MiB; a cut that only pointed into them would keep all of it.
    expect(held).toBeLessThan(2 * MIB);
  });
});
