/**
 * Dates of `create_task`, `update_task` and `create_tasks_batch` on the wire
 * (GitHub issue #9).
 *
 * The tools run against the REAL handler and API client; only `fetch` is a
 * fake Kanboard. So the assertions are about the requests Kanboard gets:
 *
 * - Kanboard takes `Y-m-d H:i` only, and answers `false` to epoch seconds.
 * - `getTimezone` answers the caller's timezone. A date is read in that
 *   timezone by every item of a batch but the first one. So every write with a
 *   date goes in a batch whose first item is `getTimezone`.
 */

import { describe, it, expect } from "vitest";
import { ApiClient } from "../../../src/handler/api-client.js";
import { KanboardHandler } from "../../../src/handler/kanboard.js";
import type { Resolvers } from "../../../src/handler/resolvers.js";
import { createTaskTool } from "../../../src/tools/create-task.js";
import { createTasksBatchTool } from "../../../src/tools/create-tasks-batch.js";
import { updateTaskTool } from "../../../src/tools/update-task.js";
import { BATCH_TASK_CAP } from "../../../src/shared/constants.js";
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

/** `undefined`: Kanboard leaves the call without an answer. */
type Answer = { result: unknown } | { error: { code: number; message: string } } | undefined;

interface FakeOptions {
  /** Answers of `getTimezone`, one per call; the last one is repeated. */
  timezones?: unknown[];
  /** Answer of a `getTimezone`, instead of `timezones`. */
  timezoneAnswer?: () => Answer;
  /** Answer of a write; default: task ids 101, 102, … and `true`. */
  write?: (call: Rpc) => Answer;
  /** HTTP status of a request that holds a write; default 200. */
  writeStatus?: number;
}

const PROJECT = {
  id: "12",
  name: "Website",
  identifier: "WEB",
  description: null,
  is_active: "1",
  is_public: "0",
  is_private: "0",
  token: "",
  owner_id: "0",
  default_swimlane: "Default swimlane",
  show_default_swimlane: "1",
  start_date: "0",
  end_date: "0",
  url: { board: "", list: "" },
};

const WRITES = ["createTask", "updateTask"];

interface ToolOutcome {
  isError?: boolean;
  content: { type: "text"; text: string }[];
  structuredContent?: unknown;
}

function fakeKanboard(opts: FakeOptions = {}) {
  const posts: (Rpc | Rpc[])[] = [];
  const timezones = [...(opts.timezones ?? ["America/New_York"])];
  let nextTaskId = 101;

  const answer = (call: Rpc): Answer => {
    if (call.method === "getProjectById") return { result: PROJECT };
    if (call.method === "getTimezone" && opts.timezoneAnswer !== undefined) return opts.timezoneAnswer();
    if (call.method === "getTimezone") return { result: timezones.length > 1 ? timezones.shift() : timezones[0] };
    if (opts.write !== undefined) return opts.write(call);
    return { result: call.method === "createTask" ? nextTaskId++ : true };
  };

  const fetchImpl = ((_url: unknown, init: { body: string }) => {
    const body = JSON.parse(init.body) as Rpc | Rpc[];
    posts.push(body);
    const calls = Array.isArray(body) ? body : [body];
    if (opts.writeStatus !== undefined && calls.some((call) => WRITES.includes(call.method))) {
      return Promise.resolve(new Response("", { status: opts.writeStatus }));
    }
    const answers = calls.flatMap((call) => {
      const given = answer(call);
      return given === undefined ? [] : [{ jsonrpc: "2.0", id: call.id, ...given }];
    });
    return Promise.resolve(Response.json(Array.isArray(body) ? answers : (answers[0] ?? {})));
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
    localConfig: false,
  };

  const run = async (call: () => Promise<ToolOutcome>): Promise<ToolOutcome & { text: string }> => {
    const outcome = await call().catch((err: unknown): ToolOutcome => toToolErrorResult(err));
    return { ...outcome, text: outcome.content[0]?.text ?? "" };
  };
  const short = (call: Rpc) => [call.method, call.params];

  return {
    posts,
    create: (input: object) => run(() => createTaskTool.handler({ project_id: 12, title: "T", ...input }, deps)),
    update: (input: object) => run(() => updateTaskTool.handler({ task_id: 7, ...input }, deps)),
    createBatch: (tasks: object[]) => run(() => createTasksBatchTool.handler({ project_id: 12, tasks }, deps)),
    /** Every request but the project check: `[method, params]`, or a list of them for a batch. */
    wire: () =>
      posts
        .filter((post) => Array.isArray(post) || post.method !== "getProjectById")
        .map((post) => (Array.isArray(post) ? post.map(short) : short(post))),
  };
}

const TZ = ["getTimezone", undefined];

// ---------------------------------------------------------------------------
// A — a date without an instant
// ---------------------------------------------------------------------------

describe("A: a date without an offset is Kanboard's wall clock", () => {
  it.each([
    ["2026-11-30", "2026-11-30 00:00"],
    ["2028-02-29", "2028-02-29 00:00"],
    ["2026-11-30T23:59", "2026-11-30 23:59"],
    ["2026-11-30 23:59", "2026-11-30 23:59"],
    ["2026-11-30T23:59:58", "2026-11-30 23:59"],
    ["2026-11-30 23:59:58.123", "2026-11-30 23:59"],
  ])("%s is sent as '%s', in one batch behind a getTimezone and without a call before it", async (input, sent) => {
    const kb = fakeKanboard({ timezones: ["Asia/Tokyo"] });
    await kb.create({ date_due: input });
    await kb.update({ date_started: input });
    await kb.createBatch([{ title: "a", date_due: input }, { title: "b", date_started: input }]);

    expect(kb.wire()).toEqual([
      [TZ, ["createTask", { project_id: 12, title: "T", date_due: sent }]],
      [TZ, ["updateTask", { id: 7, date_started: sent }]],
      [
        TZ,
        ["createTask", { project_id: 12, title: "a", date_due: sent }],
        ["createTask", { project_id: 12, title: "b", date_started: sent }],
      ],
    ]);
  });

  it("one task with a date is enough for the getTimezone in front of a whole create_tasks_batch", async () => {
    const kb = fakeKanboard();
    const result = await kb.createBatch([{ title: "a" }, { title: "b", date_due: null }, { title: "c", date_due: "2026-11-30" }]);

    expect(kb.wire()).toEqual([
      [
        TZ,
        ["createTask", { project_id: 12, title: "a" }],
        ["createTask", { project_id: 12, title: "b" }],
        ["createTask", { project_id: 12, title: "c", date_due: "2026-11-30 00:00" }],
      ],
    ]);
    expect(result.structuredContent).toEqual({
      created: [
        { index: 0, task_id: 101, title: "a" },
        { index: 1, task_id: 102, title: "b" },
        { index: 2, task_id: 103, title: "c" },
      ],
      failed: [],
    });
  });

  it.each<[string, () => Answer]>([
    ["null", () => ({ result: null })],
    ["an unknown timezone", () => ({ result: "Mars/Base" })],
    ["an error", () => ({ error: { code: 403, message: "Forbidden" } })],
    ["no answer", () => undefined],
  ])("%s for the getTimezone in front does not turn the write into an error", async (_name, timezoneAnswer) => {
    const kb = fakeKanboard({ timezoneAnswer });
    const updated = await kb.update({ date_due: "2026-11-30" });
    const created = await kb.create({ date_due: "2026-11-30" });
    const batch = await kb.createBatch([{ title: "a", date_due: "2026-11-30" }]);

    expect(kb.wire()).toEqual([
      [TZ, ["updateTask", { id: 7, date_due: "2026-11-30 00:00" }]],
      [TZ, ["createTask", { project_id: 12, title: "T", date_due: "2026-11-30 00:00" }]],
      [TZ, ["createTask", { project_id: 12, title: "a", date_due: "2026-11-30 00:00" }]],
    ]);
    expect(updated.structuredContent).toEqual({ ok: true, task_id: 7 });
    expect(created.structuredContent).toEqual({ task_id: 101, project_id: 12 });
    expect(batch.structuredContent).toEqual({ created: [{ index: 0, task_id: 102, title: "a" }], failed: [] });
  });

  it.each([
    "2026-02-30",
    "2026-13-01",
    "2026-11-00",
    "2026-11-30 25:00",
    "2026-11-30T23:60",
    "2026-02-30T10:00:00Z",
    "2026-11-30T10:00:00+25:00",
    "1969-12-31",
    "1969-12-31T00:00:00Z",
    -1,
    1_796_072_340_000,
  ])("%s does not exist, or Kanboard cannot hold it: VALIDATION_ERROR before any request", async (input) => {
    const kb = fakeKanboard();
    const result = await kb.update({ date_due: input });

    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/^VALIDATION_ERROR \[.+\]: .*'date_due'/);
    expect(kb.posts).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// B — an instant
// ---------------------------------------------------------------------------

describe("B: an instant is written in the timezone getTimezone reports", () => {
  it.each([
    // 2026-11-30T20:59:00Z in every notation; seconds are dropped
    ["America/New_York", 1_796_072_340, "2026-11-30 15:59"],
    ["America/New_York", "2026-11-30T20:59:00Z", "2026-11-30 15:59"],
    ["America/New_York", "2026-11-30T23:59:00+03:00", "2026-11-30 15:59"],
    ["America/New_York", "2026-11-30 23:59+0300", "2026-11-30 15:59"],
    ["America/New_York", "2026-11-30T15:29:59.999-05:30", "2026-11-30 15:59"],
    ["Asia/Tokyo", 1_796_072_340, "2026-12-01 05:59"],
    ["UTC", 1_796_072_340, "2026-11-30 20:59"],
    // summer time, and midnight as 00
    ["Europe/Berlin", "2026-06-30T22:05:00Z", "2026-07-01 00:05"],
  ])("%s: %s is sent as '%s', behind a getTimezone in the same batch", async (timezone, input, sent) => {
    const kb = fakeKanboard({ timezones: [timezone] });
    await kb.update({ date_due: input });
    const created = await kb.create({ date_started: input });

    expect(kb.wire()).toEqual([
      TZ,
      [TZ, ["updateTask", { id: 7, date_due: sent }]],
      TZ,
      [TZ, ["createTask", { project_id: 12, title: "T", date_started: sent }]],
    ]);
    expect(created.structuredContent).toEqual({ task_id: 101, project_id: 12 });
  });

  it("asks once for a whole batch, and leaves wall-clock dates of the same call alone", async () => {
    const kb = fakeKanboard({ timezones: ["Asia/Tokyo"] });
    await kb.createBatch([
      { title: "a", date_due: 1_796_072_340, date_started: "2026-11-01" },
      { title: "b" },
      { title: "c", date_due: "2026-11-30T20:59:00Z" },
    ]);

    expect(kb.wire()).toEqual([
      TZ,
      [
        TZ,
        ["createTask", { project_id: 12, title: "a", date_due: "2026-12-01 05:59", date_started: "2026-11-01 00:00" }],
        ["createTask", { project_id: 12, title: "b" }],
        ["createTask", { project_id: 12, title: "c", date_due: "2026-12-01 05:59" }],
      ],
    ]);
  });

  it.each([[null], [""], [false], [42], ["Mars/Base"]])(
    "a timezone answer of %j fails before any write",
    async (timezone) => {
      const kb = fakeKanboard({ timezones: [timezone] });
      const results = [
        await kb.update({ date_due: 1_796_072_340 }),
        await kb.create({ date_due: 1_796_072_340 }),
        await kb.createBatch([{ title: "a", date_due: 1_796_072_340 }]),
      ];

      for (const result of results) {
        expect(result.isError).toBe(true);
        expect(result.text).toMatch(/^UPSTREAM_ERROR \[getTimezone\]: .*timezone.*nothing was written/i);
      }
      expect(kb.wire()).toEqual([TZ, TZ, TZ]);
    },
  );

  it("a timezone that changed under the write is reported, with the tasks that were written", async () => {
    const changed = { timezones: ["America/New_York", "Asia/Tokyo"] };
    const updated = await fakeKanboard(changed).update({ date_due: 1_796_072_340 });
    const created = await fakeKanboard(changed).create({ date_due: 1_796_072_340 });
    const batch = await fakeKanboard({
      ...changed,
      write: (call) => ({ result: call.params?.["title"] === "b" ? false : 101 }),
    }).createBatch([{ title: "a", date_due: 1_796_072_340 }, { title: "b" }]);

    expect(updated.text).toMatch(/^UPSTREAM_ERROR \[updateTask\]: Task 7 was written, but .*date/);
    expect(created.text).toMatch(/^UPSTREAM_ERROR \[createTask\]: Task 101 was written, but .*date/);
    expect(batch.text).toMatch(/^UPSTREAM_ERROR \[createTask\]: 1 of 2 tasks were written \(id 101\), but .*date/);
  });

  describe("create_tasks_batch under a timezone that changed names the tasks that failed", () => {
    const MAY_BE_OFF =
      "but Kanboard did not confirm the timezone the dates were converted to, so a date may be off. " +
      "Do not repeat the call: read what was written with get_task, and correct a wrong date with update_task.";
    const createBatch = (titles: string[], failures: Record<string, Answer>) =>
      fakeKanboard({
        timezones: ["America/New_York", "Asia/Tokyo"],
        write: (call) => {
          const title = String(call.params?.["title"]);
          return title in failures ? failures[title] : { result: 500 };
        },
      }).createBatch(titles.map((title) => ({ title, date_due: 1_796_072_340 })));

    it("the sentence of a write that may be stored is not cut", async () => {
      const batch = await createBatch(["a", "b"], { b: {} as Answer });

      expect(batch.text).toContain(
        'index 1 "b": Malformed batch response item. The write may be stored: check before a retry.',
      );
    });

    it("each by its index, title and error, in the order of the input", async () => {
      const batch = await createBatch(['a "quoted"', "b", "c", "d"], {
        'a "quoted"': { result: false },
        c: { error: { code: 403, message: "Forbidden" } },
        d: undefined,
      });

      expect(batch.isError).toBe(true);
      expect(batch.text).toBe(
        `UPSTREAM_ERROR [createTask]: 1 of 4 tasks were written (id 500), ${MAY_BE_OFF} ` +
          'Failed: index 0 "a \\"quoted\\"": createTask returned false (pre-validate inputs); ' +
          'index 2 "c": Forbidden; index 3 "d": No response for call id 3. The write may be stored: check before a retry.',
      );
    });

    it("without failures the text ends as before", async () => {
      const batch = await createBatch(["a", "b"], {});

      expect(batch.text).toBe(`UPSTREAM_ERROR [createTask]: 2 of 2 tasks were written (id 500, 500), ${MAY_BE_OFF}`);
    });

    it("cuts long titles and errors, not through a character", async () => {
      const long = `${"x".repeat(49)}😀${"y".repeat(200)}`;
      const batch = await createBatch(["a", long], { [long]: { error: { code: -32603, message: "m".repeat(500) } } });

      expect(batch.text.split(" Failed: ")[1]).toBe(`index 1 "${"x".repeat(49)}😀…": ${"m".repeat(80)}….`);
    });

    it("with more than 20 failures: the first 20 and how many more, within the 4096 characters of an HTTP error", async () => {
      const titles = Array.from({ length: BATCH_TASK_CAP }, (_, i) => `${String(i)} ${"t".repeat(100)}`);
      const failures = Object.fromEntries(
        titles.slice(0, 21).map((title) => [title, { error: { code: -32603, message: "m".repeat(500) } }]),
      );
      const batch = await createBatch(titles, failures);

      expect(batch.text.match(/index \d+ /g)).toEqual(Array.from({ length: 20 }, (_, i) => `index ${String(i)} `));
      expect(batch.text).toMatch(/; and 1 more\.$/);
      expect(batch.text.length).toBeLessThan(4096);
    });
  });

  it("a write that failed is reported as failed, whatever the timezone did", async () => {
    const opts: FakeOptions = { timezones: ["America/New_York", "Asia/Tokyo"], write: () => ({ result: false }) };
    const updated = await fakeKanboard(opts).update({ date_due: 1_796_072_340 });
    const batch = await fakeKanboard(opts).createBatch([{ title: "a", date_due: 1_796_072_340 }]);

    expect(updated.text).toBe("UPSTREAM_ERROR [updateTask]: updateTask failed (Kanboard returned false — pre-validate inputs)");
    expect(batch.structuredContent).toMatchObject({ created: [], failed: [{ index: 0, title: "a" }] });
  });
});

// ---------------------------------------------------------------------------
// C — no date
// ---------------------------------------------------------------------------

describe("C: null and epoch 0 are no date", () => {
  it.each([[null], [0], ["1970-01-01T00:00:00Z"]])("%j clears on update and is left out on create", async (input) => {
    const kb = fakeKanboard();
    await kb.update({ date_due: input, date_started: input });
    await kb.create({ date_due: input, date_started: input });
    await kb.createBatch([{ title: "a", date_due: input, date_started: input }]);

    expect(kb.wire()).toEqual([
      ["updateTask", { id: 7, date_due: "", date_started: "" }],
      ["createTask", { project_id: 12, title: "T" }],
      [["createTask", { project_id: 12, title: "a" }]],
    ]);
  });
});

// ---------------------------------------------------------------------------
// D — no date in the input: the request of 0.4.1
// ---------------------------------------------------------------------------

describe("D: a call without dates sends what it always sent", () => {
  it("update_task: one updateTask call", async () => {
    const kb = fakeKanboard();
    const result = await kb.update({ title: "New", tags: ["x"], score: 3 });

    expect(kb.posts).toEqual([
      { jsonrpc: "2.0", id: 1, method: "updateTask", params: { id: 7, title: "New", tags: ["x"], score: 3 } },
    ]);
    expect(result.structuredContent).toEqual({ ok: true, task_id: 7 });
  });

  it("create_task: one createTask call after the project check", async () => {
    const kb = fakeKanboard();
    const result = await kb.create({ description: "d", column_id: 3 });

    expect(kb.posts.slice(1)).toEqual([
      {
        jsonrpc: "2.0",
        id: 2,
        method: "createTask",
        params: { project_id: 12, title: "T", description: "d", column_id: 3 },
      },
    ]);
    expect(result.structuredContent).toEqual({ task_id: 101, project_id: 12 });
  });

  it("create_tasks_batch: one batch of createTask items, ids from 0", async () => {
    const kb = fakeKanboard();
    const result = await kb.createBatch([{ title: "a", priority: 2 }, { title: "b" }]);

    expect(kb.posts.slice(1)).toEqual([
      [
        { jsonrpc: "2.0", id: 0, method: "createTask", params: { project_id: 12, title: "a", priority: 2 } },
        { jsonrpc: "2.0", id: 1, method: "createTask", params: { project_id: 12, title: "b" } },
      ],
    ]);
    expect(result.structuredContent).toEqual({
      created: [
        { index: 0, task_id: 101, title: "a" },
        { index: 1, task_id: 102, title: "b" },
      ],
      failed: [],
    });
  });
});

// ---------------------------------------------------------------------------
// E — errors with the leading getTimezone item
// ---------------------------------------------------------------------------

/** The date of the write, and the requests before it. A write without a date has no getTimezone in front. */
describe.each([
  ["a date without an offset", "2026-11-30", []],
  ["an instant", 1_796_072_340, [TZ]],
])("E: the getTimezone in front of %s changes no error", (_date, date_due, before) => {
  it("create_tasks_batch: created[] and failed[] are the same with and without it", async () => {
    const write = (call: Rpc): Answer => {
      switch (call.params?.["title"]) {
        case "false":
          return { result: false };
        case "forbidden":
          return { error: { code: 403, message: "Forbidden" } };
        case "invalid":
          return { error: { code: -32602, message: "Invalid params" } };
        case "lost":
          return undefined;
        default:
          return { result: 500 };
      }
    };
    const titles = ["ok", "false", "forbidden", "invalid", "lost", "ok"];
    const without = await fakeKanboard({ write }).createBatch(titles.map((title) => ({ title })));
    const kb = fakeKanboard({ write });
    const result = await kb.createBatch(titles.map((title) => ({ title, date_due })));

    expect(kb.wire()).toEqual([...before, [TZ, ...titles.map((): unknown[] => ["createTask", expect.anything()])]]);
    expect(result).toEqual(without);
    expect(result.structuredContent).toMatchObject({
      created: [{ index: 0, task_id: 500 }, { index: 5, task_id: 500 }],
      failed: [
        { index: 1, title: "false", error: { code: "API_ERROR" } },
        { index: 2, title: "forbidden", error: { code: "API_ERROR", message: "Forbidden" } },
        { index: 3, title: "invalid", error: { code: "RPC_ERROR", message: "Invalid params" } },
        { index: 4, title: "lost", error: { code: "RPC_ERROR", message: "No response for call id 4. The write may be stored: check before a retry" } },
      ],
    });
  });

  it("create_tasks_batch: the cap counts tasks, not the leading item", async () => {
    const kb = fakeKanboard();
    const tasks = Array.from({ length: BATCH_TASK_CAP }, (_, i) => ({ title: `t${String(i)}`, date_due }));
    const result = await kb.createBatch(tasks);

    expect(kb.wire().at(-1)).toHaveLength(BATCH_TASK_CAP + 1);
    expect(result.text).toBe("Created 100 of 100 tasks.");
    expect((await kb.createBatch([...tasks, { title: "one more" }])).text).toMatch(/^VALIDATION_ERROR/);
  });

  it.each([
    ["false", (): Answer => ({ result: false }), /^UPSTREAM_ERROR \[(create|update)Task\]: .*returned false/],
    ["a JSON-RPC error", (): Answer => ({ error: { code: -32602, message: "Invalid params" } }), /^UPSTREAM_ERROR \[(create|update)Task\]: Invalid params$/],
    ["403", (): Answer => ({ error: { code: 403, message: "Forbidden" } }), /^FORBIDDEN \[(create|update)Task\]: /],
    ["no answer", (): Answer => undefined, /^UPSTREAM_ERROR \[(create|update)Task\]: /],
  ])("create_task and update_task: %s for the write in the batch", async (_name, write, text) => {
    const kb = fakeKanboard({ write });
    expect((await kb.update({ date_due })).text).toMatch(text);
    expect((await kb.create({ date_due })).text).toMatch(text);
    expect(kb.wire()).toEqual([
      ...before,
      [TZ, ["updateTask", expect.anything()]],
      ...before,
      [TZ, ["createTask", expect.anything()]],
    ]);
  });

  it.each([503, 500, 403, 401])(
    "HTTP %i for a request with a write: same text as without it, and never sent again",
    async (writeStatus) => {
      const kb = fakeKanboard({ writeStatus });
      const calls = [
        (date: object) => kb.update({ title: "New", ...date }),
        (date: object) => kb.create(date),
        (date: object) => kb.createBatch([{ title: "a", ...date }]),
      ];
      for (const call of calls) {
        const without = await call({});
        const sent = kb.wire().length;
        expect((await call({ date_due })).text).toBe(without.text);
        expect(kb.wire().slice(sent)).toEqual([...before, [TZ, expect.any(Array)]]);
      }
    },
  );
});

// ---------------------------------------------------------------------------
// F — not a date
// ---------------------------------------------------------------------------

describe("F: a string that is no date is a VALIDATION_ERROR", () => {
  it.each(["not-a-date", "", "11/30/2026", "2026-11", "2026-11-30Z", "2026-11-30T10"])("%j", async (input) => {
    const kb = fakeKanboard();
    const results = [
      await kb.update({ date_started: input }),
      await kb.create({ date_started: input }),
      // the valid task is not written either
      await kb.createBatch([{ title: "a", date_due: 1_796_072_340 }, { title: "b", date_started: input }]),
    ];

    for (const result of results) {
      expect(result.isError).toBe(true);
      expect(result.text).toMatch(/^VALIDATION_ERROR \[.+\]: .*'date_started'/);
    }
    expect(kb.wire()).toEqual([]);
  });
});
