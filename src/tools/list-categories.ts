/**
 * list_categories — List all categories for a Kanboard project.
 *
 * FR-21: wraps handler.getAllCategories(projectId).
 * Project resolved via resolveProjectContext (explicit > yaml > ConfigError).
 * List returning false → API_ERROR (thrown by handler).
 */

import { z } from "zod";
import { LIST_DEFAULT_LIMIT, pageSize, paginate, paginationShape } from "./pagination.js";
import { resolveProjectContext } from "./kanboard-context.js";
import type { KanboardHandler } from "../handler/kanboard.js";
import type { Resolvers } from "../handler/resolvers.js";
import type { Category } from "../shared/types.js";

// ---------------------------------------------------------------------------
// Input schema
// ---------------------------------------------------------------------------

export const ListCategoriesInput = z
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

export type ListCategoriesInput = z.infer<typeof ListCategoriesInput>;

// ---------------------------------------------------------------------------
// Tool deps
// ---------------------------------------------------------------------------

export interface ToolDeps {
  handler: KanboardHandler;
  resolvers: Resolvers;
  /** `false`: no .kanboard.yaml, no project cache; project_id / project_identifier required (HTTP). */
  localConfig?: boolean;
  /** `true` (HTTP): without `limit`, the first 100; unset (stdio): every category. */
  pageByDefault?: boolean;
}

// ---------------------------------------------------------------------------
// Result type
// ---------------------------------------------------------------------------

interface ListCategoriesResult {
  content: { type: "text"; text: string }[];
  structuredContent: { categories: Category[]; total: number; limit: number | null; offset: number };
}

// ---------------------------------------------------------------------------
// Tool definition
// ---------------------------------------------------------------------------

export const listCategoriesTool = {
  name: "list_categories",
  description:
    "List all categories for a Kanboard project. " +
    "Requires project_id or project_identifier (stdio: or a .kanboard.yaml in your project root). " +
    "Returns { categories, total, limit, offset } (limit 1-100; default 100 over HTTP, all over stdio) " +
    "of category objects with id, name, and color_id.",
  inputSchema: ListCategoriesInput,
  handler: async (raw: unknown, deps: ToolDeps): Promise<ListCategoriesResult> => {
    const input = ListCategoriesInput.parse(raw);

    const ctx = await resolveProjectContext(deps.handler, {
      ...(input.project_id !== undefined ? { explicitProjectId: input.project_id } : {}),
      ...(input.project_identifier !== undefined ? { explicitProjectIdentifier: input.project_identifier } : {}),
      ...(deps.localConfig === false ? { localConfig: false } : {}),
    });

    const page = paginate(
      await deps.handler.getAllCategories(ctx.projectId),
      pageSize(input.limit, LIST_DEFAULT_LIMIT, deps.pageByDefault),
      input.offset,
    );
    const structuredContent = { categories: page.items, total: page.total, limit: page.limit, offset: page.offset };
    return {
      content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }],
      structuredContent,
    };
  },
};
