/**
 * list_swimlanes — List active swimlanes for a Kanboard project.
 *
 * FR-23: wraps handler.getActiveSwimlanes(projectId).
 * Project resolved via resolveProjectContext (explicit > yaml > ConfigError).
 * List returning false → API_ERROR (thrown by handler).
 */

import { z } from "zod";
import { LIST_DEFAULT_LIMIT, pageSize, paginate, paginationShape } from "./pagination.js";
import { resolveProjectContext } from "./kanboard-context.js";
import type { KanboardHandler } from "../handler/kanboard.js";
import type { Resolvers } from "../handler/resolvers.js";
import type { Swimlane } from "../shared/types.js";

// ---------------------------------------------------------------------------
// Input schema
// ---------------------------------------------------------------------------

export const ListSwimlanesInput = z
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

export type ListSwimlanesInput = z.infer<typeof ListSwimlanesInput>;

// ---------------------------------------------------------------------------
// Tool deps
// ---------------------------------------------------------------------------

export interface ToolDeps {
  handler: KanboardHandler;
  resolvers: Resolvers;
  /** `false`: no .kanboard.yaml, no project cache; project_id / project_identifier required (HTTP). */
  localConfig?: boolean;
  /** `true` (HTTP): without `limit`, the first 100; unset (stdio): every swimlane. */
  pageByDefault?: boolean;
}

// ---------------------------------------------------------------------------
// Result type
// ---------------------------------------------------------------------------

interface ListSwimlanesResult {
  content: { type: "text"; text: string }[];
  structuredContent: { swimlanes: Swimlane[]; total: number; limit: number | null; offset: number };
}

// ---------------------------------------------------------------------------
// Tool definition
// ---------------------------------------------------------------------------

export const listSwimlanesTool = {
  name: "list_swimlanes",
  description:
    "List active swimlanes for a Kanboard project. " +
    "Requires project_id or project_identifier (stdio: or a .kanboard.yaml in your project root). " +
    "Returns { swimlanes, total, limit, offset } (limit 1-100; default 100 over HTTP, all over stdio) " +
    "of swimlane objects with id, name, description, position, and is_active.",
  inputSchema: ListSwimlanesInput,
  handler: async (raw: unknown, deps: ToolDeps): Promise<ListSwimlanesResult> => {
    const input = ListSwimlanesInput.parse(raw);

    const ctx = await resolveProjectContext(deps.handler, {
      ...(input.project_id !== undefined ? { explicitProjectId: input.project_id } : {}),
      ...(input.project_identifier !== undefined ? { explicitProjectIdentifier: input.project_identifier } : {}),
      ...(deps.localConfig === false ? { localConfig: false } : {}),
    });

    const page = paginate(
      await deps.handler.getActiveSwimlanes(ctx.projectId),
      pageSize(input.limit, LIST_DEFAULT_LIMIT, deps.pageByDefault),
      input.offset,
    );
    const structuredContent = { swimlanes: page.items, total: page.total, limit: page.limit, offset: page.offset };
    return {
      content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }],
      structuredContent,
    };
  },
};
