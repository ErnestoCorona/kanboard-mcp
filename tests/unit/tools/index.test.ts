/**
 * Unit tests for src/tools/index.ts
 *
 * Strategy:
 * - `allTools` structural assertions (length, names, required fields).
 * - `registerTools` mock-server assertions (registerTool called 42×, correct names).
 * - No real McpServer or KanboardHandler constructed — fully mocked.
 *
 * Cases covered:
 * 1. allTools has exactly 42 entries.
 * 2. All 42 expected tool names are present.
 * 3. Each tool has name, description, inputSchema, and handler defined.
 * 4. registerTools calls server.registerTool exactly 42 times.
 * 5. registerTools registers each tool by its correct name.
 * 6. The registered callback delegates to the tool handler with (args, deps).
 * 7. Registration options: default and explicit defaults register all 42;
 *    `localFiles: false` drops the local-file tools (S13); `readOnly: true`
 *    keeps only the read-only tools (S14).
 * 8. Tool errors come back as `isError` results with the stable codes of S22,
 *    including through a real McpServer; unknown errors become a generic
 *    INTERNAL_ERROR and are logged server-side.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type pino from "pino";
import { allTools, registerTools } from "../../../src/tools/index.js";
import type { ToolDeps } from "../../../src/tools/index.js";
import { listProjectsTool } from "../../../src/tools/list-projects.js";
import type { KanboardHandler } from "../../../src/handler/kanboard.js";
import type { Resolvers } from "../../../src/handler/resolvers.js";
import {
  AuthError,
  ConfigError,
  KanboardApiError,
  NotFoundError,
  TimeoutError,
  ValidationError,
} from "../../../src/shared/errors.js";

// ---------------------------------------------------------------------------
// Expected tool names in alphabetical order
// ---------------------------------------------------------------------------

const EXPECTED_NAMES = [
  "add_project_user",
  "attach_file_to_task",
  "close_task",
  "create_column",
  "create_comment",
  "create_project",
  "create_subtask",
  "create_swimlane",
  "create_task",
  "create_tasks_batch",
  "delete_column",
  "delete_comment",
  "delete_project",
  "delete_subtask",
  "delete_swimlane",
  "delete_task",
  "delete_task_file",
  "get_project",
  "get_task",
  "list_categories",
  "list_columns",
  "list_comments",
  "list_my_tasks",
  "list_overdue_tasks",
  "list_projects",
  "list_subtasks",
  "list_swimlanes",
  "list_tags",
  "list_tasks",
  "list_project_users",
  "move_column",
  "move_swimlane",
  "move_task_position",
  "remove_project_user",
  "reopen_task",
  "search_tasks",
  "update_column",
  "update_comment",
  "update_project",
  "update_subtask",
  "update_swimlane",
  "update_task",
] as const;

// ---------------------------------------------------------------------------
// Mock deps
// ---------------------------------------------------------------------------

const mockDeps: ToolDeps = {
  handler: {} as unknown as KanboardHandler,
  resolvers: {} as unknown as Resolvers,
};

// ---------------------------------------------------------------------------
// allTools — structural assertions
// ---------------------------------------------------------------------------

describe("allTools — structure", () => {
  it("has exactly 42 tools", () => {
    expect(allTools).toHaveLength(42);
  });

  it("contains all 42 expected tool names", () => {
    const names = allTools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining([...EXPECTED_NAMES]));
  });

  it("every tool has name, description, inputSchema, and handler defined", () => {
    for (const tool of allTools) {
      expect(tool.name, `${tool.name}: name missing`).toBeTruthy();
      expect(typeof tool.name, `${tool.name}: name not string`).toBe("string");

      expect(tool.description, `${tool.name}: description missing`).toBeTruthy();
      expect(typeof tool.description, `${tool.name}: description not string`).toBe("string");

      expect(tool.inputSchema, `${tool.name}: inputSchema missing`).toBeDefined();

      expect(tool.handler, `${tool.name}: handler missing`).toBeDefined();
      expect(typeof tool.handler, `${tool.name}: handler not function`).toBe("function");
    }
  });

  it("tool names are unique", () => {
    const names = allTools.map((t) => t.name);
    const unique = new Set(names);
    expect(unique.size).toBe(names.length);
  });
});

// ---------------------------------------------------------------------------
// inputSchema — ZodObject regression guard
// ---------------------------------------------------------------------------

const AFFECTED_TOOL_NAMES = [
  "update_task",
  "update_project",
  "update_swimlane",
  "update_column",
  "update_subtask",
  "attach_file_to_task",
  "move_task_position",
  "get_project",
] as const;

describe("inputSchema — ZodObject regression guard", () => {
  it("every affected tool has inputSchema with _def.typeName === 'ZodObject'", () => {
    for (const toolName of AFFECTED_TOOL_NAMES) {
      const tool = allTools.find((t) => t.name === toolName);
      expect(tool, `tool '${toolName}' not found in allTools`).toBeDefined();
      if (!tool) continue;

      const typeName = (tool.inputSchema as { _def?: { typeName?: string } })._def?.typeName;
      expect(
        typeName,
        `tool '${toolName}': inputSchema._def.typeName is '${String(typeName)}' but expected 'ZodObject'. ` +
          `A top-level .refine() or other ZodEffects wrapper was reintroduced — remove it and move ` +
          `the predicate into the handler body instead.`,
      ).toBe("ZodObject");
    }
  });
});

// ---------------------------------------------------------------------------
// registerTools — mock server assertions
// ---------------------------------------------------------------------------

describe("registerTools — server registration", () => {
  it("calls server.registerTool exactly 42 times", () => {
    const server = buildMockServer();

    registerTools(server as never, mockDeps);

    expect(server.registerTool).toHaveBeenCalledTimes(42);
  });

  it("registers each tool by its correct name (first arg)", () => {
    const server = buildMockServer();

    registerTools(server as never, mockDeps);

    const registeredNames = server.registerTool.mock.calls.map(
      (call) => call[0] as string,
    );

    expect(registeredNames).toEqual(expect.arrayContaining([...EXPECTED_NAMES]));
    expect(registeredNames).toHaveLength(42);
  });

  it("passes description and inputSchema in the config object (second arg)", () => {
    const server = buildMockServer();

    registerTools(server as never, mockDeps);

    for (const call of server.registerTool.mock.calls) {
      const config = call[1] as { description?: string; inputSchema?: unknown };
      expect(config, "config object must be defined").toBeDefined();
      expect(config.description, "description must be in config").toBeTruthy();
      expect(config.inputSchema, "inputSchema must be in config").toBeDefined();
    }
  });

  it("registers a callable handler as the third arg (callback)", () => {
    const server = buildMockServer();

    registerTools(server as never, mockDeps);

    for (const call of server.registerTool.mock.calls) {
      const cb = call[2] as unknown;
      expect(typeof cb, "third arg must be a function").toBe("function");
    }
  });

  it("the registered callback delegates to tool.handler with (args, deps)", async () => {
    // Use a spy on one specific tool to verify the delegation path.
    const { listProjectsTool } = await import("../../../src/tools/list-projects.js");

    const handlerSpy = vi.spyOn(listProjectsTool, "handler").mockResolvedValue({
      content: [{ type: "text", text: "[]" }],
      structuredContent: { projects: [] },
    } as never);

    const server = buildMockServer();
    registerTools(server as never, mockDeps);

    // Find the registration call for list_projects.
    const listProjectsCall = server.registerTool.mock.calls.find(
      (call) => call[0] === "list_projects",
    );
    expect(listProjectsCall, "list_projects registration not found").toBeDefined();

    // Invoke the registered callback.
    if (!listProjectsCall) {
      throw new Error("list_projects registration call not found");
    }
    const cb = listProjectsCall[2] as (args: Record<string, unknown>) => Promise<unknown>;
    const fakeArgs = {};
    await cb(fakeArgs);

    expect(handlerSpy).toHaveBeenCalledOnce();
    expect(handlerSpy).toHaveBeenCalledWith(fakeArgs, mockDeps);

    handlerSpy.mockRestore();
  });

  it("the registered callback returns the tool handler's result unchanged on success", async () => {
    const okResult = {
      content: [{ type: "text", text: "[]" }],
      structuredContent: { projects: [] },
    };
    const handlerSpy = vi.spyOn(listProjectsTool, "handler").mockResolvedValue(okResult as never);

    const server = buildMockServer();
    registerTools(server as never, mockDeps);
    const cb = callbackFor(server, "list_projects");

    await expect(cb({})).resolves.toBe(okResult);

    handlerSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// Helpers shared by the option and error-result suites
// ---------------------------------------------------------------------------

function buildMockServer() {
  return { registerTool: vi.fn() };
}

function registeredNames(server: ReturnType<typeof buildMockServer>): string[] {
  return server.registerTool.mock.calls.map((call) => call[0] as string);
}

function callbackFor(
  server: ReturnType<typeof buildMockServer>,
  name: string,
): (args: Record<string, unknown>) => Promise<unknown> {
  const call = server.registerTool.mock.calls.find((c) => c[0] === name);
  if (call === undefined) throw new Error(`${name} was not registered`);
  return call[2] as (args: Record<string, unknown>) => Promise<unknown>;
}

const READ_ONLY_NAMES = [
  "get_project",
  "get_task",
  "list_categories",
  "list_columns",
  "list_comments",
  "list_my_tasks",
  "list_overdue_tasks",
  "list_project_users",
  "list_projects",
  "list_subtasks",
  "list_swimlanes",
  "list_tags",
  "list_tasks",
  "search_tasks",
];

// ---------------------------------------------------------------------------
// registerTools — options (S13, S14)
// ---------------------------------------------------------------------------

describe("registerTools — options", () => {
  it("without options registers all 42 tools, attach_file_to_task included", () => {
    const server = buildMockServer();

    registerTools(server as never, mockDeps);

    expect(registeredNames(server).sort()).toEqual([...EXPECTED_NAMES].sort());
    expect(registeredNames(server)).toContain("attach_file_to_task");
  });

  it("explicit defaults { localFiles: true, readOnly: false } register all 42 tools", () => {
    const server = buildMockServer();

    registerTools(server as never, mockDeps, { localFiles: true, readOnly: false });

    expect(registeredNames(server).sort()).toEqual([...EXPECTED_NAMES].sort());
  });

  it("localFiles: false skips every local-file tool (attach_file_to_task) and keeps the other 41", () => {
    const server = buildMockServer();

    registerTools(server as never, mockDeps, { localFiles: false });

    const expected = EXPECTED_NAMES.filter((n) => n !== "attach_file_to_task").sort();
    expect(registeredNames(server).sort()).toEqual(expected);
    expect(registeredNames(server)).toHaveLength(41);
  });

  it("readOnly: true registers exactly the tools whose readOnlyHint is true", () => {
    const server = buildMockServer();

    registerTools(server as never, mockDeps, { readOnly: true });

    expect(registeredNames(server).sort()).toEqual(READ_ONLY_NAMES);
  });

  it("readOnly: true with localFiles: false registers the same 14 read-only tools", () => {
    const server = buildMockServer();

    registerTools(server as never, mockDeps, { readOnly: true, localFiles: false });

    expect(registeredNames(server).sort()).toEqual(READ_ONLY_NAMES);
  });
});

// ---------------------------------------------------------------------------
// registerTools — error results with stable codes (S22)
// ---------------------------------------------------------------------------

const zodError = z.object({ project_id: z.number() }).safeParse({ project_id: "x" }).error;

const ERROR_CASES: [label: string, error: unknown, text: string][] = [
  [
    "AuthError (HTTP 401) → AUTH_FAILED",
    new AuthError("getMyProjects", "HTTP 401 Unauthorized/Forbidden"),
    "AUTH_FAILED [getMyProjects]: HTTP 401 Unauthorized/Forbidden",
  ],
  [
    "AuthError carrying code 403 → FORBIDDEN",
    new AuthError("getMyProjects", "HTTP 403 Unauthorized/Forbidden", { code: 403 }),
    "FORBIDDEN [getMyProjects]: HTTP 403 Unauthorized/Forbidden",
  ],
  [
    "AuthError wrapping a TimeoutError (getMe init) → TIMEOUT",
    new AuthError("getMe", "getMe() failed during initialization: Request timed out after 15000ms", {
      cause: new TimeoutError("getMe", "Request timed out after 15000ms"),
    }),
    "TIMEOUT [getMe]: Request timed out after 15000ms",
  ],
  [
    "NotFoundError → NOT_FOUND",
    new NotFoundError("getProjectById", "getProjectById: entity not found"),
    "NOT_FOUND [getProjectById]: getProjectById: entity not found",
  ],
  [
    "ValidationError → VALIDATION_ERROR",
    new ValidationError("delete_task", "delete_task: pass confirm: true to proceed."),
    "VALIDATION_ERROR [delete_task]: delete_task: pass confirm: true to proceed.",
  ],
  [
    "ZodError → VALIDATION_ERROR",
    zodError,
    "VALIDATION_ERROR: project_id: Expected number, received string",
  ],
  [
    "KanboardApiError from a JSON-RPC error → UPSTREAM_ERROR",
    new KanboardApiError("getAllProjects", "Internal error", { code: -32603 }),
    "UPSTREAM_ERROR [getAllProjects]: Internal error",
  ],
  [
    "KanboardApiError from HTTP 503 → UPSTREAM_ERROR",
    new KanboardApiError("getAllProjects", "HTTP 503 error", { code: 503 }),
    "UPSTREAM_ERROR [getAllProjects]: HTTP 503 error",
  ],
  [
    "TimeoutError → TIMEOUT",
    new TimeoutError("getAllProjects", "Request timed out after 15000ms"),
    "TIMEOUT [getAllProjects]: Request timed out after 15000ms",
  ],
  [
    "ConfigError (degraded mode) → CONFIG_ERROR",
    new ConfigError("KANBOARD_URL is required"),
    "CONFIG_ERROR: KANBOARD_URL is required",
  ],
  [
    "unknown Error → INTERNAL_ERROR with a generic message",
    new Error("boom: token=s3cr3t at /srv/app/handler.js:12"),
    "INTERNAL_ERROR: An unexpected error occurred.",
  ],
  [
    "thrown non-Error value → INTERNAL_ERROR with a generic message",
    "s3cr3t string",
    "INTERNAL_ERROR: An unexpected error occurred.",
  ],
];

describe("registerTools — tool errors become isError results with stable codes (S22)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(ERROR_CASES)("%s", async (_label, error, text) => {
    vi.spyOn(listProjectsTool, "handler").mockRejectedValue(error);
    const server = buildMockServer();
    registerTools(server as never, mockDeps);

    const result = await callbackFor(server, "list_projects")({});

    expect(result).toEqual({ isError: true, content: [{ type: "text", text }] });
  });

  it("a missing project with deps.localConfig === false → VALIDATION_ERROR naming project_id / project_identifier", async () => {
    const getProjectById = vi.fn();
    const getAllTasks = vi.fn();
    const deps: ToolDeps = {
      handler: { getProjectById, getAllTasks } as unknown as KanboardHandler,
      resolvers: {} as unknown as Resolvers,
      localConfig: false,
    };
    const server = buildMockServer();
    registerTools(server as never, deps);

    const result = await callbackFor(server, "list_tasks")({});

    expect(result).toEqual({
      isError: true,
      content: [
        {
          type: "text",
          text: "VALIDATION_ERROR: Cannot resolve project context: project_id or project_identifier is required.",
        },
      ],
    });
    expect(getProjectById).not.toHaveBeenCalled();
    expect(getAllTasks).not.toHaveBeenCalled();
  });

  it("an unknown project id with deps.localConfig === false → NOT_FOUND", async () => {
    const getProjectById = vi
      .fn()
      .mockRejectedValue(new NotFoundError("getProjectById", "getProjectById: entity not found"));
    const deps: ToolDeps = {
      handler: { getProjectById } as unknown as KanboardHandler,
      resolvers: {} as unknown as Resolvers,
      localConfig: false,
    };
    const server = buildMockServer();
    registerTools(server as never, deps);

    const result = await callbackFor(server, "list_tasks")({ project_id: 9999 });

    expect(result).toEqual({
      isError: true,
      content: [
        {
          type: "text",
          text:
            "NOT_FOUND: Project ID 9999 (passed as project_id argument) does not exist on the Kanboard server. " +
            "Check the project_id.",
        },
      ],
    });
  });

  it("logs an unknown error server-side with the tool name, and does not log known errors", async () => {
    const error = vi.fn();
    const logger = { error } as unknown as pino.Logger;
    const handlerSpy = vi.spyOn(listProjectsTool, "handler");
    const server = buildMockServer();
    registerTools(server as never, { ...mockDeps, logger });
    const cb = callbackFor(server, "list_projects");

    handlerSpy.mockRejectedValueOnce(new NotFoundError("getMyProjects", "gone"));
    await cb({});
    expect(error).not.toHaveBeenCalled();

    handlerSpy.mockRejectedValueOnce(new TypeError("x is not a function"));
    await cb({});
    expect(error).toHaveBeenCalledOnce();
    expect(error.mock.calls[0]?.[0]).toMatchObject({ tool: "list_projects", errName: "TypeError" });
  });

  it("a real McpServer returns the coded isError result to the client", async () => {
    vi.spyOn(listProjectsTool, "handler").mockRejectedValue(
      new AuthError("getMyProjects", "HTTP 401 Unauthorized/Forbidden"),
    );
    const server = new McpServer({ name: "kanboard-mcp-test", version: "0.0.0" });
    registerTools(server, mockDeps);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "errors-test", version: "0.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const result = await client.callTool({ name: "list_projects", arguments: {} });
      expect(result).toEqual({
        isError: true,
        content: [{ type: "text", text: "AUTH_FAILED [getMyProjects]: HTTP 401 Unauthorized/Forbidden" }],
      });
    } finally {
      await client.close();
      await server.close();
    }
  });
});
