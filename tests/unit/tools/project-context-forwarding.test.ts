/**
 * Every tool that resolves a project context forwards `deps.localConfig === false`
 * to `resolveProjectContext` (spec S12), and forwards nothing otherwise so the
 * stdio default stays unchanged.
 *
 * Strategy: `resolveProjectContext` is mocked to record its options and then
 * reject with a sentinel, so each tool stops right after the call and no
 * KanboardHandler method is needed.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../../src/tools/kanboard-context.js", () => ({
  resolveProjectContext: vi.fn(),
}));

import { resolveProjectContext } from "../../../src/tools/kanboard-context.js";
import { createColumnTool } from "../../../src/tools/create-column.js";
import { createSwimlaneTool } from "../../../src/tools/create-swimlane.js";
import { createTaskTool } from "../../../src/tools/create-task.js";
import { createTasksBatchTool } from "../../../src/tools/create-tasks-batch.js";
import { listCategoriesTool } from "../../../src/tools/list-categories.js";
import { listColumnsTool } from "../../../src/tools/list-columns.js";
import { listMyTasksTool } from "../../../src/tools/list-my-tasks.js";
import { listOverdueTasksTool } from "../../../src/tools/list-overdue-tasks.js";
import { listProjectUsersTool } from "../../../src/tools/list-project-users.js";
import { listSwimlanesTool } from "../../../src/tools/list-swimlanes.js";
import { listTagsTool } from "../../../src/tools/list-tags.js";
import { listTasksTool } from "../../../src/tools/list-tasks.js";
import { moveTaskPositionTool } from "../../../src/tools/move-task-position.js";
import { searchTasksTool } from "../../../src/tools/search-tasks.js";
import type { ToolDeps } from "../../../src/tools/index.js";
import type { KanboardHandler } from "../../../src/handler/kanboard.js";
import type { Resolvers } from "../../../src/handler/resolvers.js";

const mockResolve = vi.mocked(resolveProjectContext);
const STOP = new Error("stop after resolveProjectContext");

interface ToolUnderTest {
  name: string;
  handler: (raw: unknown, deps: ToolDeps) => Promise<unknown>;
}

const CASES: [name: string, tool: ToolUnderTest, input: Record<string, unknown>][] = [
  ["create_column", createColumnTool, { project_id: 7, title: "Col" }],
  ["create_swimlane", createSwimlaneTool, { project_id: 7, name: "Lane" }],
  ["create_task", createTaskTool, { project_id: 7, title: "Task" }],
  ["create_tasks_batch", createTasksBatchTool, { project_id: 7, tasks: [{ title: "Task" }] }],
  ["list_categories", listCategoriesTool, { project_id: 7 }],
  ["list_columns", listColumnsTool, { project_id: 7 }],
  ["list_my_tasks", listMyTasksTool, { project_id: 7 }],
  ["list_overdue_tasks", listOverdueTasksTool, { scope: "project", project_id: 7 }],
  ["list_project_users", listProjectUsersTool, { project_id: 7 }],
  ["list_swimlanes", listSwimlanesTool, { project_id: 7 }],
  ["list_tags", listTagsTool, { project_id: 7 }],
  ["list_tasks", listTasksTool, { project_id: 7 }],
  ["move_task_position", moveTaskPositionTool, { project_id: 7, task_id: 1, column_id: 2 }],
  ["search_tasks", searchTasksTool, { project_id: 7, query: "status:open" }],
];

const handler = {} as unknown as KanboardHandler;
const resolvers = {} as unknown as Resolvers;

beforeEach(() => {
  mockResolve.mockReset();
  mockResolve.mockRejectedValue(STOP);
});

describe.each(CASES)("%s — project context options", (_name, tool, input) => {
  it("forwards localConfig: false when deps.localConfig is false", async () => {
    await expect(tool.handler(input, { handler, resolvers, localConfig: false })).rejects.toBe(STOP);

    expect(mockResolve).toHaveBeenCalledOnce();
    expect(mockResolve).toHaveBeenCalledWith(handler, { explicitProjectId: 7, localConfig: false });
  });

  it("forwards no localConfig when deps.localConfig is unset or true (stdio default)", async () => {
    await expect(tool.handler(input, { handler, resolvers })).rejects.toBe(STOP);
    await expect(tool.handler(input, { handler, resolvers, localConfig: true })).rejects.toBe(STOP);

    expect(mockResolve).toHaveBeenCalledTimes(2);
    for (const call of mockResolve.mock.calls) {
      expect(call[0]).toBe(handler);
      expect(call[1]).toStrictEqual({ explicitProjectId: 7 });
    }
  });
});
