/**
 * `start_date` and `end_date` of projects, on the wire and in the results.
 *
 * The tools run against the REAL handler and API client; only `fetch` is a
 * fake Kanboard. So the assertions are about the requests Kanboard gets and
 * about what the tools make of its answers.
 *
 * Verified on Kanboard 1.2.50: the two fields are calendar days without a time.
 * Kanboard stores the text `YYYY-MM-DD` as it comes, `""` clears a field in
 * `updateProject`, and `getProjectById` returns the stored text.
 */

import { describe, it, expect } from "vitest";
import { ApiClient } from "../../../src/handler/api-client.js";
import { KanboardHandler } from "../../../src/handler/kanboard.js";
import type { Resolvers } from "../../../src/handler/resolvers.js";
import { createProjectTool } from "../../../src/tools/create-project.js";
import { getProjectTool } from "../../../src/tools/get-project.js";
import { listProjectsTool } from "../../../src/tools/list-projects.js";
import { updateProjectTool } from "../../../src/tools/update-project.js";
import { toToolErrorResult } from "../../../src/shared/errors.js";
import { createLogger } from "../../../src/shared/logger.js";

// ---------------------------------------------------------------------------
// Fake Kanboard
// ---------------------------------------------------------------------------

interface Rpc {
  jsonrpc: string;
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

interface FakeOptions {
  /** Answer of `getTimezone`; default a timezone behind UTC. */
  timezone?: { result: unknown } | { error: { code: number; message: string } };
  /** Date fields of the project Kanboard returns; default none at all. */
  stored?: Record<string, unknown>;
}

const PROJECT = {
  id: 12,
  name: "Website",
  identifier: "WEB",
  description: null,
  is_active: 1,
  is_public: 0,
  is_private: 0,
  token: "",
  owner_id: 0,
  url: { board: "", list: "" },
};

interface ToolOutcome {
  isError?: boolean;
  content: { type: "text"; text: string }[];
  structuredContent?: unknown;
}

function fakeKanboard({ timezone = { result: "America/New_York" }, stored = {} }: FakeOptions = {}) {
  const posts: Rpc[] = [];
  const project = { ...PROJECT, ...stored };
  const answers: Record<string, object> = {
    getTimezone: timezone,
    createProject: { result: 31 },
    updateProject: { result: true },
    getProjectById: { result: project },
    getProjectByIdentifier: { result: project },
    getProjectByName: { result: project },
    getMyProjects: { result: [project] },
  };

  const fetchImpl = ((_url: unknown, init: { body: string }) => {
    const call = JSON.parse(init.body) as Rpc;
    posts.push(call);
    return Promise.resolve(Response.json({ jsonrpc: "2.0", id: call.id, ...answers[call.method] }));
  }) as unknown as typeof fetch;

  const logger = createLogger({ level: "silent" });
  const apiClient = new ApiClient({
    config: { url: "https://kb.example.com", apiToken: "t".repeat(16), mode: "personal", username: "alice" },
    logger,
    fetchImpl,
  });
  const deps = {
    handler: new KanboardHandler({ apiClient, logger, eagerGetMe: false }),
    resolvers: {} as unknown as Resolvers,
  };

  const run = async (call: () => Promise<ToolOutcome>): Promise<ToolOutcome & { text: string }> => {
    const outcome = await call().catch((err: unknown): ToolOutcome => toToolErrorResult(err));
    return { ...outcome, text: outcome.content[0]?.text ?? "" };
  };

  return {
    posts,
    create: (input: object) => run(() => createProjectTool.handler({ name: "P", ...input }, deps)),
    update: (input: object) => run(() => updateProjectTool.handler({ project_id: 12, ...input }, deps)),
    get: (input: object) => run(() => getProjectTool.handler(input, deps)),
    list: () => run(() => listProjectsTool.handler({}, deps)),
    /** Every request: `[method, params]`. */
    wire: () => posts.map((call) => [call.method, call.params]),
  };
}

const TZ = ["getTimezone", undefined];

// ---------------------------------------------------------------------------
// A — a date without an offset
// ---------------------------------------------------------------------------

describe("A: a date without an offset is sent as its day", () => {
  it.each([
    ["2026-11-30", "2026-11-30"],
    ["2028-02-29", "2028-02-29"],
    ["1970-01-01", "1970-01-01"],
    ["2026-11-30T00:00", "2026-11-30"],
    ["2026-11-30 23:59:58.123", "2026-11-30"],
  ])("%s is sent as '%s', without any other call", async (input, day) => {
    const kb = fakeKanboard({ timezone: { result: "Asia/Tokyo" } });
    const created = await kb.create({ start_date: input, end_date: input });
    const updated = await kb.update({ start_date: input, end_date: input });

    expect(kb.wire()).toEqual([
      ["createProject", { name: "P", start_date: day, end_date: day }],
      ["updateProject", { project_id: 12, start_date: day, end_date: day }],
    ]);
    expect(created.structuredContent).toEqual({ project_id: 31 });
    expect(updated.structuredContent).toEqual({ ok: true, project_id: 12 });
  });
});

// ---------------------------------------------------------------------------
// B — an instant
// ---------------------------------------------------------------------------

describe("B: an instant is sent as its day in the timezone getTimezone reports", () => {
  it.each([
    // 2026-11-30T20:59:00Z is the next day in Tokyo
    ["Asia/Tokyo", 1_796_072_340, "2026-12-01"],
    ["Asia/Tokyo", "2026-11-30T20:59:00Z", "2026-12-01"],
    ["Asia/Tokyo", "2026-11-30T23:59:00+03:00", "2026-12-01"],
    ["UTC", 1_796_072_340, "2026-11-30"],
    // midnight UTC is still the day before in New York
    ["America/New_York", "2026-12-01T00:00:00Z", "2026-11-30"],
    ["America/New_York", "2026-12-01T00:00:00-05:00", "2026-12-01"],
  ])("%s: %s is sent as '%s'", async (timezone, input, day) => {
    const kb = fakeKanboard({ timezone: { result: timezone } });
    await kb.create({ end_date: input });
    await kb.update({ start_date: input });

    expect(kb.wire()).toEqual([
      TZ,
      ["createProject", { name: "P", end_date: day }],
      TZ,
      ["updateProject", { project_id: 12, start_date: day }],
    ]);
  });

  it("asks once for two instants, and leaves a day of the same call alone", async () => {
    const kb = fakeKanboard({ timezone: { result: "Asia/Tokyo" } });
    await kb.update({ start_date: 1_796_072_340, end_date: "2026-12-24T20:00:00Z" });
    await kb.create({ start_date: "2026-11-30T20:59", end_date: "2026-12-24T20:00:00Z" });

    expect(kb.wire()).toEqual([
      TZ,
      ["updateProject", { project_id: 12, start_date: "2026-12-01", end_date: "2026-12-25" }],
      TZ,
      ["createProject", { name: "P", start_date: "2026-11-30", end_date: "2026-12-25" }],
    ]);
  });

  it.each([[null], [""], [false], [42], ["Mars/Base"]])("a timezone answer of %j fails before any write", async (result) => {
    const kb = fakeKanboard({ timezone: { result } });
    const results = [await kb.update({ start_date: 1_796_072_340 }), await kb.create({ end_date: "2026-11-30T20:59:00Z" })];

    for (const { isError, text } of results) {
      expect(isError).toBe(true);
      expect(text).toMatch(/^UPSTREAM_ERROR \[getTimezone\]: .*timezone.*nothing was written/i);
    }
    expect(kb.wire()).toEqual([TZ, TZ]);
  });

  it("an error for getTimezone fails before any write", async () => {
    const kb = fakeKanboard({ timezone: { error: { code: -32603, message: "Internal error" } } });

    expect((await kb.update({ start_date: 1_796_072_340 })).text).toBe("UPSTREAM_ERROR [getTimezone]: Internal error");
    expect(kb.wire()).toEqual([TZ]);
  });
});

// ---------------------------------------------------------------------------
// C — no date
// ---------------------------------------------------------------------------

describe("C: null and epoch 0 are no date", () => {
  it.each([[null], [0], ["1970-01-01T00:00:00Z"]])("%j clears on update and is left out on create", async (input) => {
    const kb = fakeKanboard();
    const updated = await kb.update({ start_date: input });
    await kb.update({ start_date: "2026-11-30", end_date: input });
    const created = await kb.create({ start_date: input, end_date: input });

    expect(kb.wire()).toEqual([
      ["updateProject", { project_id: 12, start_date: "" }],
      ["updateProject", { project_id: 12, start_date: "2026-11-30", end_date: "" }],
      ["createProject", { name: "P" }],
    ]);
    expect(updated.structuredContent).toEqual({ ok: true, project_id: 12 });
    expect(created.structuredContent).toEqual({ project_id: 31 });
  });
});

// ---------------------------------------------------------------------------
// D — no date in the input, or one that cannot be read
// ---------------------------------------------------------------------------

describe("D: an invalid date is refused before any request", () => {
  it.each([
    "not-a-date",
    "",
    "11/30/2026",
    "2026-11",
    "2026-02-30",
    "2026-13-01",
    "2026-11-30T25:00",
    "2026-11-30T10:00:00+25:00",
    "1969-12-31",
    -1,
    1_796_072_340_000,
  ])("%j", async (input) => {
    const kb = fakeKanboard();
    const results = [await kb.create({ end_date: input }), await kb.update({ start_date: 1_796_072_340, end_date: input })];

    for (const { isError, text } of results) {
      expect(isError).toBe(true);
      expect(text).toMatch(/^VALIDATION_ERROR \[.+\]: .*'end_date'/);
    }
    expect(kb.posts).toEqual([]);
  });
});

describe("D: a call without dates sends what it always sent", () => {
  it("create_project and update_project: one call with the given fields", async () => {
    const kb = fakeKanboard();
    const fields = { name: "New", description: "d", identifier: "NEW", owner_id: 3, email: "team@example.com" };
    const created = await kb.create(fields);
    const updated = await kb.update(fields);

    expect(kb.posts).toEqual([
      { jsonrpc: "2.0", id: 1, method: "createProject", params: fields },
      { jsonrpc: "2.0", id: 2, method: "updateProject", params: { project_id: 12, ...fields } },
    ]);
    expect(created.structuredContent).toEqual({ project_id: 31 });
    expect(updated.structuredContent).toEqual({ ok: true, project_id: 12 });
  });
});

// ---------------------------------------------------------------------------
// E — reading
// ---------------------------------------------------------------------------

describe("E: a project date is returned as its day", () => {
  it.each<[string, unknown, string | null]>([
    ["a day", "2026-11-30", "2026-11-30"],
    // what earlier versions of create_project stored: midnight UTC in epoch seconds
    ["epoch seconds as text", "1795996800", "2026-11-30"],
    ["epoch seconds as a number", 1_795_996_800, "2026-11-30"],
    ["no date", "", null],
    ["null", null, null],
    ["0 as text", "0", null],
    ["0", 0, null],
    ["another text", "11/30/2026", null],
    ["a day with a time", "2026-11-30 00:00", null],
    ["a negative number", "-86400", null],
    ["epoch milliseconds, no day of four-digit years", "1795996800000", null],
    ["more than a Date can hold", "99999999999999999999", null],
    ["a boolean", false, null],
    ["an object", { day: "2026-11-30" }, null],
  ])("%s: %j is %j", async (_name, value, day) => {
    const kb = fakeKanboard({ stored: { start_date: value, end_date: value } });
    const dates = { id: 12, start_date: day, end_date: day };

    for (const by of [{ project_id: 12 }, { project_identifier: "WEB" }, { project_name: "Website" }]) {
      expect((await kb.get(by)).structuredContent).toMatchObject({ project: dates });
    }
    expect((await kb.list()).structuredContent).toMatchObject({ projects: [dates], total: 1 });
  });

  it("missing fields are null", async () => {
    const kb = fakeKanboard();
    const dates = { id: 12, start_date: null, end_date: null };

    expect((await kb.get({ project_id: 12 })).structuredContent).toMatchObject({ project: dates });
    expect((await kb.list()).structuredContent).toMatchObject({ projects: [dates], total: 1 });
  });
});
