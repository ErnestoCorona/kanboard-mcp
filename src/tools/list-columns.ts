/**
 * list_columns — List all columns for a Kanboard project.
 *
 * FR-20: wraps handler.getColumns(projectId).
 * Project resolved via resolveProjectContext (explicit > yaml > ConfigError).
 * List returning false → API_ERROR (thrown by handler).
 */

import { z } from "zod";
import { LIST_DEFAULT_LIMIT, pageSize, paginate, paginationShape } from "./pagination.js";
import { resolveProjectContext } from "./kanboard-context.js";
import type { KanboardHandler } from "../handler/kanboard.js";
import type { Resolvers } from "../handler/resolvers.js";
import type { Column } from "../shared/types.js";

// ---------------------------------------------------------------------------
// Input schema
// ---------------------------------------------------------------------------

export const ListColumnsInput = z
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

export type ListColumnsInput = z.infer<typeof ListColumnsInput>;

// ---------------------------------------------------------------------------
// Tool deps
// ---------------------------------------------------------------------------

export interface ToolDeps {
  handler: KanboardHandler;
  resolvers: Resolvers;
  /** `false`: no .kanboard.yaml, no project cache; project_id / project_identifier required (HTTP). */
  localConfig?: boolean;
  /** `true` (HTTP): without `limit`, the first 100; unset (stdio): every column. */
  pageByDefault?: boolean;
}

// ---------------------------------------------------------------------------
// Result type
// ---------------------------------------------------------------------------

interface ListColumnsResult {
  content: { type: "text"; text: string }[];
  structuredContent: { columns: Column[]; total: number; limit: number | null; offset: number };
}

// ---------------------------------------------------------------------------
// Tool definition
// ---------------------------------------------------------------------------

export const listColumnsTool = {
  name: "list_columns",
  description:
    "List all columns (board stages) for a Kanboard project. " +
    "Requires project_id or project_identifier (stdio: or a .kanboard.yaml in your project root). " +
    "Returns { columns, total, limit, offset } (limit 1-100; default 100 over HTTP, all over stdio) " +
    "of column objects with id, title, position, and task_limit.",
  inputSchema: ListColumnsInput,
  handler: async (raw: unknown, deps: ToolDeps): Promise<ListColumnsResult> => {
    const input = ListColumnsInput.parse(raw);

    const ctx = await resolveProjectContext(deps.handler, {
      ...(input.project_id !== undefined ? { explicitProjectId: input.project_id } : {}),
      ...(input.project_identifier !== undefined ? { explicitProjectIdentifier: input.project_identifier } : {}),
      ...(deps.localConfig === false ? { localConfig: false } : {}),
    });

    const page = paginate(
      await deps.handler.getColumns(ctx.projectId),
      pageSize(input.limit, LIST_DEFAULT_LIMIT, deps.pageByDefault),
      input.offset,
    );
    const structuredContent = { columns: page.items, total: page.total, limit: page.limit, offset: page.offset };
    return {
      content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }],
      structuredContent,
    };
  },
};
