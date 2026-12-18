/**
 * list_overdue_tasks — List overdue tasks with 3-way scope dispatch.
 *
 * FR-13: Dispatch by `scope` field:
 *   - "mine"    (default) → getMyOverdueTasks()
 *   - "all"               → getOverdueTasks() (global; may require admin token)
 *   - "project"           → getOverdueTasksByProject(project_id)
 *                           Project context resolved via standard precedence chain.
 *
 * Note: getOverdueTasksByUser is NOT exposed by Kanboard JSON-RPC API v1 — that
 * branch is unsupported. Use scope="mine" for current-user overdue tasks.
 *
 * Kanboard's overdue rows carry only id, title, date_due, project and people
 * ids, so the full rows are read by id in one enrichment batch (searchTasks per
 * project, getTaskTags, getProjectUsers): every task has the full fields, names,
 * tags and an absolute url (S17, S20, S23). Sorted by task id, paged (S19;
 * without limit: 25 over HTTP, every task over stdio).
 * Kanboard calls: the overdue call (+ project check for scope="project") + the
 * enrichment batch (one per 500 items, see task-enrichment.ts).
 */

import { z } from "zod";
import { resolveProjectContext } from "./kanboard-context.js";
import { pageSize, paginate, paginationShape, TASK_LIST_DEFAULT_LIMIT } from "./pagination.js";
import { byTaskId, enrichTaskRefs } from "./task-enrichment.js";
import type { KanboardHandler } from "../handler/kanboard.js";
import type { Resolvers } from "../handler/resolvers.js";
import type { OverdueTaskRow, TaskView } from "../shared/types.js";

// ---------------------------------------------------------------------------
// Input schema
// ---------------------------------------------------------------------------

export const ListOverdueTasksInput = z
  .object({
    scope: z
      .enum(["mine", "all", "project"])
      .default("mine")
      .describe(
        'Scope of overdue tasks to return: ' +
          '"mine" (default) = tasks overdue for the current user via getMyOverdueTasks; ' +
          '"all" = all overdue tasks across all projects (admin-level) via getOverdueTasks; ' +
          '"project" = overdue tasks for a specific project (requires project_id or .kanboard.yaml) ' +
          'via getOverdueTasksByProject.',
      ),
    project_id: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Required when scope="project": Kanboard project id (overrides .kanboard.yaml).'),
    project_identifier: z
      .string()
      .optional()
      .describe(
        'Required when scope="project": Kanboard project identifier string (overrides .kanboard.yaml).',
      ),
    ...paginationShape(TASK_LIST_DEFAULT_LIMIT),
  })
  .strict();

export type ListOverdueTasksInput = z.infer<typeof ListOverdueTasksInput>;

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
}

// ---------------------------------------------------------------------------
// Result type
// ---------------------------------------------------------------------------

interface ListOverdueTasksResult {
  content: { type: "text"; text: string }[];
  structuredContent: { tasks: TaskView[]; total: number; limit: number | null; offset: number };
}

// ---------------------------------------------------------------------------
// Tool
// ---------------------------------------------------------------------------

export const listOverdueTasksTool = {
  name: "list_overdue_tasks",
  description:
    'List overdue tasks with configurable scope. ' +
    'scope="mine" (default): overdue tasks for the authenticated user. ' +
    'scope="all": all overdue tasks across all projects (admin token required). ' +
    'scope="project": overdue tasks for a specific project (pass project_id or use .kanboard.yaml). ' +
    'Note: getOverdueTasksByUser is not supported by the Kanboard JSON-RPC API. ' +
    'Returns { tasks, total, limit, offset }: tasks sorted by id, ' +
    `limit 1-100 (default ${String(TASK_LIST_DEFAULT_LIMIT)} over HTTP, all tasks over stdio), ` +
    "each with names next to the ids, tags and an absolute url; " +
    'tasks is empty when nothing is overdue.',
  inputSchema: ListOverdueTasksInput,
  handler: async (raw: unknown, deps: ToolDeps): Promise<ListOverdueTasksResult> => {
    const input = ListOverdueTasksInput.parse(raw);

    let rows: OverdueTaskRow[];

    switch (input.scope) {
      case "mine": {
        rows = await deps.handler.getMyOverdueTasks();
        break;
      }

      case "all": {
        rows = await deps.handler.getOverdueTasks();
        break;
      }

      case "project": {
        // Resolve project context — uses explicit args first, then yaml.
        const ctx = await resolveProjectContext(deps.handler, {
          ...(input.project_id !== undefined ? { explicitProjectId: input.project_id } : {}),
          ...(input.project_identifier !== undefined
            ? { explicitProjectIdentifier: input.project_identifier }
            : {}),
          ...(deps.localConfig === false ? { localConfig: false } : {}),
        });
        rows = await deps.handler.getOverdueTasksByProject(ctx.projectId);
        break;
      }

      default: {
        // TypeScript exhaustiveness — should never reach here.
        const _exhaustive: never = input.scope;
        throw new Error(`Unknown scope: ${String(_exhaustive)}`);
      }
    }

    const page = paginate(
      [...rows].sort(byTaskId),
      pageSize(input.limit, TASK_LIST_DEFAULT_LIMIT, deps.pageByDefault),
      input.offset,
    );
    const { tasks } = await enrichTaskRefs(
      deps.handler,
      page.items.map((r) => ({ id: r.id, project_id: r.project_id, owner_id: r.owner_id, creator_id: r.creator_id })),
    );

    const structuredContent = { tasks, total: page.total, limit: page.limit, offset: page.offset };

    return {
      content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }],
      structuredContent,
    };
  },
};
