/**
 * list_subtasks — List all subtasks for a Kanboard task.
 *
 * FR-19: Wraps handler.getAllSubtasks(task_id).
 * Returns the array of subtasks directly.
 * list returning false → API_ERROR (propagated from handler).
 */

import { z } from "zod";
import { LIST_DEFAULT_LIMIT, pageSize, paginate, paginationShape } from "./pagination.js";
import type { KanboardHandler } from "../handler/kanboard.js";
import type { Resolvers } from "../handler/resolvers.js";
import type { Subtask } from "../shared/types.js";

// ---------------------------------------------------------------------------
// Input schema
// ---------------------------------------------------------------------------

export const ListSubtasksInput = z
  .object({
    task_id: z.number().int().positive().describe("ID of the task whose subtasks to list."),
    ...paginationShape(LIST_DEFAULT_LIMIT),
  })
  .strict();

export type ListSubtasksInput = z.infer<typeof ListSubtasksInput>;

// ---------------------------------------------------------------------------
// Deps
// ---------------------------------------------------------------------------

export interface ToolDeps {
  handler: KanboardHandler;
  resolvers: Resolvers;
  /** `true` (HTTP): without `limit`, the first 100; unset (stdio): every subtask. */
  pageByDefault?: boolean;
}

// ---------------------------------------------------------------------------
// Result type
// ---------------------------------------------------------------------------

interface ListSubtasksResult {
  content: { type: "text"; text: string }[];
  structuredContent: { subtasks: Subtask[]; task_id: number; total: number; limit: number | null; offset: number };
}

// ---------------------------------------------------------------------------
// Tool
// ---------------------------------------------------------------------------

export const listSubtasksTool = {
  name: "list_subtasks",
  description:
    "List all subtasks for a given Kanboard task. " +
    "Returns an array of subtask objects including id, title, status, user_id, " +
    "time_estimated, and time_spent fields, as { subtasks, task_id, total, limit, offset } " +
    "(limit 1-100; default 100 over HTTP, all over stdio).",
  inputSchema: ListSubtasksInput,
  handler: async (raw: unknown, deps: ToolDeps): Promise<ListSubtasksResult> => {
    const input = ListSubtasksInput.parse(raw);

    const page = paginate(
      await deps.handler.getAllSubtasks(input.task_id),
      pageSize(input.limit, LIST_DEFAULT_LIMIT, deps.pageByDefault),
      input.offset,
    );
    const structuredContent = {
      subtasks: page.items,
      task_id: input.task_id,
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
