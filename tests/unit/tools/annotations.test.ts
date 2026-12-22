/**
 * Unit tests for the MCP tool annotations (spec S15).
 *
 * The EXPECTED table below is written out by hand on purpose: it is NOT derived
 * from `TOOL_ANNOTATIONS`. A change to any tool's annotations, or a new tool
 * without a row here, fails this file.
 *
 * Cases covered:
 * 1. Every tool's annotations equal its pinned row.
 * 2. Every tool in `allTools` has an entry, no entry is orphaned, and the pinned
 *    table covers exactly the registered tools.
 * 3. Every `delete_*` tool and `remove_project_user` is destructive and not read-only.
 * 4. `registerTools` passes `title` and `annotations` to `server.registerTool`.
 * 5. A real `McpServer` lists `title` and `annotations` in `tools/list`.
 * 6. A tool without an entry in `TOOL_ANNOTATIONS` makes `registerTools` throw
 *    an Error naming the tool, before any tool is registered.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { allTools, registerTools } from "../../../src/tools/index.js";
import type { ToolDeps } from "../../../src/tools/index.js";
import { TOOL_ANNOTATIONS } from "../../../src/tools/annotations.js";
import type { KanboardHandler } from "../../../src/handler/kanboard.js";
import type { Resolvers } from "../../../src/handler/resolvers.js";

// ---------------------------------------------------------------------------
// Pinned annotations — one explicit row per tool
// ---------------------------------------------------------------------------

interface PinnedAnnotations {
  title: string;
  readOnlyHint: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint: boolean;
}

const EXPECTED: Readonly<Record<string, PinnedAnnotations>> = {
  // read
  get_project: { title: "Get project", readOnlyHint: true, openWorldHint: false },
  get_task: { title: "Get task", readOnlyHint: true, openWorldHint: false },
  list_categories: { title: "List categories", readOnlyHint: true, openWorldHint: false },
  list_columns: { title: "List columns", readOnlyHint: true, openWorldHint: false },
  list_comments: { title: "List comments", readOnlyHint: true, openWorldHint: false },
  list_my_tasks: { title: "List my tasks", readOnlyHint: true, openWorldHint: false },
  list_overdue_tasks: { title: "List overdue tasks", readOnlyHint: true, openWorldHint: false },
  list_project_users: { title: "List project users", readOnlyHint: true, openWorldHint: false },
  list_projects: { title: "List projects", readOnlyHint: true, openWorldHint: false },
  list_subtasks: { title: "List subtasks", readOnlyHint: true, openWorldHint: false },
  list_swimlanes: { title: "List swimlanes", readOnlyHint: true, openWorldHint: false },
  list_tags: { title: "List tags", readOnlyHint: true, openWorldHint: false },
  list_tasks: { title: "List tasks", readOnlyHint: true, openWorldHint: false },
  search_tasks: { title: "Search tasks", readOnlyHint: true, openWorldHint: false },

  // write, nothing removed or overwritten
  add_project_user: { title: "Add project user", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  attach_file_to_task: { title: "Attach file to task", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  close_task: { title: "Close task", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  create_column: { title: "Create column", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  create_comment: { title: "Create comment", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  create_project: { title: "Create project", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  create_subtask: { title: "Create subtask", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  create_swimlane: { title: "Create swimlane", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  create_task: { title: "Create task", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  create_tasks_batch: { title: "Create tasks (batch)", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  move_column: { title: "Move column", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  move_swimlane: { title: "Move swimlane", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  move_task_position: { title: "Move task", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  reopen_task: { title: "Reopen task", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },

  // destructive: removes or overwrites
  delete_column: { title: "Delete column", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  delete_comment: { title: "Delete comment", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  delete_project: { title: "Delete project", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  delete_subtask: { title: "Delete subtask", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  delete_swimlane: { title: "Delete swimlane", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  delete_task: { title: "Delete task", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  delete_task_file: { title: "Delete task file", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  remove_project_user: { title: "Remove project user", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  update_column: { title: "Update column", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  update_comment: { title: "Update comment", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  update_project: { title: "Update project", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  update_subtask: { title: "Update subtask", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  update_swimlane: { title: "Update swimlane", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  update_task: { title: "Update task", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
};

const mockDeps: ToolDeps = {
  handler: {} as unknown as KanboardHandler,
  resolvers: {} as unknown as Resolvers,
};

function buildMockServer() {
  return { registerTool: vi.fn() };
}

function pinned(name: string): PinnedAnnotations {
  const row = EXPECTED[name];
  if (row === undefined) throw new Error(`no pinned annotations for ${name}`);
  return row;
}

// ---------------------------------------------------------------------------
// 1-3. The annotation table
// ---------------------------------------------------------------------------

describe("TOOL_ANNOTATIONS — pinned values", () => {
  it.each(Object.keys(EXPECTED))("%s has its pinned annotations", (name) => {
    expect(TOOL_ANNOTATIONS[name]).toEqual(pinned(name));
  });

  it("every tool in allTools has an entry", () => {
    for (const tool of allTools) {
      expect(TOOL_ANNOTATIONS[tool.name], `${tool.name} has no annotations`).toBeDefined();
    }
  });

  it("no entry is orphaned (every key names a tool in allTools)", () => {
    const toolNames = allTools.map((t) => t.name).sort();
    expect(Object.keys(TOOL_ANNOTATIONS).sort()).toEqual(toolNames);
  });

  it("the pinned table covers exactly the tools in allTools", () => {
    const toolNames = allTools.map((t) => t.name).sort();
    expect(Object.keys(EXPECTED).sort()).toEqual(toolNames);
  });

  it("every delete_* tool and remove_project_user is destructive and not read-only", () => {
    const removers = allTools
      .map((t) => t.name)
      .filter((name) => name.startsWith("delete_") || name === "remove_project_user");

    expect(removers).toHaveLength(8);
    for (const name of removers) {
      expect(TOOL_ANNOTATIONS[name]?.destructiveHint, `${name}: destructiveHint`).toBe(true);
      expect(TOOL_ANNOTATIONS[name]?.readOnlyHint, `${name}: readOnlyHint`).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// 4-5. registerTools passes title + annotations on
// ---------------------------------------------------------------------------

describe("registerTools — title and annotations", () => {
  it("passes the pinned title and annotations to server.registerTool for every tool", () => {
    const server = buildMockServer();

    registerTools(server as never, mockDeps);

    expect(server.registerTool).toHaveBeenCalledTimes(42);
    for (const call of server.registerTool.mock.calls) {
      const name = call[0] as string;
      const config = call[1] as { title?: string; annotations?: unknown };
      expect(config.title, `${name}: title`).toBe(pinned(name).title);
      expect(config.annotations, `${name}: annotations`).toEqual(pinned(name));
    }
  });

  it("a real McpServer lists the title and annotations of every tool in tools/list", async () => {
    const server = new McpServer({ name: "kanboard-mcp-test", version: "0.0.0" });
    registerTools(server, mockDeps);

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "annotations-test", version: "0.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(42);
      for (const tool of tools) {
        expect(tool.title, `${tool.name}: title`).toBe(pinned(tool.name).title);
        expect(tool.annotations, `${tool.name}: annotations`).toEqual(pinned(tool.name));
      }
    } finally {
      await client.close();
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 6. A tool without annotations cannot be registered
// ---------------------------------------------------------------------------

describe("registerTools — missing annotations", () => {
  afterEach(() => {
    vi.doUnmock("../../../src/tools/annotations.js");
    vi.resetModules();
  });

  it("throws an Error naming the tool and registers nothing", async () => {
    vi.resetModules();
    vi.doMock("../../../src/tools/annotations.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../../../src/tools/annotations.js")>();
      const { list_tasks: _omitted, ...rest } = actual.TOOL_ANNOTATIONS;
      return { ...actual, TOOL_ANNOTATIONS: rest };
    });
    const fresh = await import("../../../src/tools/index.js");
    const server = buildMockServer();

    expect(() => {
      fresh.registerTools(server as never, mockDeps);
    }).toThrow(/list_tasks/);
    expect(server.registerTool).not.toHaveBeenCalled();
  });
});
