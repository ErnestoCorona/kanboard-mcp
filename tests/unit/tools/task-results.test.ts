/**
 * Task results of get_task, list_tasks, list_my_tasks and list_overdue_tasks
 * (spec S17, S18, S19, S20, S21, S23), against the REAL KanboardHandler over
 * the in-memory Kanboard API (fake-api-client.ts, Kanboard v1.2.59 shapes).
 *
 * Cases covered:
 * - every previous Task field still holds (one test per tool)
 * - names next to ids, counters, tags filled, no e-mail
 * - url: Kanboard's absolute value kept; a relative one rebuilt from KANBOARD_URL
 * - get_task include: comments (list_comments shape) and subtasks in the same batch
 * - limit/offset/total on the task lists; text content = JSON of the structured result
 * - list_overdue_tasks reads Kanboard's overdue rows (no is_active / column_id) and enriches them
 * - Kanboard round trips per tool call
 * - a task missing from the enrichment search → UPSTREAM_ERROR
 */

import { describe, it, expect } from "vitest";
import { getTaskTool } from "../../../src/tools/get-task.js";
import { listTasksTool } from "../../../src/tools/list-tasks.js";
import { listMyTasksTool } from "../../../src/tools/list-my-tasks.js";
import { listOverdueTasksTool } from "../../../src/tools/list-overdue-tasks.js";
import { toToolErrorResult } from "../../../src/shared/errors.js";
import type { Resolvers } from "../../../src/handler/resolvers.js";
import type { Task } from "../../../src/shared/types.js";
import {
  BASE_URL,
  PUBLIC_URL,
  createFakeApi,
  defaultData,
  manyTasks,
  type FakeApi,
  type FakeData,
} from "./fake-api-client.js";

/** HTTP deps: no local config, and a list without `limit` returns its default page (S19). */
interface Deps {
  handler: FakeApi["handler"];
  resolvers: Resolvers;
  localConfig: false;
  pageByDefault: true;
}

function setup(data: FakeData = defaultData()): { api: FakeApi; deps: Deps } {
  const api = createFakeApi(data);
  return {
    api,
    deps: { handler: api.handler, resolvers: {} as unknown as Resolvers, localConfig: false, pageByDefault: true },
  };
}

async function errorText(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    return toToolErrorResult(err).content[0]?.text ?? "";
  }
  throw new Error("expected the tool call to fail");
}

/** Task 101 as the pre-0.4.0 contract returned it (every field of `Task`). */
const PREVIOUS_FIELDS_101: Omit<Task, "tags"> = {
  id: 101,
  project_id: 12,
  title: "Fix login",
  description: "",
  status: true,
  column_id: 2,
  swimlane_id: 1,
  owner_id: 3,
  creator_id: 5,
  category_id: 7,
  color_id: "blue",
  position: 1,
  priority: 0,
  score: 0,
  reference: "",
  date_creation: "2023-11-14T22:13:20.000Z",
  date_modification: "2023-11-14T22:21:40.000Z",
  date_due: "2023-11-16T02:00:00.000Z",
  date_started: null,
  date_moved: "2023-11-14T22:13:20.000Z",
  date_completed: null,
  url: `${PUBLIC_URL}/?controller=TaskViewController&action=show&task_id=101`,
};

const NAMES_101 = {
  project_name: "Website",
  column_name: "Doing",
  swimlane_name: "Default swimlane",
  category_name: "Bug",
  owner_username: "alice",
  owner_name: "Alice Doe",
  creator_username: null,
  creator_name: "Carol Roe",
};

const COUNTERS_101 = {
  nb_comments: 2,
  nb_subtasks: 3,
  nb_completed_subtasks: 1,
  time_estimated: 4,
  time_spent: 1.5,
};

// ---------------------------------------------------------------------------
// get_task
// ---------------------------------------------------------------------------

describe("get_task", () => {
  it("keeps every previous field and adds names, counters and tags", async () => {
    const { deps } = setup();

    const result = await getTaskTool.handler({ task_id: 101 }, deps);

    expect(result.structuredContent).toEqual({
      ...PREVIOUS_FIELDS_101,
      tags: ["auth", "urgent"],
      ...NAMES_101,
      ...COUNTERS_101,
    });
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual(result.structuredContent);
    expect(result.content[0]?.text).not.toContain("@example.com");
  });

  it("makes 2 round trips: getTask, then one batch (searchTasks id:, getTaskTags, getProjectUsers)", async () => {
    const { api, deps } = setup();

    await getTaskTool.handler({ task_id: 101 }, deps);

    expect(api.trips.map((t) => t.kind)).toEqual(["call", "batch"]);
    expect(api.trips[0]?.methods).toEqual(["getTask"]);
    expect(api.trips[1]?.methods.sort()).toEqual(["getProjectUsers", "getTaskTags", "searchTasks"]);
    expect(api.trips[1]?.params).toContainEqual({ project_id: 12, query: "id:101" });
  });

  it("rebuilds a relative url from KANBOARD_URL (S20)", async () => {
    const { deps } = setup();

    const { structuredContent } = await getTaskTool.handler({ task_id: 102 }, deps);

    expect(structuredContent.url).toBe(`${BASE_URL}/?controller=TaskViewController&action=show&task_id=102&project_id=12`);
  });

  it("builds the url when Kanboard returns none", async () => {
    const data = defaultData();
    data.tasks = data.tasks.map((t) => (t.id === 101 ? { ...t, url: null } : t));
    const { deps } = setup(data);

    const { structuredContent } = await getTaskTool.handler({ task_id: 101 }, deps);

    expect(structuredContent.url).toBe(`${BASE_URL}/?controller=TaskViewController&action=show&task_id=101&project_id=12`);
  });

  it("include: comments and subtasks come in the same batch", async () => {
    const { api, deps } = setup();

    const { structuredContent } = await getTaskTool.handler({ task_id: 101, include: ["comments", "subtasks"] }, deps);

    expect(structuredContent.comments).toEqual([
      {
        id: 900,
        task_id: 101,
        user_id: 5,
        username: "carol",
        name: "Carol Roe",
        date_creation: "2023-11-14T22:15:00.000Z",
        date_modification: "2023-11-14T22:15:00.000Z",
        comment: "First!",
      },
      {
        id: 901,
        task_id: 101,
        user_id: 4,
        username: "bob",
        name: "bob",
        date_creation: "2023-11-14T22:16:40.000Z",
        date_modification: "2023-11-14T22:18:20.000Z",
        comment: "Second",
      },
    ]);
    expect(structuredContent.subtasks).toEqual([
      { id: 50, task_id: 101, title: "Reproduce", status: 2, user_id: 3, time_estimated: 1, time_spent: 1 },
    ]);
    expect(api.trips.map((t) => t.kind)).toEqual(["call", "batch"]);
    expect(api.trips[1]?.methods).toContain("getAllComments");
    expect(api.trips[1]?.methods).toContain("getAllSubtasks");
  });

  it("include: comments returns at most the first 25", async () => {
    const comments = Array.from({ length: 30 }, (_, i) => ({
      id: 7000 + i,
      user_id: 3,
      comment: `c${String(i)}`,
      date_creation: 1_700_000_000 + i,
      date_modification: 1_700_000_000 + i,
    }));
    const { deps } = setup(defaultData({ comments: { 101: comments } }));

    const { structuredContent } = await getTaskTool.handler({ task_id: 101, include: ["comments"] }, deps);

    expect(structuredContent.comments).toHaveLength(25);
    expect(structuredContent.comments?.[0]?.id).toBe(7000);
    expect(structuredContent).not.toHaveProperty("subtasks");
  });

  it("without include: no comments / subtasks keys and no extra calls", async () => {
    const { api, deps } = setup();

    const { structuredContent } = await getTaskTool.handler({ task_id: 101 }, deps);

    expect(structuredContent).not.toHaveProperty("comments");
    expect(structuredContent).not.toHaveProperty("subtasks");
    expect(api.methods()).not.toContain("getAllComments");
    expect(api.methods()).not.toContain("getAllSubtasks");
  });

  it("rejects an unknown include value", async () => {
    const { api, deps } = setup();

    expect(await errorText(getTaskTool.handler({ task_id: 101, include: ["files"] }, deps))).toMatch(
      /^VALIDATION_ERROR/,
    );
    expect(api.trips).toHaveLength(0);
  });

  it("NOT_FOUND when Kanboard returns null for the task", async () => {
    const { deps } = setup();

    expect(await errorText(getTaskTool.handler({ task_id: 999 }, deps))).toMatch(/^NOT_FOUND \[getTask\]: /);
  });

  it("a task the enrichment search does not return → UPSTREAM_ERROR", async () => {
    const { api, deps } = setup();
    api.override("searchTasks", () => []);

    expect(await errorText(getTaskTool.handler({ task_id: 101 }, deps))).toMatch(/^UPSTREAM_ERROR \[searchTasks\]: /);
  });
});

// ---------------------------------------------------------------------------
// list_tasks
// ---------------------------------------------------------------------------

describe("list_tasks", () => {
  it("keeps { tasks, project_id, status_id } and every previous task field; adds total/limit/offset", async () => {
    const { deps } = setup();

    const result = await listTasksTool.handler({ project_id: 12 }, deps);

    expect(result.structuredContent).toMatchObject({ project_id: 12, status_id: 1, total: 2, limit: 25, offset: 0 });
    expect(result.structuredContent.tasks[0]).toEqual({
      ...PREVIOUS_FIELDS_101,
      tags: ["auth", "urgent"],
      ...NAMES_101,
      ...COUNTERS_101,
    });
    expect(result.structuredContent.tasks[1]).toMatchObject({
      id: 102,
      url: `${BASE_URL}/?controller=TaskViewController&action=show&task_id=102&project_id=12`,
      owner_name: "bob",
      tags: [],
    });
  });

  it("text content is the JSON of the structured result (no longer a bare array)", async () => {
    const { deps } = setup();

    const result = await listTasksTool.handler({ project_id: 12 }, deps);

    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual(result.structuredContent);
  });

  it("status_id 0 lists closed tasks", async () => {
    const { deps } = setup();

    const { structuredContent } = await listTasksTool.handler({ project_id: 12, status_id: 0 }, deps);

    expect(structuredContent.tasks.map((t) => [t.id, t.status])).toEqual([[103, false]]);
  });

  it("makes 3 round trips: project check, getAllTasks, one batch with searchTasks by ids", async () => {
    const { api, deps } = setup();

    await listTasksTool.handler({ project_id: 12 }, deps);

    expect(api.trips.map((t) => [t.kind, t.methods[0]])).toEqual([
      ["call", "getProjectById"],
      ["call", "getAllTasks"],
      ["batch", "searchTasks"],
    ]);
    expect(api.trips[2]?.params[0]).toEqual({ project_id: 12, query: "id:101 id:102" });
  });

  it("limit / offset / total: default 25, offset past the end → empty, bounds rejected", async () => {
    const { api, deps } = setup(defaultData({ tasks: manyTasks(30) }));

    const first = await listTasksTool.handler({ project_id: 12 }, deps);
    const last = await listTasksTool.handler({ project_id: 12, offset: 25, limit: 10 }, deps);
    const past = await listTasksTool.handler({ project_id: 12, offset: 30 }, deps);

    expect(first.structuredContent.tasks).toHaveLength(25);
    expect(first.structuredContent.total).toBe(30);
    expect(last.structuredContent.tasks.map((t) => t.id)).toEqual([1026, 1027, 1028, 1029, 1030]);
    expect(last.structuredContent).toMatchObject({ limit: 10, offset: 25, total: 30 });
    expect(past.structuredContent).toMatchObject({ tasks: [], total: 30 });

    const before = api.trips.length;
    for (const bad of [{ limit: 0 }, { limit: 101 }, { offset: -1 }]) {
      expect(await errorText(listTasksTool.handler({ project_id: 12, ...bad }, deps))).toMatch(/^VALIDATION_ERROR/);
    }
    expect(api.trips.length).toBe(before);
  });
});

// ---------------------------------------------------------------------------
// list_my_tasks
// ---------------------------------------------------------------------------

describe("list_my_tasks", () => {
  it("keeps { tasks } with every previous task field; adds names, total/limit/offset", async () => {
    const { api, deps } = setup();

    const result = await listMyTasksTool.handler({ project_id: 12 }, deps);

    expect(result.structuredContent).toMatchObject({ total: 1, limit: 25, offset: 0 });
    expect(result.structuredContent.tasks).toEqual([
      {
        ...PREVIOUS_FIELDS_101,
        // searchTasks rows carry no url: built from KANBOARD_URL
        url: `${BASE_URL}/?controller=TaskViewController&action=show&task_id=101&project_id=12`,
        tags: ["auth", "urgent"],
        ...NAMES_101,
        ...COUNTERS_101,
      },
    ]);
    expect(api.trips.find((t) => t.methods[0] === "searchTasks")?.params[0]).toEqual({
      project_id: 12,
      query: "assignee:me status:open",
    });
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual(result.structuredContent);
  });

  it("limit and offset page the result", async () => {
    const { deps } = setup(defaultData({ tasks: manyTasks(30) }));

    const { structuredContent } = await listMyTasksTool.handler({ project_id: 12, limit: 5, offset: 5 }, deps);

    expect(structuredContent.tasks.map((t) => t.id)).toEqual([1006, 1007, 1008, 1009, 1010]);
    expect(structuredContent.total).toBe(30);
  });
});

// ---------------------------------------------------------------------------
// list_overdue_tasks
// ---------------------------------------------------------------------------

describe("list_overdue_tasks", () => {
  it("scope mine: reads Kanboard's overdue rows (no is_active / column_id) and returns full, named tasks", async () => {
    const { api, deps } = setup();

    const result = await listOverdueTasksTool.handler({}, deps);

    expect(result.structuredContent).toMatchObject({ total: 2, limit: 25, offset: 0 });
    expect(result.structuredContent.tasks.map((t) => t.id)).toEqual([101, 201]);
    expect(result.structuredContent.tasks[0]).toEqual({
      ...PREVIOUS_FIELDS_101,
      url: `${BASE_URL}/?controller=TaskViewController&action=show&task_id=101&project_id=12`,
      tags: ["auth", "urgent"],
      ...NAMES_101,
      ...COUNTERS_101,
    });
    expect(result.structuredContent.tasks[1]).toMatchObject({ id: 201, project_name: "Ops", column_name: "Backlog" });
    expect(api.trips.map((t) => t.kind)).toEqual(["call", "batch"]);
    expect(api.trips[1]?.params).toEqual(
      expect.arrayContaining([
        { project_id: 12, query: "id:101" },
        { project_id: 13, query: "id:201" },
      ]),
    );
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual(result.structuredContent);
  });

  it("scope project and scope all", async () => {
    const { deps } = setup();

    const project = await listOverdueTasksTool.handler({ scope: "project", project_id: 12 }, deps);
    const all = await listOverdueTasksTool.handler({ scope: "all" }, deps);

    expect(project.structuredContent.tasks.map((t) => t.id)).toEqual([101]);
    expect(all.structuredContent.tasks.map((t) => t.id)).toEqual([101, 201]);
  });

  it("limit and offset page the result; an empty page makes no batch", async () => {
    const { api, deps } = setup();

    const { structuredContent } = await listOverdueTasksTool.handler({ offset: 2 }, deps);

    expect(structuredContent).toMatchObject({ tasks: [], total: 2, offset: 2 });
    expect(api.trips.map((t) => t.kind)).toEqual(["call"]);
  });
});
