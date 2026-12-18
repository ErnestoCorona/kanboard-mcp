/**
 * Tests for the scanner that bounds what `JSON.parse` may be given
 * (`checkJsonShape`): it counts values and nesting outside of strings, and is
 * an upper bound of what the text parses into. Spec S10 (finding N1).
 */

import { describe, it, expect } from "vitest";
import { checkJsonShape } from "../../../src/transports/json-shape.js";

const VALUES = 20_000;
const DEPTH = 64;
const check = (text: string, maxValues = VALUES, maxDepth = DEPTH): string =>
  checkJsonShape(text, maxValues, maxDepth);

/** An array of `n` numbers: one container, `n - 1` separators, plus one = `n + 1` counted values. */
const numbers = (n: number): string => `[${Array.from({ length: n }, (_, i) => String(i)).join(",")}]`;
/** `n` arrays inside each other. */
const nested = (n: number, open = "[", close = "]"): string => open.repeat(n) + close.repeat(n);

/** What a parsed value really holds: every value, and the containers that are empty. */
function census(value: unknown): { values: number; empty: number; depth: number } {
  if (typeof value !== "object" || value === null) return { values: 1, empty: 0, depth: 0 };
  const children = Object.values(value);
  const total = { values: 1, empty: children.length === 0 ? 1 : 0, depth: 0 };
  for (const child of children) {
    const inner = census(child);
    total.values += inner.values;
    total.empty += inner.empty;
    total.depth = Math.max(total.depth, inner.depth);
  }
  total.depth++;
  return total;
}

/** A small deterministic generator (mulberry32): the same documents on every run. */
function generator(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TRICKY_STRINGS = ['a,b', "[[[{{{", "]]]}}}", 'say "hi"', "back\\slash", 'both \\" of them', "\\", '"', ",,,,", "é€😀"];

function randomValue(next: () => number, depth: number): unknown {
  const pick = next();
  if (depth > 5 || pick < 0.3) {
    const scalar = next();
    if (scalar < 0.5) return TRICKY_STRINGS[Math.floor(next() * TRICKY_STRINGS.length)];
    if (scalar < 0.7) return Math.floor(next() * 1000);
    if (scalar < 0.8) return null;
    return scalar < 0.9;
  }
  const size = Math.floor(next() * 5);
  if (pick < 0.65) return Array.from({ length: size }, () => randomValue(next, depth + 1));
  return Object.fromEntries(
    Array.from({ length: size }, (_, i) => [
      `${TRICKY_STRINGS[Math.floor(next() * TRICKY_STRINGS.length)] ?? ""}${String(i)}`,
      randomValue(next, depth + 1),
    ]),
  );
}

describe("checkJsonShape: counted values", () => {
  it.each([
    ["a number", "5", 1],
    ["a string", '"tools/list"', 1],
    ["an empty object", "{}", 2],
    ["an empty array", "[]", 2],
    ["an object with two members", '{"a":1,"b":2}', 3],
    ["an array of three", "[1,2,3]", 4],
    ["nested containers", '{"a":[1,2],"b":{"c":null}}', 6],
    ["a JSON-RPC request", '{"jsonrpc":"2.0","id":1,"method":"tools/list"}', 4],
  ])("counts %s as %i", (_name, text, counted) => {
    expect(check(text, counted)).toBe("ok");
    expect(check(text, counted - 1)).toBe("too_many_values");
  });

  it("accepts a text exactly at the limit and refuses one value more", () => {
    expect(check(numbers(VALUES - 1))).toBe("ok");
    expect(check(numbers(VALUES))).toBe("too_many_values");
  });

  it("accepts a top-level array exactly at the limit and refuses one element more", () => {
    // Each `[]` counts twice (itself and its separator): 9,999 of them and the outer array are 20,000.
    const arrays = (n: number): string => `[${Array.from({ length: n }, () => "[]").join(",")}]`;
    expect(check(arrays(9_999))).toBe("ok");
    expect(check(arrays(10_000))).toBe("too_many_values");
  });

  it("refuses the body of finding N1 long before its end", () => {
    const body = `{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"_meta":{"x":[${"[],".repeat(349_000)}[]]}}}`;
    expect(check(body)).toBe("too_many_values");
  });

  it("never counts less than the text parses into: values plus empty containers, on generated documents", () => {
    const next = generator(20261217);
    for (let i = 0; i < 400; i++) {
      const text = JSON.stringify(randomValue(next, 0), null, i % 3);
      const { values, empty } = census(JSON.parse(text) as unknown);
      expect(check(text, values + empty), text).toBe("ok");
      expect(check(text, values + empty - 1), text).toBe("too_many_values");
    }
  });
});

describe("checkJsonShape: nesting", () => {
  it("accepts 64 containers inside each other and refuses 65", () => {
    expect(check(nested(64))).toBe("ok");
    expect(check(nested(65))).toBe("too_deep");
    expect(check(nested(64, '{"a":', "}").replace(/:}/, ":1}"))).toBe("ok");
    expect(check(nested(65, '{"a":', "}").replace(/:}/, ":1}"))).toBe("too_deep");
  });

  it("counts the depth, not the number of containers: siblings do not add up", () => {
    const siblings = `[${Array.from({ length: 200 }, () => nested(63)).join(",")}]`;
    expect(check(siblings)).toBe("ok");
    expect(check(`[${siblings}]`)).toBe("too_deep");
  });

  it("refuses a deep text that is not closed, and one that is closed too often before it goes deep", () => {
    expect(check("[".repeat(65))).toBe("too_deep");
    expect(check("]".repeat(500) + "[".repeat(65))).toBe("too_deep");
    expect(check("]".repeat(500) + "[".repeat(64))).toBe("ok");
  });

  it("measures generated documents exactly", () => {
    const next = generator(64);
    for (let i = 0; i < 200; i++) {
      const text = JSON.stringify(randomValue(next, 0));
      const { depth } = census(JSON.parse(text) as unknown);
      expect(check(text, VALUES, depth), text).toBe("ok");
      if (depth > 0) expect(check(text, VALUES, depth - 1), text).toBe("too_deep");
    }
  });
});

describe("checkJsonShape: strings", () => {
  it("does not count braces, brackets or commas inside a string", () => {
    const content = "[{,}],".repeat(150_000); // 900 KiB of nothing but structure characters
    expect(check(JSON.stringify({ content }), 2, 1)).toBe("ok");
  });

  it("does not end a string at an escaped quote", () => {
    expect(check('{"a":"x\\",[[[[,,,,"}', 2, 1)).toBe("ok");
    expect(check(JSON.stringify({ a: 'say "[[[,,,"' }), 2, 1)).toBe("ok");
  });

  it("ends a string at the quote after an escaped backslash", () => {
    // The value is `x\`: the quote after `\\` closes it, and what follows is structure again.
    expect(check('{"a":"x\\\\","b":[1,2]}', 5, 2)).toBe("ok");
    expect(check('{"a":"x\\\\","b":[1,2]}', 4, 2)).toBe("too_many_values");
    expect(check('{"a":"x\\\\","b":[[1]]}', 5, 2)).toBe("too_deep");
    // Three backslashes and a quote: an escaped backslash, then an escaped quote; the string goes on.
    expect(check('{"a":"x\\\\\\",[[[[,,,,"}', 2, 1)).toBe("ok");
  });

  it("does not end a string at a quote written as \\u0022", () => {
    expect(check('{"a":"x\\u0022,[[[[,,,,"}', 2, 1)).toBe("ok");
    expect(check('{"a":"x\\u0022","b":[1,2]}', 4, 2)).toBe("too_many_values");
  });

  it("counts what stands in keys as little as what stands in values", () => {
    expect(check('{"[,{":1,"],}":2}', 3, 1)).toBe("ok");
  });

  it("counts again after every string: structure between many strings is seen", () => {
    const strings = `[${Array.from({ length: VALUES }, () => '"a\\"b,[{"').join(",")}]`;
    expect(check(strings)).toBe("too_many_values");
    expect(check(strings, VALUES + 1)).toBe("ok");
  });

  it("takes an unterminated string to the end of the text", () => {
    expect(check('{"a":"[[[[[[,,,,,,', 2, 1)).toBe("ok");
    expect(check('{"a":"x\\', 2, 1)).toBe("ok");
  });
});

describe("checkJsonShape: text that is not JSON", () => {
  it.each([
    ["empty text", ""],
    ["white space", " \n\t "],
    ["a word", "hello"],
    ["a lone quote", '"'],
    ["a lone backslash", "\\"],
    ["a byte order mark", "\ufeff{}"],
  ])("lets %s through for JSON.parse to refuse", (_name, text) => {
    expect(check(text)).toBe("ok");
    expect(() => JSON.parse(text) as unknown).toThrow();
  });

  it("still counts structure characters of a text that is not JSON", () => {
    expect(check(",".repeat(VALUES - 1))).toBe("ok");
    expect(check(",".repeat(VALUES))).toBe("too_many_values");
    expect(check("x[y[z", VALUES, 1)).toBe("too_deep");
  });
});

describe("checkJsonShape: legitimate large messages", () => {
  it("accepts a tools/call with a 900 KiB string full of commas, brackets and quotes", () => {
    const content = '[[1,2],{3,4}],"x'.repeat(57_600); // 16 characters each: 900 KiB
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "create_comment", arguments: { task_id: 701, content } },
    });
    expect(content.length).toBe(900 * 1024);
    expect(Buffer.byteLength(body)).toBeLessThan(1024 * 1024); // fits the body limit of the transport
    expect(check(body)).toBe("ok");
    expect(check(body, 9, 3)).toBe("ok"); // 3 containers, 5 separators, plus one: nothing of the string is counted
    expect(check(body, 8, 3)).toBe("too_many_values");
    expect(check(body, 9, 2)).toBe("too_deep");
  });

  it("accepts 500 tasks of 12 fields each: about 6,500 values", () => {
    const tasks = Array.from({ length: 500 }, (_, i) => ({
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
    }));
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "create_tasks_batch", arguments: { project_id: 7, tasks } },
    });
    // 500 × (1 object + 11 separators + 1 separator to the next task) - 1, the array (1),
    // `arguments` (2), `params` (2), the message (4), plus one.
    expect(check(body, 6_509)).toBe("ok");
    expect(check(body, 6_508)).toBe("too_many_values");
    expect(check(body)).toBe("ok");
  });
});
