/**
 * list_tasks — List tasks in a Kanboard project.
 *
 * Resolves project context from .kanboard.yaml or explicit args.
 * Returns active tasks by default (status_id=1). Pass status_id=0 for closed/inactive.
 *
 * Sorted by task id, paged with limit / offset (S19; without limit: 25 over
 * HTTP, the whole project over stdio as in 0.3.6); each task carries names,
 * tags and an absolute url (S17, S20, S23). Kanboard calls: project check
 * (stdio: once per process) + getAllTasks + the enrichment batch (searchTasks
 * by ids, getTaskTags, getProjectUsers; none for an empty page; one batch per
 * 500 items, see task-enrichment.ts).
 */

import { z } from "zod";
import { resolveProjectContext } from "./kanboard-context.js";
import { pageSize, paginate, paginationShape, TASK_LIST_DEFAULT_LIMIT } from "./pagination.js";
import { byTaskId, enrichTaskRefs } from "./task-enrichment.js";
import type { KanboardHandler } from "../handler/kanboard.js";
import type { Resolvers } from "../handler/resolvers.js";
import type { TaskView } from "../shared/types.js";

// ---------------------------------------------------------------------------
// Input schema
// ---------------------------------------------------------------------------

export const ListTasksInput = z
  .object({
    project_id: z.number().int().positive().optional().describe("Kanboard project id (overrides .kanboard.yaml)."),
    project_identifier: z.string().optional().describe("Kanboard project identifier string (overrides .kanboard.yaml)."),
    status_id: z.union([z.literal(0), z.literal(1)]).default(1).describe("Task status: 1 = active (default), 0 = closed/inactive."),
    ...paginationShape(TASK_LIST_DEFAULT_LIMIT),
  })
  .strict();

export type ListTasksInput = z.infer<typeof ListTasksInput>;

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

interface ListTasksResult {
  content: { type: "text"; text: string }[];
  structuredContent: {
    tasks: TaskView[];
    project_id: number;
    status_id: 0 | 1;
    total: number;
    limit: number | null;
    offset: number;
  };
}

// ---------------------------------------------------------------------------
// Tool
// ---------------------------------------------------------------------------

export const listTasksTool = {
  name: "list_tasks",
  description:
    "List tasks in a Kanboard project. Returns active tasks by default (status_id=1). " +
    "Pass status_id=0 to list closed/inactive tasks. " +
    "Project is resolved from explicit project_id or project_identifier, or from .kanboard.yaml. " +
    "Returns { tasks, project_id, status_id, total, limit, offset }: tasks sorted by id, " +
    `limit 1-100 (default ${String(TASK_LIST_DEFAULT_LIMIT)} over HTTP, all tasks over stdio), ` +
    "each with names next to the ids, tags and an absolute url.",
  inputSchema: ListTasksInput,
  handler: async (raw: unknown, deps: ToolDeps): Promise<ListTasksResult> => {
    const input = ListTasksInput.parse(raw);

    const ctx = await resolveProjectContext(deps.handler, {
      ...(input.project_id !== undefined ? { explicitProjectId: input.project_id } : {}),
      ...(input.project_identifier !== undefined ? { explicitProjectIdentifier: input.project_identifier } : {}),
      ...(deps.localConfig === false ? { localConfig: false } : {}),
    });

    const all = await deps.handler.getAllTasks({
      project_id: ctx.projectId,
      status_id: input.status_id,
    });
    const page = paginate(
      [...all].sort(byTaskId),
      pageSize(input.limit, TASK_LIST_DEFAULT_LIMIT, deps.pageByDefault),
      input.offset,
    );
    const { tasks } = await enrichTaskRefs(
      deps.handler,
      page.items.map((t) => ({ id: t.id, project_id: t.project_id, owner_id: t.owner_id, creator_id: t.creator_id, url: t.url })),
    );

    const structuredContent = {
      tasks,
      project_id: ctx.projectId,
      status_id: input.status_id,
      total: page.total,
      limit: page.limit,
      offset: page.offset,
    };
    return {
      content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }],
      structuredContent,
    };
  },
};
