/**
 * MCP tool registration barrel — `src/tools/index.ts`
 *
 * Imports all Kanboard tool objects, re-exports them individually,
 * and exposes:
 *   - `allTools`       — ordered, read-only array of every tool definition
 *   - `registerTools`  — mounts the tools on an `McpServer` instance, with their
 *                        `title` + `annotations` (src/tools/annotations.ts), and
 *                        turns every tool failure into an `isError` result with
 *                        a stable error code (`toToolErrorResult`)
 *
 * Call `registerTools` once during server bootstrap after constructing the
 * handler bundle via `createHandler(config)`.
 *
 * @example
 * ```ts
 * import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
 * import { createHandler } from "./handler/index.js";
 * import { registerTools } from "./tools/index.js";
 *
 * const { handler, resolvers } = createHandler(config);
 * const server = new McpServer({ name: "kanboard-mcp", version: "0.1.0" });
 * registerTools(server, { handler, resolvers });
 * await server.connect(transport);
 * ```
 */

import type { McpServer, ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ZodTypeAny } from "zod";
import type pino from "pino";

import type { KanboardHandler } from "../handler/kanboard.js";
import type { Resolvers } from "../handler/resolvers.js";
import { inToolCall } from "../handler/tool-call.js";
import { toToolErrorResult } from "../shared/errors.js";
import { LOCAL_FILE_TOOLS, TOOL_ANNOTATIONS } from "./annotations.js";
import type { KanboardToolAnnotations } from "./annotations.js";

// ---------------------------------------------------------------------------
// Tool imports (alphabetical by tool name for stability)
// ---------------------------------------------------------------------------

import { addProjectUserTool } from "./add-project-user.js";
import { attachFileToTaskTool } from "./attach-file-to-task.js";
import { closeTaskTool } from "./close-task.js";
import { createColumnTool } from "./create-column.js";
import { createCommentTool } from "./create-comment.js";
import { createProjectTool } from "./create-project.js";
import { createSubtaskTool } from "./create-subtask.js";
import { createSwimlaneTool } from "./create-swimlane.js";
import { createTaskTool } from "./create-task.js";
import { createTasksBatchTool } from "./create-tasks-batch.js";
import { deleteColumnTool } from "./delete-column.js";
import { deleteCommentTool } from "./delete-comment.js";
import { deleteProjectTool } from "./delete-project.js";
import { deleteSubtaskTool } from "./delete-subtask.js";
import { deleteSwimlaneTool } from "./delete-swimlane.js";
import { deleteTaskTool } from "./delete-task.js";
import { deleteTaskFileTool } from "./delete-task-file.js";
import { getProjectTool } from "./get-project.js";
import { getTaskTool } from "./get-task.js";
import { listCategoriesTool } from "./list-categories.js";
import { listColumnsTool } from "./list-columns.js";
import { listCommentsTool } from "./list-comments.js";
import { listMyTasksTool } from "./list-my-tasks.js";
import { listOverdueTasksTool } from "./list-overdue-tasks.js";
import { listProjectsTool } from "./list-projects.js";
import { listSubtasksTool } from "./list-subtasks.js";
import { listSwimlanesTool } from "./list-swimlanes.js";
import { listTagsTool } from "./list-tags.js";
import { listTasksTool } from "./list-tasks.js";
import { listProjectUsersTool } from "./list-project-users.js";
import { moveColumnTool } from "./move-column.js";
import { moveSwimlaneTool } from "./move-swimlane.js";
import { moveTaskPositionTool } from "./move-task-position.js";
import { removeProjectUserTool } from "./remove-project-user.js";
import { reopenTaskTool } from "./reopen-task.js";
import { searchTasksTool } from "./search-tasks.js";
import { updateColumnTool } from "./update-column.js";
import { updateCommentTool } from "./update-comment.js";
import { updateProjectTool } from "./update-project.js";
import { updateSubtaskTool } from "./update-subtask.js";
import { updateSwimlaneTool } from "./update-swimlane.js";
import { updateTaskTool } from "./update-task.js";

// ---------------------------------------------------------------------------
// Re-exports — individual tools (transports may pick them selectively)
// ---------------------------------------------------------------------------

export { addProjectUserTool } from "./add-project-user.js";
export { attachFileToTaskTool } from "./attach-file-to-task.js";
export { closeTaskTool } from "./close-task.js";
export { createColumnTool } from "./create-column.js";
export { createCommentTool } from "./create-comment.js";
export { createProjectTool } from "./create-project.js";
export { createSubtaskTool } from "./create-subtask.js";
export { createSwimlaneTool } from "./create-swimlane.js";
export { createTaskTool } from "./create-task.js";
export { createTasksBatchTool } from "./create-tasks-batch.js";
export { deleteColumnTool } from "./delete-column.js";
export { deleteCommentTool } from "./delete-comment.js";
export { deleteProjectTool } from "./delete-project.js";
export { deleteSubtaskTool } from "./delete-subtask.js";
export { deleteSwimlaneTool } from "./delete-swimlane.js";
export { deleteTaskTool } from "./delete-task.js";
export { deleteTaskFileTool } from "./delete-task-file.js";
export { getProjectTool } from "./get-project.js";
export { getTaskTool } from "./get-task.js";
export { listCategoriesTool } from "./list-categories.js";
export { listColumnsTool } from "./list-columns.js";
export { listCommentsTool } from "./list-comments.js";
export { listMyTasksTool } from "./list-my-tasks.js";
export { listOverdueTasksTool } from "./list-overdue-tasks.js";
export { listProjectsTool } from "./list-projects.js";
export { listSubtasksTool } from "./list-subtasks.js";
export { listSwimlanesTool } from "./list-swimlanes.js";
export { listTagsTool } from "./list-tags.js";
export { listTasksTool } from "./list-tasks.js";
export { listProjectUsersTool } from "./list-project-users.js";
export { moveColumnTool } from "./move-column.js";
export { moveSwimlaneTool } from "./move-swimlane.js";
export { moveTaskPositionTool } from "./move-task-position.js";
export { removeProjectUserTool } from "./remove-project-user.js";
export { reopenTaskTool } from "./reopen-task.js";
export { searchTasksTool } from "./search-tasks.js";
export { updateColumnTool } from "./update-column.js";
export { updateCommentTool } from "./update-comment.js";
export { updateProjectTool } from "./update-project.js";
export { updateSubtaskTool } from "./update-subtask.js";
export { updateSwimlaneTool } from "./update-swimlane.js";
export { updateTaskTool } from "./update-task.js";

// ---------------------------------------------------------------------------
// Shared deps interface — used by transports to wire everything together
// ---------------------------------------------------------------------------

/**
 * Runtime dependencies required by every tool handler.
 *
 * `logger` is optional; tools that need logging should accept it defensively.
 *
 * `localConfig` (default `true`): `false` makes every tool that resolves a
 * project skip the local `.kanboard.yaml` and the process-wide project cache and
 * require project_id or project_identifier (HTTP transport, spec S12).
 *
 * `pageByDefault` (default unset): `true` makes every list tool called without
 * `limit` return its default page (25 tasks / comments, 100 of anything else;
 * HTTP transport, spec S19). Unset, such a call returns the whole list from
 * `offset` with `limit: null`, as 0.3.6 did (stdio, spec S26, decision L11).
 *
 * `actingUserId` (default unset): the Kanboard user id of the person a
 * delegated request is made for (HTTP "on behalf of", spec S31 and S46). When
 * it is set, "me" is that person and never the account whose credentials reach
 * Kanboard: `list_my_tasks` searches by this id, and `search_tasks` refuses
 * `me` in a query and applies `assigned_to_me` by this id. The handler of such
 * a request is the delegated one (`src/delegation/`), which enforces what the
 * person may read; this field only tells the tools who "me" is.
 *
 * `allProjectsMax` (default unset): the most projects one search over all of
 * a caller's projects covers, `search_tasks` with `all_projects: true` and
 * `list_my_tasks` without a project (`./all-projects.ts`). The HTTP transport
 * sets it from `KANBOARD_MCP_ALL_PROJECTS_MAX` (default 50), and a caller
 * above it gets a `VALIDATION_ERROR` that names the variable. Unset (stdio,
 * which does not read the variable): 20, as in 0.4.0.
 */
export interface ToolDeps {
  handler: KanboardHandler;
  resolvers: Resolvers;
  logger?: pino.Logger;
  localConfig?: boolean;
  pageByDefault?: boolean;
  actingUserId?: number;
  allProjectsMax?: number;
}

/**
 * Which tools `registerTools` mounts.
 */
export interface RegisterToolsOptions {
  /**
   * Register the tools that read or write a path on the server's disk
   * (`LOCAL_FILE_TOOLS`). Default `true`; the HTTP transport passes `false` (S13).
   */
  localFiles?: boolean;
  /**
   * Register only the tools whose annotations declare `readOnlyHint: true`.
   * Default `false` (S14).
   */
  readOnly?: boolean;
}

// ---------------------------------------------------------------------------
// ToolDef — canonical shape of every tool object in this project
// ---------------------------------------------------------------------------

/**
 * Canonical shape every tool object exported from `src/tools/<name>.ts` must
 * conform to. The `handler` signature uses `unknown` for the result so that
 * the registration loop is agnostic to each tool's concrete return type — the
 * MCP SDK handles serialisation.
 */
export interface ToolDef {
  name: string;
  description: string;
  inputSchema: ZodTypeAny;
  handler: (raw: unknown, deps: ToolDeps) => Promise<unknown>;
}

// ---------------------------------------------------------------------------
// allTools — ordered registry
// ---------------------------------------------------------------------------

/**
 * All 42 Kanboard MCP tools in alphabetical order.
 *
 * Order is fixed so that any slice/comparison in tests and transports is
 * deterministic across environments.
 */
export const allTools: readonly ToolDef[] = [
  addProjectUserTool,
  attachFileToTaskTool,
  closeTaskTool,
  createColumnTool,
  createCommentTool,
  createProjectTool,
  createSubtaskTool,
  createSwimlaneTool,
  createTaskTool,
  createTasksBatchTool,
  deleteColumnTool,
  deleteCommentTool,
  deleteProjectTool,
  deleteSubtaskTool,
  deleteSwimlaneTool,
  deleteTaskTool,
  deleteTaskFileTool,
  getProjectTool,
  getTaskTool,
  listCategoriesTool,
  listColumnsTool,
  listCommentsTool,
  listMyTasksTool,
  listOverdueTasksTool,
  listProjectsTool,
  listSubtasksTool,
  listSwimlanesTool,
  listTagsTool,
  listTasksTool,
  listProjectUsersTool,
  moveColumnTool,
  moveSwimlaneTool,
  moveTaskPositionTool,
  removeProjectUserTool,
  reopenTaskTool,
  searchTasksTool,
  updateColumnTool,
  updateCommentTool,
  updateProjectTool,
  updateSubtaskTool,
  updateSwimlaneTool,
  updateTaskTool,
] as const;

// ---------------------------------------------------------------------------
// registerTools — mount all tools on the MCP server
// ---------------------------------------------------------------------------

/**
 * Register the Kanboard tools on a given `McpServer` instance.
 *
 * Each tool is attached via `server.registerTool(name, config, callback)` with
 * its `title` and `annotations` from `TOOL_ANNOTATIONS`. Every tool in
 * `allTools` must have an entry there: a missing one throws before any tool is
 * registered.
 *
 * The SDK validates incoming input against the tool's Zod `inputSchema`
 * before the callback is invoked, so the tool handler receives already-parsed
 * args — but we pass the raw record through `tool.handler(args, deps)` which
 * re-validates internally for belt-and-suspenders safety.
 *
 * A tool that throws does not reach the SDK's generic error text: the callback
 * returns `toToolErrorResult(err)` (`isError: true`, text `<CODE> [<method>]:
 * <message>`, codes in `docs/reference/errors.md`). Unexpected errors become a
 * generic `INTERNAL_ERROR` and are logged through `deps.logger`.
 *
 * Each tool runs in `inToolCall` with the signal of its call: over stdio a write
 * of a cancelled call that still waits for its turn is not sent any more.
 *
 * @param server - The `McpServer` instance to register tools on.
 * @param deps   - Shared tool dependencies (handler, resolvers, optional logger, localConfig, actingUserId).
 * @param opts   - Which tools to register (see {@link RegisterToolsOptions}).
 * @throws {Error} when a tool has no entry in `TOOL_ANNOTATIONS`.
 */
export function registerTools(
  server: McpServer,
  deps: ToolDeps,
  opts: RegisterToolsOptions = {},
): void {
  const localFiles = opts.localFiles ?? true;
  const readOnly = opts.readOnly ?? false;

  // Check every tool first so a missing annotation never leaves a half-registered server.
  const annotated = allTools.map((tool): { tool: ToolDef; annotations: KanboardToolAnnotations } => {
    const annotations = TOOL_ANNOTATIONS[tool.name];
    if (annotations === undefined) {
      throw new Error(
        `Tool "${tool.name}" has no entry in TOOL_ANNOTATIONS (src/tools/annotations.ts); ` +
          `every tool must declare its MCP annotations.`,
      );
    }
    return { tool, annotations };
  });

  for (const { tool, annotations } of annotated) {
    if (!localFiles && LOCAL_FILE_TOOLS.has(tool.name)) continue;
    if (readOnly && annotations.readOnlyHint !== true) continue;

    // Cast: each tool handler returns a `{ content, structuredContent }` object
    // that satisfies `CallToolResult`. We use `unknown` in `ToolDef.handler` to
    // keep the per-tool return types encapsulated, so we cast here at the
    // registration boundary where the MCP SDK takes ownership.
    const cb = (async (
      args: Record<string, unknown>,
      extra?: { signal?: AbortSignal },
    ): Promise<unknown> => {
      try {
        return await inToolCall(extra?.signal, async () => tool.handler(args, deps));
      } catch (err) {
        return toToolErrorResult(err, (unexpected) => {
          deps.logger?.error(
            {
              tool: tool.name,
              errName: unexpected instanceof Error ? unexpected.name : typeof unexpected,
              errMessage: unexpected instanceof Error ? unexpected.message : undefined,
            },
            "tool failed with an unexpected error",
          );
        });
      }
    }) as unknown as ToolCallback;

    server.registerTool(
      tool.name,
      {
        title: annotations.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations,
      },
      cb,
    );
  }
}

// ---------------------------------------------------------------------------
// Type utilities (re-exported for downstream use)
// ---------------------------------------------------------------------------

export type { CallToolResult };
