/**
 * list_my_tasks — List open tasks assigned to the current user in a project.
 *
 * FR-12: Wraps handler.searchTasks(project_id, "assignee:me status:open").
 * Sorted by task id, paged with limit / offset (S19; without limit: 25 over
 * HTTP, every task over stdio); names, tags and an absolute url on every task
 * (S17, S20, S23). Kanboard calls: project check (stdio: once per process) +
 * searchTasks + the enrichment batch (one per 500 items, see task-enrichment.ts).
 * Project context is resolved via the standard precedence chain:
 *   explicit project_id > explicit project_identifier > .kanboard.yaml > ConfigError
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
import { KanboardApiError } from "../shared/errors.js";
import type { KanboardHandler } from "../handler/kanboard.js";
import type { Resolvers } from "../handler/resolvers.js";
import type { TaskView } from "../shared/types.js";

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
      .describe("Kanboard project id (overrides .kanboard.yaml)."),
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
  /** `false`: no .kanboard.yaml, no project cache; project_id / project_identifier required (HTTP). */
  localConfig?: boolean;
  /** `true` (HTTP): without `limit`, the first 25; unset (stdio): every task. */
  pageByDefault?: boolean;
  /** Delegated mode: the person "me" stands for. Unset: the caller, as Kanboard resolves `me`. */
  actingUserId?: number;
}

/** The query of 0.3.6: Kanboard resolves `me` to the API caller. */
const MY_OPEN_TASKS_QUERY = "assignee:me status:open";

// ---------------------------------------------------------------------------
// Result type
// ---------------------------------------------------------------------------

interface ListMyTasksResult {
  content: { type: "text"; text: string }[];
  structuredContent: { tasks: TaskView[]; total: number; limit: number | null; offset: number };
}

// ---------------------------------------------------------------------------
// Tool
// ---------------------------------------------------------------------------

export const listMyTasksTool = {
  name: "list_my_tasks",
  description:
    "List open tasks assigned to the currently authenticated user in the resolved project. " +
    "Requires a project_id (explicit or from .kanboard.yaml). " +
    "Uses Kanboard search query: assignee:me status:open. " +
    "In app mode (jsonrpc user) returns tasks assigned to the jsonrpc system user. " +
    "Returns { tasks, total, limit, offset }: tasks sorted by id, " +
    `limit 1-100 (default ${String(TASK_LIST_DEFAULT_LIMIT)} over HTTP, all tasks over stdio), ` +
    "each with names next to the ids, tags and an absolute url.",
  inputSchema: ListMyTasksInput,
  handler: async (raw: unknown, deps: ToolDeps): Promise<ListMyTasksResult> => {
    const input = ListMyTasksInput.parse(raw);

    // ── 1. Resolve project context ────────────────────────────────────────────
    const ctx = await resolveProjectContext(deps.handler, {
      ...(input.project_id !== undefined ? { explicitProjectId: input.project_id } : {}),
      ...(input.project_identifier !== undefined
        ? { explicitProjectIdentifier: input.project_identifier }
        : {}),
      ...(deps.localConfig === false ? { localConfig: false } : {}),
    });

    // ── 2. Search for tasks assigned to me, open ──────────────────────────────
    const actingUserId = deps.actingUserId;
    const rows = await deps.handler.searchTasks({
      project_id: ctx.projectId,
      query: actingUserId === undefined ? MY_OPEN_TASKS_QUERY : `status:open assignee:${String(actingUserId)}`,
    });
    // Delegated mode: a row of anyone else means Kanboard did not read the query as intended.
    if (actingUserId !== undefined && rows.some((row) => row.owner_id !== actingUserId)) {
      throw new KanboardApiError(
        "searchTasks",
        "searchTasks returned a task that is not assigned to the user the request is made for",
      );
    }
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
