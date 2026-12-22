/**
 * list_tags — List all tags of a Kanboard project.
 *
 * Wraps handler.getTagsByProject(projectId).
 * Project resolved via resolveProjectContext (explicit > yaml > ConfigError).
 * List returning false → API_ERROR (thrown by handler).
 */

import { z } from "zod";
import { LIST_DEFAULT_LIMIT, pageSize, paginate, paginationShape } from "./pagination.js";
import { resolveProjectContext } from "./kanboard-context.js";
import type { KanboardHandler } from "../handler/kanboard.js";
import type { Resolvers } from "../handler/resolvers.js";
import type { Tag } from "../shared/types.js";

// ---------------------------------------------------------------------------
// Input schema
// ---------------------------------------------------------------------------

export const ListTagsInput = z
  .object({
    project_id: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Numeric project id (stdio: falls back to .kanboard.yaml when omitted)."),
    project_identifier: z
      .string()
      .min(1)
      .optional()
      .describe("Short project identifier (stdio: falls back to .kanboard.yaml when omitted)."),
    ...paginationShape(LIST_DEFAULT_LIMIT),
  })
  .strict();

export type ListTagsInput = z.infer<typeof ListTagsInput>;

// ---------------------------------------------------------------------------
// Tool deps
// ---------------------------------------------------------------------------

export interface ToolDeps {
  handler: KanboardHandler;
  resolvers: Resolvers;
  /** `false`: no .kanboard.yaml, no project cache; project_id / project_identifier required (HTTP). */
  localConfig?: boolean;
  /** `true` (HTTP): without `limit`, the first 100; unset (stdio): every tag. */
  pageByDefault?: boolean;
}

// ---------------------------------------------------------------------------
// Result type
// ---------------------------------------------------------------------------

interface ListTagsResult {
  content: { type: "text"; text: string }[];
  structuredContent: { tags: Tag[]; total: number; limit: number | null; offset: number };
}

// ---------------------------------------------------------------------------
// Tool definition
// ---------------------------------------------------------------------------

export const listTagsTool = {
  name: "list_tags",
  description:
    "List all tags of a Kanboard project. " +
    "Requires project_id or project_identifier (stdio: or a .kanboard.yaml in your project root). " +
    "Returns { tags, total, limit, offset } (limit 1-100; default 100 over HTTP, all over stdio) " +
    "of tag objects with id, name, project_id, and color_id (null without a color). " +
    "Filter tasks by a tag with the search_tasks query tag:<name>, in quotes when the name has spaces (tag:\"in progress\"); " +
    "set the tags of a task with tags in update_task " +
    "(replaces the existing ones). Kanboard's global tags are not listed.",
  inputSchema: ListTagsInput,
  handler: async (raw: unknown, deps: ToolDeps): Promise<ListTagsResult> => {
    const input = ListTagsInput.parse(raw);

    const ctx = await resolveProjectContext(deps.handler, {
      ...(input.project_id !== undefined ? { explicitProjectId: input.project_id } : {}),
      ...(input.project_identifier !== undefined ? { explicitProjectIdentifier: input.project_identifier } : {}),
      ...(deps.localConfig === false ? { localConfig: false } : {}),
    });

    const page = paginate(
      await deps.handler.getTagsByProject(ctx.projectId),
      pageSize(input.limit, LIST_DEFAULT_LIMIT, deps.pageByDefault),
      input.offset,
    );
    const structuredContent = { tags: page.items, total: page.total, limit: page.limit, offset: page.offset };
    return {
      content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }],
      structuredContent,
    };
  },
};
