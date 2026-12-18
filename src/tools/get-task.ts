/**
 * get_task — Retrieve a single Kanboard task by id.
 *
 * Returns the task with every field of the previous contract, plus the names
 * next to the ids, the counters (nb_comments, nb_subtasks,
 * nb_completed_subtasks, time_estimated, time_spent), the tags and an absolute
 * url (spec S17, S18, S20, S23). `include: ["comments", "subtasks"]` adds the
 * first comments (same shape as list_comments) and the subtasks.
 *
 * Kanboard calls: getTask, then ONE batch (searchTasks "id:<task_id>",
 * getTaskTags, getProjectUsers when the creator is not the assignee, and the
 * included comments / subtasks). Throws NOT_FOUND when the task does not exist.
 */

import { z } from "zod";
import { LIST_DEFAULT_LIMIT, TASK_LIST_DEFAULT_LIMIT } from "./pagination.js";
import { enrichTaskRefs } from "./task-enrichment.js";
import type { KanboardHandler } from "../handler/kanboard.js";
import type { Resolvers } from "../handler/resolvers.js";
import type { Subtask, TaskComment, TaskView } from "../shared/types.js";

// ---------------------------------------------------------------------------
// Input schema
// ---------------------------------------------------------------------------

export const GetTaskInput = z
  .object({
    task_id: z.number().int().positive().describe("The task id to retrieve (must be a positive integer)."),
    include: z
      .array(z.enum(["comments", "subtasks"]))
      .max(2)
      .optional()
      .describe(
        `Also return, in the same call: "comments" (the first ${String(TASK_LIST_DEFAULT_LIMIT)}, oldest first, ` +
          `as list_comments returns them) and/or "subtasks" (the first ${String(LIST_DEFAULT_LIMIT)}).`,
      ),
  })
  .strict();

export type GetTaskInput = z.infer<typeof GetTaskInput>;

// ---------------------------------------------------------------------------
// Deps
// ---------------------------------------------------------------------------

export interface ToolDeps {
  handler: KanboardHandler;
  resolvers: Resolvers;
}

// ---------------------------------------------------------------------------
// Result type
// ---------------------------------------------------------------------------

export type GetTaskStructured = TaskView & {
  comments?: TaskComment[];
  subtasks?: Subtask[];
};

interface GetTaskResult {
  content: { type: "text"; text: string }[];
  structuredContent: GetTaskStructured;
}

// ---------------------------------------------------------------------------
// Tool
// ---------------------------------------------------------------------------

export const getTaskTool = {
  name: "get_task",
  description:
    "Retrieve a single Kanboard task by its numeric id. " +
    "Returns the full task: status, dates, ids with their names (project_name, column_name, swimlane_name, " +
    "category_name, owner_username, owner_name, creator_username, creator_name), tags, nb_comments, " +
    "nb_subtasks, nb_completed_subtasks, time_estimated, time_spent and an absolute url. " +
    'include: ["comments", "subtasks"] adds the comments (first 25, use list_comments for more) and subtasks ' +
    "in the same call. A task that does not exist is NOT_FOUND with the application token and in delegated mode, " +
    "FORBIDDEN with a personal token (Kanboard answers 403 for it).",
  inputSchema: GetTaskInput,
  handler: async (raw: unknown, deps: ToolDeps): Promise<GetTaskResult> => {
    const input = GetTaskInput.parse(raw);
    const include = new Set(input.include ?? []);

    const task = await deps.handler.getTask(input.task_id);
    const enriched = await enrichTaskRefs(
      deps.handler,
      [{ id: task.id, project_id: task.project_id, owner_id: task.owner_id, creator_id: task.creator_id, url: task.url }],
      { comments: include.has("comments"), subtasks: include.has("subtasks") },
    );
    const [view] = enriched.tasks;
    if (view === undefined) throw new Error("get_task: enrichment returned no task");

    const structuredContent: GetTaskStructured = {
      ...view,
      ...(include.has("comments")
        ? { comments: (enriched.comments.get(task.id) ?? []).slice(0, TASK_LIST_DEFAULT_LIMIT) }
        : {}),
      ...(include.has("subtasks")
        ? { subtasks: (enriched.subtasks.get(task.id) ?? []).slice(0, LIST_DEFAULT_LIMIT) }
        : {}),
    };

    return {
      content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }],
      structuredContent,
    };
  },
};
