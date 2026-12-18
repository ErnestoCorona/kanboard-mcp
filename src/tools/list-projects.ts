/**
 * list_projects — List Kanboard projects where the authenticated user is a member.
 *
 * Returns the user-scoped project list via getMyProjects(), paged with limit /
 * offset (S19). FR-03: wraps handler.getMyProjects(); list returning false → API_ERROR.
 * Board and list URLs are absolute (S20); the project's public-access token is
 * never returned (S21). One Kanboard call.
 */

import { z } from "zod";
import { LIST_DEFAULT_LIMIT, pageSize, paginate, paginationShape } from "./pagination.js";
import type { KanboardHandler } from "../handler/kanboard.js";
import type { Resolvers } from "../handler/resolvers.js";
import type { Project } from "../shared/types.js";

// ---------------------------------------------------------------------------
// Input schema
// ---------------------------------------------------------------------------

export const ListProjectsInput = z.object({ ...paginationShape(LIST_DEFAULT_LIMIT) }).strict();
export type ListProjectsInput = z.infer<typeof ListProjectsInput>;

// ---------------------------------------------------------------------------
// Tool deps
// ---------------------------------------------------------------------------

export interface ToolDeps {
  handler: KanboardHandler;
  resolvers: Resolvers;
  /** `true` (HTTP): without `limit`, the first 100; unset (stdio): every project. */
  pageByDefault?: boolean;
}

// ---------------------------------------------------------------------------
// Result type
// ---------------------------------------------------------------------------

interface ListProjectsResult {
  content: { type: "text"; text: string }[];
  structuredContent: { projects: Project[]; total: number; limit: number | null; offset: number };
}

// ---------------------------------------------------------------------------
// Tool definition
// ---------------------------------------------------------------------------

export const listProjectsTool = {
  name: "list_projects",
  description:
    "Returns the projects where the authenticated user is a member. " +
    "Does not list projects in the Kanboard instance that the user has no access to. " +
    "Returns { projects, total, limit, offset } (limit 1-100; default 100 over HTTP, all over stdio); " +
    "each project has id, name, " +
    "identifier, description, status flags, dates and absolute board/list URLs.",
  inputSchema: ListProjectsInput,
  handler: async (raw: unknown, deps: ToolDeps): Promise<ListProjectsResult> => {
    const input = ListProjectsInput.parse(raw);

    const page = paginate(
      await deps.handler.getMyProjects(),
      pageSize(input.limit, LIST_DEFAULT_LIMIT, deps.pageByDefault),
      input.offset,
    );
    const structuredContent = { projects: page.items, total: page.total, limit: page.limit, offset: page.offset };
    return {
      content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }],
      structuredContent,
    };
  },
};
