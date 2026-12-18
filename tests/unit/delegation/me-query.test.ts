/**
 * Tests for the `me` check of a delegated search (`queryUsesMe`, design
 * section 8, specs S31 and S46).
 *
 * In Kanboard's search syntax `me` is the API caller. In delegated mode the
 * caller is the service account, so a query that Kanboard would read that way
 * must never reach it. The check has to refuse a SUPERSET of what Kanboard
 * reads as `me`; the oracle is a port of Kanboard's own lexer
 * (`./kanboard-lexer.ts`).
 */

import { describe, it, expect } from "vitest";
import { ME_NOT_AVAILABLE_MESSAGE, assertNoMe, queryUsesMe } from "../../../src/delegation/me-query.js";
import { toToolErrorResult } from "../../../src/shared/errors.js";
import { ME_ATTRIBUTES, TASK_ATTRIBUTES, kanboardReadsMe, tokenizeQuery, type WhitespaceMode } from "./kanboard-lexer.js";

const MODES: WhitespaceMode[] = ["ascii", "unicode"];

/** Every spelling Kanboard v1.2.59 resolves to the caller. */
const KANBOARD_ME = [
  "assignee:me",
  "ASSIGNEE:me",
  "Assignee:me",
  'assignee:"me"',
  'assignee:m"e',
  'assignee:"me"x',
  'assignee:me"',
  "creator:me",
  "CREATOR:me",
  'creator:"me"',
  "subtask:assignee:me",
  'SubTask:Assignee:"me"',
  "status:open assignee:me",
  "assignee:me status:open",
  "status:open assignee:me due:<today some words",
  "release notes creator:me",
  "assignee:alice assignee:me",
  "assignee:me\tstatus:open",
  "assignee:me\nstatus:open",
  // An attribute is found wherever the lexer stands, also right after a quoted string or a date.
  '"words"assignee:me',
  "2026-01-01creator:me",
  "<=2026-01-01assignee:me",
  // An attribute consumes the token after it, also when that token is an attribute: the first
  // `assignee:` is swallowed, the second one takes `me`. Needs every registered attribute in the port.
  "colour:assignee:assignee:me",
  "desc:creator:creator:me",
  "complexity:x assignee:me",
  "createdRange:assignee:subtask:assignee:me",
  "search:creator:assignee:me",
  "MODIFIEDRANGE:assignee:creator:me",
];

/** Not `me` for Kanboard, refused all the same: the check errs on the side of refusing. */
const REFUSED_BEYOND_KANBOARD = [
  ["another case (Kanboard compares exactly, and would search usernames)", "assignee:ME"],
  ["another case", "assignee:Me"],
  ["another case", "creator:mE"],
  ["an attribute swallowed by the one before it", "status:assignee:me"],
  ["an attribute swallowed by the one before it", "assignee:creator:me"],
  ["an attribute inside a word", "xassignee:me"],
  ["whitespace between the attribute and me (free text for Kanboard)", "assignee: me"],
  ["whitespace between the attribute and me", "creator:   me"],
  ["a tab between the attribute and me", "assignee:\tme"],
  ["a quoted me after whitespace", 'assignee: "me"'],
  ["a quoted value broken by a line end", 'assignee:"me\r"'],
  // Review finding F5: the run rule is applied even where the quoted rule gave another value.
  ["a quoted value that is not me, glued to the rest of me", 'assignee:"m"e'],
  ["an empty quoted value glued to me", 'assignee:""me'],
  ["two quoted halves of me", 'creator:"m""e"'],
  ["a quoted value that is not me, glued to the rest of me, after whitespace", 'assignee: "m"e'],
  ["a quoted value that starts with the word me (Kanboard reads the whole value)", 'assignee:"me too"'],
  ["a quoted value that starts with the word me, in another case", 'assignee:"Me Linh"'],
] as const;

/** Queries that must pass. */
const ALLOWED = [
  "assignee:melanie",
  'assignee:"melanie"',
  "assignee:mel",
  "assignee:meier status:open",
  "assignee:5",
  "assignee:nobody",
  "assignee:anybody",
  "creator:alice",
  "subtask:assignee:alice",
  'assignee:"too me"',
  'assignee:"Linh Me"',
  'assignee:"m"x',
  'assignee:"melanie m"',
  "assignee:me-team",
  "assignee:me.too",
  "assignee:some",
  "assignee:name",
  "assignee:",
  "assignee:\"\"",
  "me",
  "status:open me",
  "title:me",
  "tag:me",
  "project:me",
  "column:me",
  "category:me",
  "assign me",
  "assignee me",
  "id:1 id:2 id:3",
  "status:open",
  "status:open assignee:42",
  "due:<today",
];

describe("queryUsesMe", () => {
  it.each(KANBOARD_ME)("refuses %j, which Kanboard resolves to the caller", (query) => {
    // The fixture is what it claims: Kanboard's own lexer reads it as `me`.
    expect(MODES.some((mode) => kanboardReadsMe(query, mode))).toBe(true);
    expect(queryUsesMe(query)).toBe(true);
  });

  it.each(REFUSED_BEYOND_KANBOARD)("refuses %s: %j", (_why, query) => {
    expect(queryUsesMe(query)).toBe(true);
  });

  it.each(ALLOWED)("allows %j", (query) => {
    expect(MODES.some((mode) => kanboardReadsMe(query, mode))).toBe(false);
    expect(queryUsesMe(query)).toBe(false);
  });

  it("pins the decision for `assignee: me`: free text for Kanboard, refused here", () => {
    expect(tokenizeQuery("assignee: me")).toEqual(new Map([["title", ["me"]]]));
    expect(kanboardReadsMe("assignee: me")).toBe(false);
    expect(queryUsesMe("assignee: me")).toBe(true);
  });

  it.each([
    ["a no-break space", "\u00a0"],
    ["a next-line control", "\u0085"],
    ["a line separator", "\u2028"],
    ["a paragraph separator", "\u2029"],
    ["an ideographic space", "\u3000"],
    ["a Mongolian vowel separator", "\u180e"],
    ["a zero width space", "\u200b"],
    ["a byte order mark", "\ufeff"],
    ["a NUL", "\u0000"],
    ["a vertical tab", "\u000b"],
    ["a form feed", "\u000c"],
  ])("refuses me that ends at %s, whatever Kanboard's PCRE treats as whitespace", (_name, character) => {
    expect(queryUsesMe(`assignee:me${character}more`)).toBe(true);
    expect(queryUsesMe(`creator:"me${character}`)).toBe(true);
  });

  it("refuses a superset of Kanboard's lexer over every combination of the building blocks", () => {
    const attributes = ["assignee:", "ASSIGNEE:", "creator:", "subtask:assignee:", "status:", "title:", ""];
    const values = ["me", '"me"', 'm"e', 'me"', '"me', '""me', '"me"x', "ME", "melanie", "me-x", '"me x"', "5", ""];
    const separators = ["", " ", "\t", "\n", "\u00a0", "\u0085", '"', '"q"', "2026-01-01", "<=x"];
    let read = 0;
    let checked = 0;
    for (const before of separators) {
      for (const first of attributes) {
        for (const gap of ["", " "]) {
          for (const value of values) {
            for (const after of separators) {
              for (const second of ["", "creator:me", "assignee:alice"]) {
                const query = `lead${before}${first}${gap}${value}${after}${second}`;
                checked++;
                for (const mode of MODES) {
                  if (!kanboardReadsMe(query, mode)) continue;
                  read++;
                  if (!queryUsesMe(query)) {
                    throw new Error(`Kanboard (${mode}) reads me in ${JSON.stringify(query)}, the check does not`);
                  }
                }
              }
            }
          }
        }
      }
    }
    // The oracle is not vacuous: it found thousands of queries with `me`.
    expect(checked).toBeGreaterThan(20_000);
    expect(read).toBeGreaterThan(2_000);
  });
});

// ---------------------------------------------------------------------------
// The port of Kanboard's lexer: the oracle itself (review finding F6)
// ---------------------------------------------------------------------------

describe("the lexer port registers what Kanboard's task lexer registers", () => {
  // `FilterProvider::createTaskFilter` (v1.2.59), in registration order, with the
  // `getAttributes()` of each filter class. Pinned here a second time on purpose.
  const REGISTERED = [
    "assignee",
    "category",
    "color",
    "colour",
    "priority",
    "column",
    "comment",
    "created",
    "createdRange",
    "creator",
    "description",
    "desc",
    "due",
    "started",
    "completed",
    "completedRange",
    "id",
    "link",
    "updated",
    "modified",
    "updatedRange",
    "modifiedRange",
    "moved",
    "movedRange",
    "project",
    "reference",
    "ref",
    "score",
    "complexity",
    "status",
    "subtask:assignee",
    "swimlane",
    "tag",
    "search",
    "title",
  ];

  it("the same 35 attributes, in the same order", () => {
    expect([...TASK_ATTRIBUTES]).toEqual(REGISTERED);
    expect(new Set(TASK_ATTRIBUTES).size).toBe(35);
  });

  it("the three attributes whose me is the caller are among them, and no other is treated so", () => {
    expect([...ME_ATTRIBUTES]).toEqual(["assignee", "creator", "subtask:assignee"]);
    for (const attribute of ME_ATTRIBUTES) expect(TASK_ATTRIBUTES).toContain(attribute);
  });

  it.each(REGISTERED)("%s: is an attribute for the port, in any case", (attribute) => {
    for (const mode of MODES) {
      expect(tokenizeQuery(`${attribute}:value`, mode)).toEqual(new Map([[attribute, ["value"]]]));
      expect(tokenizeQuery(`${attribute.toUpperCase()}:value`, mode)).toEqual(new Map([[attribute, ["value"]]]));
    }
  });

  it.each(["assigned", "owner", "user", "subtask", "range", "colou"])("%s: is not an attribute, its text is left over", (word) => {
    expect(tokenizeQuery(`${word}:me`)).toEqual(new Map([["title", [`${word}:me`]]]));
  });

  it("an attribute swallows the attribute after it, so the one after that takes the value", () => {
    expect(tokenizeQuery("colour:assignee:assignee:me")).toEqual(new Map([["assignee", ["me"]]]));
    expect(tokenizeQuery("colour:assignee:me")).toEqual(new Map([["title", ["me"]]]));
  });

  it("refuses a superset of Kanboard's lexer over every sequence of up to four tokens, every registered attribute included", () => {
    const pool = [
      ...TASK_ATTRIBUTES.map((attribute) => `${attribute}:`),
      "ASSIGNEE:",
      "me",
      '"me"',
      'm"e',
      '"me',
      "ME",
      "x",
      '"q"',
      " ",
      "\u00a0",
      "2026-01-01",
      "<=x",
    ];
    let read = 0;
    let checked = 0;
    const walk = (query: string, depth: number): void => {
      if (depth > 0) {
        checked++;
        for (const mode of MODES) {
          if (!kanboardReadsMe(query, mode)) continue;
          read++;
          if (!queryUsesMe(query)) {
            throw new Error(`Kanboard (${mode}) reads me in ${JSON.stringify(query)}, the check does not`);
          }
        }
      }
      if (depth === 4) return;
      // Only a query with one of the me attributes can resolve me: the others are not walked beyond three tokens.
      if (depth >= 3 && !/assignee:|creator:/i.test(query)) return;
      for (const token of pool) walk(query + token, depth + 1);
    };
    walk("", 0);

    // The oracle is not vacuous: 1,248,931 queries, 68,472 readings of `me` (both whitespace modes) when written.
    expect(checked).toBeGreaterThan(1_000_000);
    expect(read).toBeGreaterThan(50_000);
  }, 120_000);
});

describe("assertNoMe", () => {
  it("throws the exact VALIDATION_ERROR of the design, without a method name", () => {
    let thrown: unknown;
    try {
      assertNoMe("status:open assignee:me");
    } catch (err) {
      thrown = err;
    }

    expect(ME_NOT_AVAILABLE_MESSAGE).toBe(
      '"me" is not available in a delegated search; use assigned_to_me: true or assignee:<username>.',
    );
    expect(toToolErrorResult(thrown)).toEqual({
      isError: true,
      content: [
        {
          type: "text",
          text: 'VALIDATION_ERROR: "me" is not available in a delegated search; use assigned_to_me: true or assignee:<username>.',
        },
      ],
    });
  });

  it("returns for a query without me", () => {
    expect(() => {
      assertNoMe("status:open assignee:melanie");
    }).not.toThrow();
  });
});
