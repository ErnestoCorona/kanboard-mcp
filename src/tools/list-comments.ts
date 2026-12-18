/**
 * list_comments — Read the comments of a task (spec S18, S19, S21).
 *
 * Wraps `handler.getAllComments(task_id)` (one Kanboard call), oldest first,
 * paged with limit / offset. Each comment: id, task_id, user_id, the author's
 * username and display name, dates (ISO 8601) and the text. Never the
 * author's e-mail or avatar path.
 *
 * Kanboard hides comments whose visibility is above the caller's application
 * role (an app-user sees only `app-user` comments); they are not counted in
 * `total`.
 */

import { z } from "zod";
import { pageSize, paginate, paginationShape, TASK_LIST_DEFAULT_LIMIT } from "./pagination.js";
import type { KanboardHandler } from "../handler/kanboard.js";
import type { Resolvers } from "../handler/resolvers.js";
import type { TaskComment } from "../shared/types.js";

// ---------------------------------------------------------------------------
// Input schema
// ---------------------------------------------------------------------------

export const ListCommentsInput = z
  .object({
    task_id: z.number().int().positive().describe("ID of the task whose comments to list."),
    ...paginationShape(TASK_LIST_DEFAULT_LIMIT),
  })
  .strict();

export type ListCommentsInput = z.infer<typeof ListCommentsInput>;

// ---------------------------------------------------------------------------
// Deps
// ---------------------------------------------------------------------------

export interface ToolDeps {
  handler: KanboardHandler;
  resolvers: Resolvers;
  /** `true` (HTTP): without `limit`, the first 25; unset (stdio): every comment. */
  pageByDefault?: boolean;
}

// ---------------------------------------------------------------------------
// Result type
// ---------------------------------------------------------------------------

export interface ListCommentsStructured {
  comments: TaskComment[];
  total: number;
  /** `null`: no limit (stdio without `limit`), every comment from `offset`. */
  limit: number | null;
  offset: number;
  task_id: number;
}

interface ListCommentsResult {
  content: { type: "text"; text: string }[];
  structuredContent: ListCommentsStructured;
}

// ---------------------------------------------------------------------------
// Tool
// ---------------------------------------------------------------------------

export const listCommentsTool = {
  name: "list_comments",
  description:
    "List the comments of a Kanboard task, oldest first. " +
    "Returns { comments, total, limit, offset, task_id }; each comment has id, task_id, user_id, " +
    "username, name (the author's display name), date_creation, date_modification and comment (Markdown text). " +
    `limit 1-100 (default ${String(TASK_LIST_DEFAULT_LIMIT)} over HTTP, all comments over stdio), offset default 0. ` +
    "Kanboard hides comments whose visibility is above your role (an app-user sees only comments " +
    "with visibility app-user; in delegated mode the role is the service account's, app-user); they are not counted.",
  inputSchema: ListCommentsInput,
  handler: async (raw: unknown, deps: ToolDeps): Promise<ListCommentsResult> => {
    const input = ListCommentsInput.parse(raw);

    const comments = await deps.handler.getAllComments(input.task_id);
    const page = paginate(comments, pageSize(input.limit, TASK_LIST_DEFAULT_LIMIT, deps.pageByDefault), input.offset);

    const structuredContent: ListCommentsStructured = {
      comments: page.items,
      total: page.total,
      limit: page.limit,
      offset: page.offset,
      task_id: input.task_id,
    };
    return {
      content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }],
      structuredContent,
    };
  },
};
