/**
 * list_my_tasks — List the open tasks assigned to the current user.
 *
 * In one project (FR-12): wraps handler.searchTasks(project_id, "assignee:me
 * status:open"). Project context is resolved via the standard precedence chain:
 *   explicit project_id > explicit project_identifier > .kanboard.yaml > ConfigError
 * Kanboard calls: project check (stdio: once per process) + searchTasks + the
 * enrichment batch (one per 500 items, see task-enrichment.ts).
 *
 * In every project of the caller (0.4.1, specs S48 and S49): over HTTP
 * (`deps.localConfig === false`, where no `.kanboard.yaml` is read) a call
 * without project_id and project_identifier searches every project the caller
 * may see (`./all-projects.ts`): at most `deps.allProjectsMax` of them
 * (`KANBOARD_MCP_ALL_PROJECTS_MAX`, default 50), one `searchTasks(project,
 * "status:open assignee:<user id>")` per project, all in one JSON-RPC batch.
 * The user id is the caller's own (`getMe`, asked once per request, at the
 * same time as the projects), or in delegated mode the person's; Kanboard's
 * `me` is never sent. Every returned row must be assigned to that id and carry
 * the project of its search, or the call fails without any task. Kanboard
 * calls: getMyProjects and getMe (in parallel; delegated mode: getMyProjects
 * only) + one batch of searches + the enrichment batch. Over stdio a call
 * without a project still resolves it from `.kanboard.yaml`, as before.
 *
 * Sorted by task id (across projects), paged with limit / offset (S19;
 * without limit: 25 over HTTP, every task over stdio), `total` over every
 * project searched; names, tags and an absolute url on every task (S17, S20,
 * S23).
 *
 * Delegated mode (`deps.actingUserId`, spec S31 and S46): "me" is the person
 * the request is made for. Kanboard would resolve `assignee:me` to the service
 * account, so the query is `status:open assignee:<person id>` instead, and
 * every returned row must be assigned to that id, or the call fails.
 */

import { z } from "zod";
import { resolveProjectContext } from "./kanboard-context.js";
import { pageSize, paginate, paginationShape, TASK_LIST_DEFAULT_LIMIT } from "./pagination.js";
import { byTaskId, enrichTaskRows } from "./task-enrichment.js";
import { callerProjectIds, searchProjects } from "./all-projects.js";
import { KanboardApiError } from "../shared/errors.js";
import type { KanboardHandler } from "../handler/kanboard.js";
import type { Resolvers } from "../handler/resolvers.js";
import type { TaskRow, TaskView } from "../shared/types.js";

// ---------------------------------------------------------------------------
// Input schema
// ---------------------------------------------------------------------------

export const ListMyTasksInput = z
  .object({
    project_id: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Kanboard project id (overrides .kanboard.yaml). Over HTTP, omit both to search all your projects."),
    project_identifier: z
      .string()
      .optional()
      .describe("Kanboard project identifier string (overrides .kanboard.yaml)."),
    ...paginationShape(TASK_LIST_DEFAULT_LIMIT),
  })
  .strict();

export type ListMyTasksInput = z.infer<typeof ListMyTasksInput>;

// ---------------------------------------------------------------------------
// Deps
// ---------------------------------------------------------------------------

export interface ToolDeps {
  handler: KanboardHandler;
  resolvers: Resolvers;
  /**
   * `false` (HTTP): no .kanboard.yaml, no project cache; without project_id /
   * project_identifier every project of the caller is searched.
   */
  localConfig?: boolean;
  /** `true` (HTTP): without `limit`, the first 25; unset (stdio): every task. */
  pageByDefault?: boolean;
  /** Delegated mode: the person "me" stands for. Unset: the caller, as Kanboard resolves `me`. */
  actingUserId?: number;
  /** Most projects searched without a project (HTTP: `KANBOARD_MCP_ALL_PROJECTS_MAX`). Unset: 20. */
  allProjectsMax?: number;
}

/** The query of 0.3.6: Kanboard resolves `me` to the API caller. */
const MY_OPEN_TASKS_QUERY = "assignee:me status:open";

/** The query by user id: delegated mode, and every project of the caller. */
const openTasksOf = (userId: number): string => `status:open assignee:${String(userId)}`;

// ---------------------------------------------------------------------------
// Result type
// ---------------------------------------------------------------------------

interface ListMyTasksResult {
  content: { type: "text"; text: string }[];
  structuredContent: { tasks: TaskView[]; total: number; limit: number | null; offset: number };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** A row of anyone else means Kanboard did not read the query as intended: nothing is returned. */
function assertAssignedTo(rows: readonly TaskRow[], userId: number): void {
  if (rows.some((row) => row.owner_id !== userId)) {
    throw new KanboardApiError(
      "searchTasks",
      "searchTasks returned a task that is not assigned to the user the request is made for",
    );
  }
}

/** The open tasks of the caller (or the person) in one project: the behaviour of 0.4.0. */
async function inOneProject(input: ListMyTasksInput, deps: ToolDeps): Promise<TaskRow[]> {
  const ctx = await resolveProjectContext(deps.handler, {
    ...(input.project_id !== undefined ? { explicitProjectId: input.project_id } : {}),
    ...(input.project_identifier !== undefined ? { explicitProjectIdentifier: input.project_identifier } : {}),
    ...(deps.localConfig === false ? { localConfig: false } : {}),
  });

  const actingUserId = deps.actingUserId;
  const rows = await deps.handler.searchTasks({
    project_id: ctx.projectId,
    query: actingUserId === undefined ? MY_OPEN_TASKS_QUERY : openTasksOf(actingUserId),
  });
  if (actingUserId !== undefined) assertAssignedTo(rows, actingUserId);
  return rows;
}

/** The open tasks of the caller (or the person) in every project of the caller: one batch of searches. */
async function inEveryProject(deps: ToolDeps): Promise<TaskRow[]> {
  const actingUserId = deps.actingUserId;
  const [projectIds, userId] = await Promise.all([
    callerProjectIds(deps.handler, {
      tool: "list_my_tasks",
      what: "without project_id or project_identifier, list_my_tasks",
      max: deps.allProjectsMax,
    }),
    actingUserId === undefined ? deps.handler.getMeId() : Promise.resolve(actingUserId),
  ]);
  const rows = await searchProjects(deps.handler, projectIds, openTasksOf(userId));
  assertAssignedTo(rows, userId);
  return rows;
}

// ---------------------------------------------------------------------------
// Tool
// ---------------------------------------------------------------------------

export const listMyTasksTool = {
  name: "list_my_tasks",
  description:
    "List the open tasks assigned to you: in one project (project_id or project_identifier; stdio: or " +
    ".kanboard.yaml), or over HTTP without a project in every project you can see " +
    "(at most KANBOARD_MCP_ALL_PROJECTS_MAX, default 50; one batch of searches). " +
    "You are the authenticated user (in app mode there is none), " +
    "or in delegated mode the person the request is made for. " +
    "Returns { tasks, total, limit, offset }: tasks sorted by id, " +
    `limit 1-100 (default ${String(TASK_LIST_DEFAULT_LIMIT)} over HTTP, all tasks over stdio), ` +
    "each with names next to the ids, tags and an absolute url.",
  inputSchema: ListMyTasksInput,
  handler: async (raw: unknown, deps: ToolDeps): Promise<ListMyTasksResult> => {
    const input = ListMyTasksInput.parse(raw);

    const everyProject =
      deps.localConfig === false && input.project_id === undefined && input.project_identifier === undefined;
    const rows = everyProject ? await inEveryProject(deps) : await inOneProject(input, deps);

    const sorted = [...rows].sort(byTaskId);
    const page = paginate(sorted, pageSize(input.limit, TASK_LIST_DEFAULT_LIMIT, deps.pageByDefault), input.offset);
    const tasks = await enrichTaskRows(deps.handler, page.items, sorted);

    const structuredContent = { tasks, total: page.total, limit: page.limit, offset: page.offset };

    return {
      content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }],
      structuredContent,
    };
  },
};
