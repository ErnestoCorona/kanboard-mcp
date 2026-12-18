/**
 * T18 for the handler layer (`KanboardHandler`):
 *
 * - Finding D of the T16 check: a malformed answer of Kanboard can hold
 *   millions of items, and every dropped item used to log one warning. Now one
 *   decode logs the first few one by one and, when it dropped more, one line
 *   with how many. What is returned does not change.
 * - Delegated mode needs every item of a failed `readBatch`: which items
 *   failed and why, and what the others answered. The error thrown is the one
 *   it always was (modes 1 and 2 see no difference); `readBatchOutcome` reads
 *   the rest from it.
 */

import { describe, it, expect, vi, type Mock } from "vitest";
import { PassThrough } from "node:stream";
import pino from "pino";
import { KanboardHandler, MAX_DROPPED_ITEM_WARNINGS, readBatchOutcome } from "../../../src/handler/kanboard.js";
import type { ApiClient } from "../../../src/handler/api-client.js";
import { AuthError, KanboardApiError, NotFoundError, toToolErrorResult } from "../../../src/shared/errors.js";
import type { BatchCall, BatchResult } from "../../../src/shared/types.js";

const KANBOARD_URL = "https://kb.example.com";

const RAW_TASK = {
  id: "42",
  project_id: "12",
  title: "Fix bug",
  is_active: "1",
  column_id: "3",
  swimlane_id: "1",
  owner_id: "0",
  creator_id: "1",
  category_id: "0",
  date_creation: "1700000000",
  date_modification: "1700000000",
  date_due: "0",
  date_started: "0",
  date_moved: "0",
  date_completed: "0",
  url: "",
};

const comment = (id: number): Record<string, unknown> => ({
  id: String(id),
  task_id: "42",
  user_id: "7",
  date_creation: "1700000000",
  date_modification: "1700000000",
  comment: `comment ${String(id)}`,
  reference: "",
  visibility: "app-user",
  username: "alice",
  name: "Alice",
  email: null,
  avatar_path: null,
});

/** A comment the schema refuses: its task id is not a number. */
const broken = (id: number): Record<string, unknown> => ({ ...comment(id), task_id: "not-a-number" });

interface Built {
  handler: KanboardHandler;
  call: Mock;
  batch: Mock<ApiClient["batch"]>;
  warnings: () => Record<string, unknown>[];
}

function build(opts: { call?: (method: string) => unknown; batch?: (calls: BatchCall[]) => BatchResult<unknown>[] } = {}): Built {
  const lines: string[] = [];
  const sink = new PassThrough();
  sink.on("data", (chunk: Buffer) => lines.push(...chunk.toString("utf8").split("\n").filter((l) => l !== "")));
  const logger = pino({ level: "warn" }, sink);
  const call = vi.fn((method: string) => Promise.resolve(opts.call?.(method)));
  const batch = vi.fn<ApiClient["batch"]>((calls) => Promise.resolve(opts.batch?.(calls) ?? []));
  const apiClient = { call, batch, baseUrl: KANBOARD_URL } as unknown as ApiClient;
  const handler = new KanboardHandler({ apiClient, logger, eagerGetMe: false });
  return {
    handler,
    call,
    batch,
    warnings: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((l) => l["level"] === 40),
  };
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

// ---------------------------------------------------------------------------
// Finding D: bounded warnings
// ---------------------------------------------------------------------------

describe("dropped items are logged within a bound (finding D)", () => {
  it("logs at most a few malformed rows one by one, then one line with the count; the result is unchanged", async () => {
    const rows = [comment(1), ...Array.from({ length: 2_000 }, (_, i) => broken(100 + i)), comment(2)];
    const { handler, warnings } = build({ call: () => rows });

    const comments = await handler.getAllComments(42);
    await flush();

    expect(comments.map((c) => c.id)).toEqual([1, 2]);
    const logged = warnings();
    expect(logged).toHaveLength(MAX_DROPPED_ITEM_WARNINGS + 1);
    expect(MAX_DROPPED_ITEM_WARNINGS).toBe(5);
    for (const [i, line] of logged.slice(0, MAX_DROPPED_ITEM_WARNINGS).entries()) {
      expect(line).toMatchObject({ method: "getAllComments", index: i + 1, msg: "decodeGetList: dropping malformed item" });
    }
    expect(logged[MAX_DROPPED_ITEM_WARNINGS]).toMatchObject({
      method: "getAllComments",
      dropped: 2_000,
      logged: MAX_DROPPED_ITEM_WARNINGS,
      msg: "decodeGetList: more malformed items were dropped than are logged one by one",
    });
  });

  it("logs every dropped row, and no count line, when there are not more than the bound", async () => {
    const rows = [comment(1), broken(2), broken(3), broken(4), broken(5), broken(6)];
    const { handler, warnings } = build({ call: () => rows });

    expect((await handler.getAllComments(42)).map((c) => c.id)).toEqual([1]);
    await flush();

    expect(warnings()).toHaveLength(5);
    expect(warnings().every((line) => line["msg"] === "decodeGetList: dropping malformed item")).toBe(true);
  });

  it("logs nothing for a list without malformed rows", async () => {
    const { handler, warnings } = build({ call: () => [comment(1), comment(2)] });

    await handler.getAllComments(42);
    await flush();

    expect(warnings()).toEqual([]);
  });

  it("bounds each decode of a batch on its own", async () => {
    const many = Array.from({ length: 50 }, (_, i) => broken(i + 1));
    const { handler, warnings } = build({
      batch: (calls) => calls.map((c) => ({ ok: true as const, index: c.id, result: many })),
    });

    const result = await handler.readBatch({ comments: [41, 42] });
    await flush();

    expect(result.comments.get(41)).toEqual([]);
    expect(result.comments.get(42)).toEqual([]);
    expect(warnings()).toHaveLength(2 * (MAX_DROPPED_ITEM_WARNINGS + 1));
  });

  it("bounds the dropped entries of getProjectUsers and getTaskTags the same way", async () => {
    const users: Record<string, unknown> = { "1": "Ann" };
    for (let i = 0; i < 40; i++) users[`x${String(i)}`] = "bad key";
    for (let i = 2; i < 40; i++) users[String(i)] = i;
    const tags = Array.from({ length: 30 }, (_, i) => (i === 0 ? "kept" : i));
    const { handler, warnings } = build({ call: (method) => (method === "getProjectUsers" ? users : tags) });

    expect(await handler.getProjectUsers(12)).toEqual([{ user_id: 1, username: "Ann" }]);
    expect(await handler.getTaskTags(42)).toEqual(["kept"]);
    await flush();

    const logged = warnings();
    expect(logged).toHaveLength(2 * (MAX_DROPPED_ITEM_WARNINGS + 1));
    expect(logged[MAX_DROPPED_ITEM_WARNINGS]).toMatchObject({ method: "getProjectUsers", dropped: 78 });
    expect(logged[2 * MAX_DROPPED_ITEM_WARNINGS + 1]).toMatchObject({ method: "getTaskTags", dropped: 29 });
  });
});

// ---------------------------------------------------------------------------
// readBatch: what a failed batch read nevertheless
// ---------------------------------------------------------------------------

describe("readBatch: what a failed batch read nevertheless (delegated mode)", () => {
  const answers = (calls: BatchCall[], fail: Record<string, { code: number; message: string } | "decode">): BatchResult<unknown>[] =>
    calls.map((c) => {
      const how = fail[c.method];
      if (how === "decode") return { ok: true as const, index: c.id, result: false };
      if (how !== undefined) return { ok: false as const, index: c.id, error: how };
      const result: unknown =
        c.method === "getTask" ? RAW_TASK : c.method === "searchTasks" ? [RAW_TASK] : c.method === "getTaskTags" ? { "1": "bug" } : [];
      return { ok: true as const, index: c.id, result };
    });

  it("throws the error it always threw: the first failed item in batch order", async () => {
    const { handler } = build({
      batch: (calls) => answers(calls, { getAllComments: { code: -32603, message: "Internal error" }, getTask: { code: 403, message: "Forbidden" } }),
    });

    const err: unknown = await handler.readBatch({ comments: [42], tasks: [42] }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(KanboardApiError);
    expect(err).not.toBeInstanceOf(AuthError);
    expect(toToolErrorResult(err).content[0]?.text).toBe("UPSTREAM_ERROR [getAllComments]: Internal error");
  });

  it("carries every failure with its list and key, and every item that was answered", async () => {
    const { handler } = build({
      batch: (calls) =>
        answers(calls, { getAllComments: { code: -32603, message: "Internal error" }, getTask: { code: 403, message: "Forbidden" } }),
    });

    const err: unknown = await handler
      .readBatch({ searches: [{ project_id: 12, query: "id:42" }], searchesLast: true, taskTags: [42], comments: [42], tasks: [42] })
      .catch((e: unknown) => e);
    const outcome = readBatchOutcome(err);

    expect(outcome?.failures.map((f) => [f.list, f.key])).toEqual([
      ["comments", 42],
      ["tasks", 42],
    ]);
    expect(outcome?.failures[1]?.error).toBeInstanceOf(AuthError);
    expect(outcome?.result.taskTags.get(42)).toEqual(["bug"]);
    expect(outcome?.result.searches[0]?.map((t) => t.id)).toEqual([42]);
    expect(outcome?.result.comments.has(42)).toBe(false);
    expect(outcome?.result.tasks?.has(42)).toBe(false);
  });

  it("decodes the items after a failed one, and records a decode failure like an error answer", async () => {
    const { handler } = build({ batch: (calls) => answers(calls, { getTaskTags: "decode" }) });

    const err: unknown = await handler.readBatch({ taskTags: [42], subtasks: [42], tasks: [42] }).catch((e: unknown) => e);
    const outcome = readBatchOutcome(err);

    expect(toToolErrorResult(err).content[0]?.text).toBe("UPSTREAM_ERROR [getTaskTags]: getTaskTags failed (Kanboard returned false)");
    expect(outcome?.failures.map((f) => [f.list, f.key])).toEqual([["taskTags", 42]]);
    expect(outcome?.result.subtasks.get(42)).toEqual([]);
    expect(outcome?.result.tasks?.get(42)?.project_id).toBe(12);
  });

  it("leaves a failed search out instead of standing in an empty list for it", async () => {
    const { handler } = build({ batch: (calls) => answers(calls, { searchTasks: { code: 403, message: "Forbidden" } }) });

    const err: unknown = await handler.readBatch({ searches: [{ project_id: 12, query: "x" }], taskTags: [42] }).catch((e: unknown) => e);
    const outcome = readBatchOutcome(err);

    expect(outcome?.failures.map((f) => [f.list, f.key])).toEqual([["searches", 0]]);
    expect(outcome?.result.searches[0]).toBeUndefined();
  });

  it("records an item Kanboard did not answer at all", async () => {
    const { handler } = build({ batch: (calls) => answers(calls, {}).filter((a) => a.index !== 2) });

    const err: unknown = await handler.readBatch({ taskTags: [42], comments: [42] }).catch((e: unknown) => e);

    expect(toToolErrorResult(err).content[0]?.text).toBe("UPSTREAM_ERROR [getAllComments]: getAllComments: no answer in the batch response");
    expect(readBatchOutcome(err)?.failures.map((f) => [f.list, f.key])).toEqual([["comments", 42]]);
  });

  it("records Kanboard's null for a task as not found", async () => {
    const { handler } = build({
      batch: (calls) => calls.map((c) => ({ ok: true as const, index: c.id, result: c.method === "getTask" ? null : {} })),
    });

    const err: unknown = await handler.readBatch({ taskTags: [42], tasks: [42] }).catch((e: unknown) => e);

    expect(readBatchOutcome(err)?.failures[0]?.error).toBeInstanceOf(NotFoundError);
  });

  it("is nothing for an error that is not one of a batch item", () => {
    const thrown = new KanboardApiError("getTask", "HTTP 500 error", { code: 500 });

    expect(readBatchOutcome(thrown)).toBeUndefined();
    expect(readBatchOutcome(undefined)).toBeUndefined();
    expect(readBatchOutcome("text")).toBeUndefined();
  });

  it("succeeds as before when every item is answered", async () => {
    const { handler } = build({ batch: (calls) => answers(calls, {}) });

    const result = await handler.readBatch({ searches: [{ project_id: 12, query: "id:42" }], taskTags: [42] });

    expect(result.searches).toHaveLength(1);
    expect(result.searches[0]?.[0]?.id).toBe(42);
    expect(result.taskTags.get(42)).toEqual(["bug"]);
  });
});
