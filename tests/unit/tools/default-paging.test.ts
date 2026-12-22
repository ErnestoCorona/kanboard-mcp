/**
 * Default paging of every list tool, per transport (spec S19, S26; owner
 * decision L11 of odd/tasks/http-transport-v040.md).
 *
 * - `limit` is optional in every list tool's input schema, with no Zod default;
 *   `offset` keeps its default 0.
 * - `deps.pageByDefault` unset (stdio): without `limit` the tool returns the
 *   whole list from `offset`, `limit: null`, `total` = full count (as 0.3.6
 *   returned everything).
 * - `deps.pageByDefault: true` (HTTP): without `limit` the default applies —
 *   25 for task and comment lists, 100 for every other list.
 * - an explicit `limit` pages in both.
 *
 * Every list holds 150 items: more than both HTTP defaults and more than the
 * largest `limit` a caller may ask for.
 */

import { describe, it, expect, vi } from "vitest";
import type { z } from "zod";
import { listCategoriesTool } from "../../../src/tools/list-categories.js";
import { listColumnsTool } from "../../../src/tools/list-columns.js";
import { listCommentsTool } from "../../../src/tools/list-comments.js";
import { listMyTasksTool } from "../../../src/tools/list-my-tasks.js";
import { listOverdueTasksTool } from "../../../src/tools/list-overdue-tasks.js";
import { listProjectUsersTool } from "../../../src/tools/list-project-users.js";
import { listProjectsTool } from "../../../src/tools/list-projects.js";
import { listSubtasksTool } from "../../../src/tools/list-subtasks.js";
import { listSwimlanesTool } from "../../../src/tools/list-swimlanes.js";
import { listTagsTool } from "../../../src/tools/list-tags.js";
import { listTasksTool } from "../../../src/tools/list-tasks.js";
import { searchTasksTool } from "../../../src/tools/search-tasks.js";
import { getTaskTool } from "../../../src/tools/get-task.js";
import type { KanboardHandler } from "../../../src/handler/kanboard.js";
import type { Resolvers } from "../../../src/handler/resolvers.js";
import { createFakeApi, defaultData, manyTasks } from "./fake-api-client.js";

const COUNT = 150;
const resolvers = {} as unknown as Resolvers;

interface Structured {
  total: number;
  limit: number | null;
  offset: number;
  [key: string]: unknown;
}

interface ListTool {
  name: string;
  inputSchema: z.ZodObject<z.ZodRawShape>;
  handler: (raw: unknown, deps: never) => Promise<{ content: { text: string }[]; structuredContent: Structured }>;
}

/** The tools differ in their result types; the table only needs this common shape. */
const asList = (tool: unknown): ListTool => tool as ListTool;

interface Case {
  tool: ListTool;
  /** Result key of the list. */
  key: string;
  /** The default limit over HTTP. */
  httpDefault: number;
  /** The smallest valid input (required fields only). */
  input: Record<string, unknown>;
  /** Fresh deps over a list of COUNT items; `pageByDefault` as given (omitted when undefined). */
  deps: (pageByDefault: boolean | undefined) => unknown;
  /** Id of one item of the list (ids of the full list are 1..COUNT or 1001..1000+COUNT). */
  idOf: (item: Record<string, unknown>) => number;
}

function withPaging(base: Record<string, unknown>, pageByDefault: boolean | undefined): unknown {
  return pageByDefault === undefined ? base : { ...base, pageByDefault };
}

/** A vi.fn handler whose `method` answers COUNT items `item(0..COUNT-1)`. */
function fnDeps(method: keyof KanboardHandler, item: (i: number) => Record<string, unknown>) {
  return (pageByDefault: boolean | undefined): unknown => {
    const items = Array.from({ length: COUNT }, (_, i) => item(i));
    const handler = {
      [method]: vi.fn().mockResolvedValue(items),
      getProjectById: vi.fn().mockResolvedValue({ id: 12 }),
    } as unknown as KanboardHandler;
    return withPaging({ handler, resolvers, localConfig: false }, pageByDefault);
  };
}

/** The real handler over the in-memory Kanboard: COUNT open, overdue tasks of project 12 assigned to me. */
function taskDeps(pageByDefault: boolean | undefined): unknown {
  const api = createFakeApi(
    defaultData({ tasks: manyTasks(COUNT).map((t) => ({ ...t, date_due: 1_700_100_000 })) }),
  );
  return withPaging({ handler: api.handler, resolvers, localConfig: false }, pageByDefault);
}

const byId = (item: Record<string, unknown>): number => Number(item["id"]);

const CASES: Case[] = [
  {
    tool: asList(listProjectsTool),
    key: "projects",
    httpDefault: 100,
    input: {},
    deps: fnDeps("getMyProjects", (i) => ({ id: i + 1, name: `P${String(i)}` })),
    idOf: byId,
  },
  {
    tool: asList(listColumnsTool),
    key: "columns",
    httpDefault: 100,
    input: { project_id: 12 },
    deps: fnDeps("getColumns", (i) => ({ id: i + 1, title: `C${String(i)}` })),
    idOf: byId,
  },
  {
    tool: asList(listCategoriesTool),
    key: "categories",
    httpDefault: 100,
    input: { project_id: 12 },
    deps: fnDeps("getAllCategories", (i) => ({ id: i + 1, name: `Cat${String(i)}` })),
    idOf: byId,
  },
  {
    tool: asList(listTagsTool),
    key: "tags",
    httpDefault: 100,
    input: { project_id: 12 },
    deps: fnDeps("getTagsByProject", (i) => ({ id: i + 1, name: `Tag${String(i)}` })),
    idOf: byId,
  },
  {
    tool: asList(listSwimlanesTool),
    key: "swimlanes",
    httpDefault: 100,
    input: { project_id: 12 },
    deps: fnDeps("getActiveSwimlanes", (i) => ({ id: i + 1, name: `S${String(i)}` })),
    idOf: byId,
  },
  {
    tool: asList(listProjectUsersTool),
    key: "users",
    httpDefault: 100,
    input: { project_id: 12 },
    deps: fnDeps("getProjectUsers", (i) => ({ user_id: i + 1, username: `u${String(i)}` })),
    idOf: (item) => Number(item["user_id"]),
  },
  {
    tool: asList(listSubtasksTool),
    key: "subtasks",
    httpDefault: 100,
    input: { task_id: 101 },
    deps: fnDeps("getAllSubtasks", (i) => ({ id: i + 1, task_id: 101, title: `St${String(i)}` })),
    idOf: byId,
  },
  {
    tool: asList(listCommentsTool),
    key: "comments",
    httpDefault: 25,
    input: { task_id: 101 },
    deps: fnDeps("getAllComments", (i) => ({ id: i + 1, task_id: 101, comment: `c${String(i)}` })),
    idOf: byId,
  },
  {
    tool: asList(listTasksTool),
    key: "tasks",
    httpDefault: 25,
    input: { project_id: 12 },
    deps: taskDeps,
    idOf: (item) => byId(item) - 1000,
  },
  {
    tool: asList(listMyTasksTool),
    key: "tasks",
    httpDefault: 25,
    input: { project_id: 12 },
    deps: taskDeps,
    idOf: (item) => byId(item) - 1000,
  },
  {
    tool: asList(listOverdueTasksTool),
    key: "tasks",
    httpDefault: 25,
    input: {},
    deps: taskDeps,
    idOf: (item) => byId(item) - 1000,
  },
  {
    tool: asList(searchTasksTool),
    key: "tasks",
    httpDefault: 25,
    input: { project_id: 12, query: "status:open" },
    deps: taskDeps,
    idOf: (item) => byId(item) - 1000,
  },
];

/** Ids from..to (inclusive), as numbered by `idOf`. */
const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);

async function run(c: Case, input: Record<string, unknown>, pageByDefault: boolean | undefined): Promise<{ ids: number[]; structured: Structured; text: string }> {
  const result = await c.tool.handler({ ...c.input, ...input }, c.deps(pageByDefault) as never);
  const items = result.structuredContent[c.key] as Record<string, unknown>[];
  return { ids: items.map(c.idOf), structured: result.structuredContent, text: result.content[0]?.text ?? "" };
}

describe.each(CASES)("$tool.name — default paging per transport (S19, S26, L11)", (c) => {
  it("input schema: limit optional with no default (1-100 when given); offset defaults to 0", () => {
    const parsed = c.tool.inputSchema.parse(c.input) as Record<string, unknown>;
    const limit = c.tool.inputSchema.shape["limit"];

    expect(parsed["limit"]).toBeUndefined();
    expect(parsed["offset"]).toBe(0);
    expect(limit?.isOptional()).toBe(true);
    expect(limit?.description).toContain(`default: ${String(c.httpDefault)} over HTTP; all items over stdio`);
    for (const bad of [0, 101, 2.5]) {
      expect(c.tool.inputSchema.safeParse({ ...c.input, limit: bad }).success, `limit ${String(bad)}`).toBe(false);
    }
  });

  it("stdio (pageByDefault unset), no limit: every item, limit null, total = full count", async () => {
    const { ids, structured, text } = await run(c, {}, undefined);

    expect(ids).toEqual(range(1, COUNT));
    expect(structured).toMatchObject({ total: COUNT, limit: null, offset: 0 });
    expect(JSON.parse(text)).toEqual(structured);
  });

  it("stdio, offset without limit: the rest of the list from offset, limit null", async () => {
    const { ids, structured } = await run(c, { offset: 140 }, undefined);

    expect(ids).toEqual(range(141, COUNT));
    expect(structured).toMatchObject({ total: COUNT, limit: null, offset: 140 });
  });

  it("stdio, explicit limit: one page", async () => {
    const { ids, structured } = await run(c, { limit: 10, offset: 5 }, undefined);

    expect(ids).toEqual(range(6, 15));
    expect(structured).toMatchObject({ total: COUNT, limit: 10, offset: 5 });
  });

  it(`HTTP (pageByDefault true), no limit: the first ${String(c.httpDefault)}, with the full total`, async () => {
    const { ids, structured } = await run(c, {}, true);

    expect(ids).toEqual(range(1, c.httpDefault));
    expect(structured).toMatchObject({ total: COUNT, limit: c.httpDefault, offset: 0 });
  });

  it("HTTP, explicit limit and offset: one page", async () => {
    const { ids, structured } = await run(c, { limit: 3, offset: 147 }, true);

    expect(ids).toEqual(range(148, COUNT));
    expect(structured).toMatchObject({ total: COUNT, limit: 3, offset: 147 });
  });

  it("pageByDefault false behaves as unset: every item", async () => {
    const { ids, structured } = await run(c, {}, false);

    expect(ids).toHaveLength(COUNT);
    expect(structured.limit).toBeNull();
  });
});

describe("get_task include — fixed caps in both transports", () => {
  it.each([undefined, true])("pageByDefault %s: first 25 comments, first 100 subtasks", async (pageByDefault) => {
    const comments = Array.from({ length: 30 }, (_, i) => ({
      id: 7000 + i,
      user_id: 3,
      comment: `c${String(i)}`,
      date_creation: 1_700_000_000 + i,
      date_modification: 1_700_000_000 + i,
    }));
    const subtasks = Array.from({ length: COUNT }, (_, i) => ({
      id: String(i + 1),
      task_id: "101",
      title: `St${String(i)}`,
      status: "0",
      user_id: "0",
      time_estimated: "0",
      time_spent: "0",
      position: String(i + 1),
    }));
    const api = createFakeApi(defaultData({ comments: { 101: comments }, subtasks: { 101: subtasks } }));
    const deps = withPaging({ handler: api.handler, resolvers }, pageByDefault) as Parameters<typeof getTaskTool.handler>[1];

    const { structuredContent } = await getTaskTool.handler({ task_id: 101, include: ["comments", "subtasks"] }, deps);

    expect(structuredContent.comments?.map((c) => c.id)).toEqual(comments.slice(0, 25).map((c) => c.id));
    expect(structuredContent.subtasks?.map((s) => s.id)).toEqual(range(1, 100));
  });
});
