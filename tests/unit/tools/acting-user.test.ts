/**
 * Tests for `deps.actingUserId` (delegated mode, design section 8, specs S31
 * and S46): "me" is the person the request is made for, never the account
 * whose credentials reach Kanboard.
 *
 * - `list_my_tasks` asks for `status:open assignee:<id>` and requires every
 *   row to be assigned to that id.
 * - `search_tasks` refuses `me` in the query and applies `assigned_to_me` by
 *   the person's id.
 *
 * Without `actingUserId` (stdio, HTTP with a personal token) both tools behave
 * exactly as before; one preserve case per tool pins that next to the new ones.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { listMyTasksTool } from "../../../src/tools/list-my-tasks.js";
import { searchTasksTool } from "../../../src/tools/search-tasks.js";
import { toToolErrorResult } from "../../../src/shared/errors.js";
import type { KanboardHandler } from "../../../src/handler/kanboard.js";
import type { Resolvers } from "../../../src/handler/resolvers.js";
import type { Project, Task, TaskRow } from "../../../src/shared/types.js";
import { fakeReadBatch, taskRow } from "./fake-read-batch.js";

const PERSON = 4711;
const ME_REFUSED =
  'VALIDATION_ERROR: "me" is not available in a delegated search; use assigned_to_me: true or assignee:<username>.';

function task(id: number, ownerId: number | null, projectId = 12): Task {
  return {
    id,
    project_id: projectId,
    title: `Task ${String(id)}`,
    description: "",
    status: true,
    column_id: 1,
    swimlane_id: 1,
    owner_id: ownerId,
    creator_id: null,
    category_id: null,
    color_id: "blue",
    position: 1,
    priority: 0,
    score: 0,
    reference: "",
    tags: [],
    date_creation: "2026-04-01T00:00:00.000Z",
    date_modification: "2026-04-27T00:00:00.000Z",
    date_due: null,
    date_started: null,
    date_moved: null,
    date_completed: null,
    url: `https://pm.example.com/?task_id=${String(id)}`,
  };
}

const PROJECT = { id: 12 } as Project;

interface Built {
  deps: { handler: KanboardHandler; resolvers: Resolvers; localConfig: false; pageByDefault: true; actingUserId?: number };
  searchTasks: ReturnType<typeof vi.fn<KanboardHandler["searchTasks"]>>;
  getMeId: ReturnType<typeof vi.fn<KanboardHandler["getMeId"]>>;
  getMyProjects: ReturnType<typeof vi.fn<KanboardHandler["getMyProjects"]>>;
  readBatch: ReturnType<typeof fakeReadBatch>;
  getProjectById: ReturnType<typeof vi.fn<KanboardHandler["getProjectById"]>>;
}

function build(rows: TaskRow[], actingUserId?: number): Built {
  const searchTasks = vi.fn<KanboardHandler["searchTasks"]>().mockResolvedValue(rows);
  const getMeId = vi.fn<KanboardHandler["getMeId"]>().mockResolvedValue(90);
  const getMyProjects = vi.fn<KanboardHandler["getMyProjects"]>().mockResolvedValue([PROJECT]);
  const readBatch = fakeReadBatch(rows);
  const getProjectById = vi.fn<KanboardHandler["getProjectById"]>().mockResolvedValue(PROJECT);
  const handler = { searchTasks, getMeId, getMyProjects, readBatch, getProjectById } as unknown as KanboardHandler;
  return {
    deps: {
      handler,
      resolvers: {} as unknown as Resolvers,
      localConfig: false,
      pageByDefault: true,
      ...(actingUserId === undefined ? {} : { actingUserId }),
    },
    searchTasks,
    getMeId,
    getMyProjects,
    readBatch,
    getProjectById,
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

afterEach(() => {
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------
// list_my_tasks
// ---------------------------------------------------------------------------

describe("list_my_tasks with an acting user", () => {
  it("searches by the person's id, never with me", async () => {
    const { deps, searchTasks } = build([taskRow(task(5, PERSON))], PERSON);

    const result = await listMyTasksTool.handler({ project_id: 12 }, deps);

    expect(searchTasks).toHaveBeenCalledOnce();
    expect(searchTasks).toHaveBeenCalledWith({ project_id: 12, query: `status:open assignee:${String(PERSON)}` });
    expect(result.structuredContent.tasks.map((t) => t.id)).toEqual([5]);
    expect(result.structuredContent.total).toBe(1);
  });

  it.each([
    ["assigned to the service account", 90],
    ["assigned to someone else", 7],
    ["assigned to nobody", null],
  ])("fails, and returns no task, when Kanboard returns a row %s", async (_name, owner) => {
    const { deps, readBatch } = build([taskRow(task(5, PERSON)), taskRow(task(6, owner))], PERSON);

    const text = await errorText(listMyTasksTool.handler({ project_id: 12 }, deps));

    expect(text).toMatch(/^UPSTREAM_ERROR \[searchTasks\]: /);
    expect(text).not.toContain("Task 6");
    // Nothing more is read once the answer is known to be wrong.
    expect(readBatch).not.toHaveBeenCalled();
  });

  it("checks every row, also beyond the page that is returned", async () => {
    const rows = [...Array.from({ length: 30 }, (_, i) => taskRow(task(i + 1, PERSON))), taskRow(task(99, 7))];
    const { deps } = build(rows, PERSON);

    expect(await errorText(listMyTasksTool.handler({ project_id: 12, limit: 5 }, deps))).toMatch(
      /^UPSTREAM_ERROR \[searchTasks\]: /,
    );
  });

  it("without an acting user: the query of 0.3.6, and no owner check (preserved)", async () => {
    const { deps, searchTasks } = build([taskRow(task(5, 3)), taskRow(task(6, null))]);

    const result = await listMyTasksTool.handler({ project_id: 12 }, deps);

    expect(searchTasks).toHaveBeenCalledWith({ project_id: 12, query: "assignee:me status:open" });
    expect(result.structuredContent.tasks.map((t) => t.id)).toEqual([5, 6]);
  });
});

// ---------------------------------------------------------------------------
// search_tasks
// ---------------------------------------------------------------------------

describe("search_tasks with an acting user", () => {
  it.each([
    "assignee:me",
    "ASSIGNEE:me",
    'assignee:"me"',
    'assignee:m"e',
    'assignee:"me"x',
    'assignee:me"',
    "creator:me",
    "subtask:assignee:me",
    "status:open assignee:me due:<today release",
    "assignee: me",
  ])("refuses the query %j before any call", async (query) => {
    const { deps, searchTasks, getMeId, getMyProjects, readBatch, getProjectById } = build([taskRow(task(5, PERSON))], PERSON);

    expect(await errorText(searchTasksTool.handler({ project_id: 12, query }, deps))).toBe(ME_REFUSED);
    expect(await errorText(searchTasksTool.handler({ all_projects: true, query }, deps))).toBe(ME_REFUSED);
    for (const mock of [searchTasks, getMeId, getMyProjects, readBatch, getProjectById]) {
      expect(mock).not.toHaveBeenCalled();
    }
  });

  it.each(["assignee:melanie", "assignee:4711", "status:open me", "title:me", "assignee:nobody"])(
    "sends the query %j unchanged",
    async (query) => {
      const { deps, searchTasks } = build([taskRow(task(5, PERSON))], PERSON);

      const result = await searchTasksTool.handler({ project_id: 12, query }, deps);

      expect(searchTasks).toHaveBeenCalledWith({ project_id: 12, query });
      expect(result.structuredContent.query).toBe(query);
    },
  );

  it("assigned_to_me keeps the tasks whose owner is the person, and never asks Kanboard who the caller is", async () => {
    const { deps, getMeId, searchTasks } = build(
      [taskRow(task(5, PERSON)), taskRow(task(6, 90)), taskRow(task(7, null)), taskRow(task(8, PERSON))],
      PERSON,
    );

    const result = await searchTasksTool.handler({ project_id: 12, query: "status:open", assigned_to_me: true }, deps);

    expect(result.structuredContent.tasks.map((t) => t.id)).toEqual([5, 8]);
    expect(result.structuredContent.total).toBe(2);
    expect(searchTasks).toHaveBeenCalledWith({ project_id: 12, query: "status:open" });
    expect(getMeId).not.toHaveBeenCalled();
  });

  it("without an acting user: me goes to Kanboard as before, and assigned_to_me uses getMe (preserved)", async () => {
    const { deps, searchTasks, getMeId } = build([taskRow(task(5, 90)), taskRow(task(6, PERSON))]);

    const result = await searchTasksTool.handler({ project_id: 12, query: "assignee:me", assigned_to_me: true }, deps);

    expect(searchTasks).toHaveBeenCalledWith({ project_id: 12, query: "assignee:me" });
    expect(getMeId).toHaveBeenCalledOnce();
    expect(result.structuredContent.tasks.map((t) => t.id)).toEqual([5]);
  });
});
