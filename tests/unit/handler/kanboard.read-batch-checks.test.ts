/**
 * Tests for what `KanboardHandler.readBatch` gained for delegated mode (design
 * sections 5 and 6): `overdue` (one `getOverdueTasksByProject` per project),
 * `tasks` (one `getTask` per id, always the LAST items of the batch) and
 * `searchesLast` (the searches after everything that is read by task id).
 *
 * The order matters: Kanboard runs a batch in order, and delegated mode
 * releases what it read by task id only when a lookup that ran AFTER the read
 * places the task in a visible project.
 *
 * A request without the new fields is sent and answered exactly as before:
 * `kanboard.test.ts` pins that, and one case here repeats it next to the new ones.
 */

import { describe, it, expect, vi, type Mock } from "vitest";
import { KanboardHandler } from "../../../src/handler/kanboard.js";
import type { ApiClient } from "../../../src/handler/api-client.js";
import { toToolErrorResult } from "../../../src/shared/errors.js";
import { createLogger } from "../../../src/shared/logger.js";
import type { BatchCall } from "../../../src/shared/types.js";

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

const RAW_OVERDUE = { id: "42", project_id: "12", title: "Fix bug", date_due: "1600000000", owner_id: "5", creator_id: "1" };

const ANSWERS: Record<string, unknown> = {
  searchTasks: [RAW_TASK],
  getTaskTags: { "1": "bug" },
  getProjectUsers: { "2": "Alice" },
  getAllComments: [],
  getAllSubtasks: [],
  getTask: RAW_TASK,
  getOverdueTasksByProject: [RAW_OVERDUE],
};

function build(answer: (call: BatchCall) => unknown = (call) => ANSWERS[call.method]): {
  handler: KanboardHandler;
  batchMock: Mock<ApiClient["batch"]>;
} {
  const batchMock = vi.fn<ApiClient["batch"]>((calls) =>
    Promise.resolve(
      calls.map((call) => {
        const result = answer(call);
        return result instanceof Error
          ? { ok: false as const, index: call.id, error: { code: 403, message: "Forbidden" } }
          : { ok: true as const, index: call.id, result };
      }),
    ),
  );
  const apiClient = { call: vi.fn(), batch: batchMock, baseUrl: KANBOARD_URL } as unknown as ApiClient;
  const handler = new KanboardHandler({ apiClient, logger: createLogger({ level: "silent" }), eagerGetMe: false });
  return { handler, batchMock };
}

const sent = (batchMock: Mock<ApiClient["batch"]>): [string, object][] =>
  (batchMock.mock.calls[0]?.[0] ?? []).map((call) => [call.method, call.params]);

async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    return toToolErrorResult(err).content[0]?.text ?? "";
  }
  throw new Error("expected a rejection");
}

describe("readBatch: a request without the new fields (preserved)", () => {
  it("sends searches first, in the order of 0.4.0 so far, and returns no tasks / overdue entry", async () => {
    const { handler, batchMock } = build();

    const result = await handler.readBatch({
      searches: [{ project_id: 12, query: "id:42" }],
      taskTags: [42],
      projectUsers: [12],
      comments: [42],
      subtasks: [42],
    });

    expect(sent(batchMock)).toEqual([
      ["searchTasks", { project_id: 12, query: "id:42" }],
      ["getTaskTags", { task_id: 42 }],
      ["getProjectUsers", { project_id: 12 }],
      ["getAllComments", { task_id: 42 }],
      ["getAllSubtasks", { task_id: 42 }],
    ]);
    expect(Object.keys(result).sort()).toEqual(["comments", "projectUsers", "searches", "subtasks", "taskTags"]);
  });
});

describe("readBatch: tasks (getTask per id, last)", () => {
  it("puts the getTask items after everything else and decodes them like getTask", async () => {
    const { handler, batchMock } = build();

    const result = await handler.readBatch({ comments: [42], tasks: [42], taskTags: [42] });

    expect(sent(batchMock)).toEqual([
      ["getTaskTags", { task_id: 42 }],
      ["getAllComments", { task_id: 42 }],
      ["getTask", { task_id: 42 }],
    ]);
    expect(result.tasks?.get(42)).toMatchObject({
      id: 42,
      project_id: 12,
      url: `${KANBOARD_URL}/?controller=TaskViewController&action=show&task_id=42&project_id=12`,
    });
  });

  it("puts them after the searches too, whichever way the searches are ordered", async () => {
    const first = build();
    const last = build();
    const request = { searches: [{ project_id: 12, query: "id:42" }], taskTags: [42], tasks: [42] };

    await first.handler.readBatch(request);
    await last.handler.readBatch({ ...request, searchesLast: true });

    expect(sent(first.batchMock).map(([method]) => method)).toEqual(["searchTasks", "getTaskTags", "getTask"]);
    expect(sent(last.batchMock).map(([method]) => method)).toEqual(["getTaskTags", "searchTasks", "getTask"]);
  });

  it("fails the whole batch when Kanboard answers null for a task: NOT_FOUND, no partial result", async () => {
    const { handler } = build((call) => (call.method === "getTask" ? null : ANSWERS[call.method]));

    expect(await rejection(handler.readBatch({ comments: [42], tasks: [42] }))).toMatch(/^NOT_FOUND \[getTask\]: /);
  });

  it("fails the whole batch when Kanboard refuses a task: FORBIDDEN", async () => {
    const { handler } = build((call) => (call.method === "getTask" ? new Error("refused") : ANSWERS[call.method]));

    expect(await rejection(handler.readBatch({ comments: [42], tasks: [42] }))).toBe("FORBIDDEN [getTask]: Forbidden");
  });

  it("fails the whole batch for a task that does not match the schema: UPSTREAM_ERROR", async () => {
    const { handler } = build((call) => (call.method === "getTask" ? { id: "42" } : ANSWERS[call.method]));

    expect(await rejection(handler.readBatch({ tasks: [42] }))).toMatch(/^UPSTREAM_ERROR \[getTask\]: /);
  });
});

describe("readBatch: searchesLast", () => {
  it("sends the searches after tags, project users, comments and subtasks, and keeps their order", async () => {
    const { handler, batchMock } = build();

    const result = await handler.readBatch({
      searches: [
        { project_id: 12, query: "id:42" },
        { project_id: 13, query: "id:43" },
      ],
      taskTags: [42],
      projectUsers: [12],
      comments: [42],
      subtasks: [42],
      searchesLast: true,
    });

    expect(sent(batchMock)).toEqual([
      ["getTaskTags", { task_id: 42 }],
      ["getProjectUsers", { project_id: 12 }],
      ["getAllComments", { task_id: 42 }],
      ["getAllSubtasks", { task_id: 42 }],
      ["searchTasks", { project_id: 12, query: "id:42" }],
      ["searchTasks", { project_id: 13, query: "id:43" }],
    ]);
    expect(result.searches).toHaveLength(2);
    expect(result.searches[0]?.[0]?.id).toBe(42);
  });
});

describe("readBatch: overdue (getOverdueTasksByProject per project)", () => {
  it("reads the overdue rows of several projects in one batch", async () => {
    const { handler, batchMock } = build((call) =>
      call.method === "getOverdueTasksByProject"
        ? [{ ...RAW_OVERDUE, project_id: String((call.params as { project_id: number }).project_id) }]
        : ANSWERS[call.method],
    );

    const result = await handler.readBatch({ overdue: [12, 13] });

    expect(batchMock).toHaveBeenCalledOnce();
    expect(sent(batchMock)).toEqual([
      ["getOverdueTasksByProject", { project_id: 12 }],
      ["getOverdueTasksByProject", { project_id: 13 }],
    ]);
    expect(result.overdue?.get(12)).toEqual([
      { id: 42, project_id: 12, title: "Fix bug", date_due: "2020-09-13T12:26:40.000Z", owner_id: 5, creator_id: 1 },
    ]);
    expect(result.overdue?.get(13)?.[0]?.project_id).toBe(13);
  });

  it("fails the whole batch when one project is refused", async () => {
    const { handler } = build((call) =>
      (call.params as { project_id: number }).project_id === 13 ? new Error("refused") : ANSWERS[call.method],
    );

    expect(await rejection(handler.readBatch({ overdue: [12, 13] }))).toBe("FORBIDDEN [getOverdueTasksByProject]: Forbidden");
  });

  it("makes no call for empty lists", async () => {
    const { handler, batchMock } = build();

    const result = await handler.readBatch({ overdue: [], tasks: [], searchesLast: true });

    expect(batchMock).not.toHaveBeenCalled();
    expect(result.overdue?.size).toBe(0);
    expect(result.tasks?.size).toBe(0);
  });
});
