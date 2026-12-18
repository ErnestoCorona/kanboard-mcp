/**
 * Enrichment cost of long task lists (src/tools/task-enrichment.ts): an
 * unpaged stdio list can hold hundreds or thousands of tasks (decision L11),
 * so the enrichment batch is chunked and stays bounded per Kanboard request.
 *
 * - `searchTasks "id:..."` carries at most SEARCH_IDS_PER_QUERY (100) ids per
 *   batch item; every task of the list is still read.
 * - one JSON-RPC batch carries at most BATCH_MAX_ITEMS (500) items; a larger
 *   enrichment is split into ceil(items / 500) batches, sent one after the other.
 * - up to 500 items it is ONE batch, as before.
 * - every task keeps its names and tags; a failed item in any chunk fails the
 *   tool call (never a silently partial result).
 *
 * The REAL KanboardHandler over the in-memory Kanboard API (fake-api-client.ts);
 * deps without `pageByDefault` (stdio), so a list without `limit` is unpaged.
 */

import { describe, it, expect } from "vitest";
import { listTasksTool } from "../../../src/tools/list-tasks.js";
import { listOverdueTasksTool } from "../../../src/tools/list-overdue-tasks.js";
import { searchTasksTool } from "../../../src/tools/search-tasks.js";
import { BATCH_MAX_ITEMS, SEARCH_IDS_PER_QUERY } from "../../../src/tools/task-enrichment.js";
import { toToolErrorResult } from "../../../src/shared/errors.js";
import type { Resolvers } from "../../../src/handler/resolvers.js";
import { createFakeApi, defaultData, manyTasks, type FakeApi, type FakeTask, type RoundTrip } from "./fake-api-client.js";

const resolvers = {} as unknown as Resolvers;

/** `count` tasks of project 12 (ids 1001..), each with one tag named after its id. */
function tagged(count: number): FakeTask[] {
  return manyTasks(count).map((t) => ({ ...t, tags: { "1": `tag-${String(t.id)}` } }));
}

function setup(tasks: FakeTask[]): { api: FakeApi; deps: { handler: FakeApi["handler"]; resolvers: Resolvers; localConfig: false } } {
  const api = createFakeApi(defaultData({ tasks }));
  return { api, deps: { handler: api.handler, resolvers, localConfig: false } };
}

async function errorText(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    return toToolErrorResult(err).content[0]?.text ?? "";
  }
  throw new Error("expected the tool call to fail");
}

const batches = (api: FakeApi): RoundTrip[] => api.trips.filter((t) => t.kind === "batch");
const count = (trip: RoundTrip, method: string): number => trip.methods.filter((m) => m === method).length;

/** The ids each `searchTasks "id:..."` item asks for, over every batch. */
function searchedIds(api: FakeApi): number[][] {
  return batches(api).flatMap((trip) =>
    trip.methods.flatMap((method, i) => {
      if (method !== "searchTasks") return [];
      const query = (trip.params[i] as { query: string }).query;
      return [[...query.matchAll(/\bid:(\d+)/g)].map((m) => Number(m[1]))];
    }),
  );
}

describe("task enrichment — chunked and bounded per Kanboard request", () => {
  it("limits: 100 ids per searchTasks query, 500 items per JSON-RPC batch", () => {
    expect(SEARCH_IDS_PER_QUERY).toBe(100);
    expect(BATCH_MAX_ITEMS).toBe(500);
  });

  it("list_tasks, 250 tasks unpaged: ONE batch with 3 searchTasks (100+100+50 ids) and 250 getTaskTags", async () => {
    const { api, deps } = setup(tagged(250));

    const { structuredContent } = await listTasksTool.handler({ project_id: 12 }, deps);

    expect(structuredContent).toMatchObject({ total: 250, limit: null, offset: 0 });
    expect(structuredContent.tasks).toHaveLength(250);
    expect(structuredContent.tasks.map((t) => t.id)).toEqual(manyTasks(250).map((t) => t.id));
    for (const task of structuredContent.tasks) {
      expect(task.tags).toEqual([`tag-${String(task.id)}`]);
      expect(task).toMatchObject({ project_name: "Website", column_name: "Backlog", owner_username: "alice" });
    }
    expect(api.trips.map((t) => t.kind)).toEqual(["call", "call", "batch"]);
    const [batch] = batches(api);
    expect(batch?.methods).toHaveLength(253);
    expect(batch && count(batch, "searchTasks")).toBe(3);
    expect(batch && count(batch, "getTaskTags")).toBe(250);
    expect(searchedIds(api).map((ids) => ids.length)).toEqual([100, 100, 50]);
    expect(searchedIds(api).flat()).toEqual(manyTasks(250).map((t) => t.id));
  });

  it("list_tasks, 1000 tasks unpaged: 1010 items split into 3 sequential batches of at most 500", async () => {
    const { api, deps } = setup(tagged(1000));

    const { structuredContent } = await listTasksTool.handler({ project_id: 12 }, deps);

    expect(structuredContent).toMatchObject({ total: 1000, limit: null });
    expect(structuredContent.tasks.map((t) => t.id)).toEqual(manyTasks(1000).map((t) => t.id));
    expect(structuredContent.tasks.every((t) => t.tags.length === 1 && t.tags[0] === `tag-${String(t.id)}`)).toBe(true);
    expect(api.trips.map((t) => t.kind)).toEqual(["call", "call", "batch", "batch", "batch"]);
    expect(batches(api).map((t) => t.methods.length)).toEqual([500, 500, 10]);
    expect(batches(api).reduce((n, t) => n + count(t, "searchTasks"), 0)).toBe(10);
    expect(batches(api).reduce((n, t) => n + count(t, "getTaskTags"), 0)).toBe(1000);
    expect(searchedIds(api).every((ids) => ids.length === 100)).toBe(true);
  });

  it("search_tasks, 600 rows unpaged: searchTasks + 2 batches (600 getTaskTags)", async () => {
    const { api, deps } = setup(tagged(600));

    const { structuredContent } = await searchTasksTool.handler({ project_id: 12, query: "status:open" }, deps);

    expect(structuredContent).toMatchObject({ total: 600, limit: null });
    expect(structuredContent.tasks.every((t) => t.tags[0] === `tag-${String(t.id)}`)).toBe(true);
    expect(api.trips.map((t) => [t.kind, t.methods.length])).toEqual([
      ["call", 1],
      ["call", 1],
      ["batch", 500],
      ["batch", 100],
    ]);
  });

  it("list_overdue_tasks over two projects: ids chunked per project, getProjectUsers once per project", async () => {
    const overdue = (t: FakeTask): FakeTask => ({ ...t, date_due: 1_700_100_000, creator_id: 5 });
    const ops = manyTasks(30).map((t) => overdue({ ...t, id: t.id + 5000, project_id: 13 }));
    const { api, deps } = setup([...tagged(150).map(overdue), ...ops]);

    const { structuredContent } = await listOverdueTasksTool.handler({}, deps);

    expect(structuredContent).toMatchObject({ total: 180, limit: null });
    expect(structuredContent.tasks.map((t) => t.project_name)).toEqual([
      ...Array<string>(150).fill("Website"),
      ...Array<string>(30).fill("Ops"),
    ]);
    // Creator 5 (Carol) is no assignee of the result: her name comes from getProjectUsers
    // (a member of project 12, not of project 13).
    const creators = (projectId: number): (string | null)[] => [
      ...new Set(structuredContent.tasks.filter((t) => t.project_id === projectId).map((t) => t.creator_name)),
    ];
    expect(creators(12)).toEqual(["Carol Roe"]);
    expect(creators(13)).toEqual([null]);
    expect(searchedIds(api).map((ids) => ids.length)).toEqual([100, 50, 30]);
    const [batch] = batches(api);
    expect(batches(api)).toHaveLength(1);
    expect(batch && count(batch, "getProjectUsers")).toBe(2);
    expect(batch?.methods).toHaveLength(3 + 180 + 2);
  });

  it("a failed item in the last chunk fails the tool call: no partial result", async () => {
    const { api, deps } = setup(tagged(1000));
    api.override("getTaskTags", (params) => (params["task_id"] === 2000 ? false : {}));

    expect(await errorText(listTasksTool.handler({ project_id: 12 }, deps))).toMatch(/^UPSTREAM_ERROR \[getTaskTags\]: /);
    expect(batches(api)).toHaveLength(3);
  });

  it("over HTTP (pageByDefault) a page of 100 is ONE batch", async () => {
    const { api, deps } = setup(tagged(1000));

    const { structuredContent } = await listTasksTool.handler({ project_id: 12, limit: 100 }, { ...deps, pageByDefault: true });

    expect(structuredContent.tasks).toHaveLength(100);
    expect(batches(api).map((t) => t.methods.length)).toEqual([101]);
  });
});
