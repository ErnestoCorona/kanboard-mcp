/**
 * search_tasks — Search tasks with Kanboard's search syntax (spec S16).
 *
 * One project (project_id / project_identifier, or .kanboard.yaml in stdio
 * mode), or every project of the caller (`all_projects: true`, one JSON-RPC
 * batch, see `./all-projects.ts`): at most `deps.allProjectsMax` projects
 * over HTTP (`KANBOARD_MCP_ALL_PROJECTS_MAX`, default 50), 20 over stdio.
 *
 * `assigned_to_me: true` keeps the tasks whose `owner_id` is the caller's own
 * user id (`getMe`); the query is sent to Kanboard unchanged (spec S46).
 *
 * Delegated mode (`deps.actingUserId`, spec S31 and S46): "me" is the person
 * the request is made for. `assigned_to_me` filters by that id without asking
 * Kanboard who the caller is, and a query that uses `me` is refused before any
 * call: Kanboard would resolve it to the service account.
 *
 * Results are sorted by task id, paged with limit / offset (S19; without limit:
 * 25 over HTTP, every match over stdio), and carry names, absolute url and tags
 * (S17, S20, S23) — see task-enrichment.ts.
 *
 * Kanboard calls per tool call: project check (stdio: once per process) +
 * searchTasks + the enrichment batch (none for an empty page; one per 500
 * items, see task-enrichment.ts); + getMe (once per handler) with
 * assigned_to_me. all_projects: getMyProjects + one searchTasks batch + the
 * enrichment batch.
 */

import { z } from "zod";
import { resolveProjectContext } from "./kanboard-context.js";
import { pageSize, paginate, paginationShape, TASK_LIST_DEFAULT_LIMIT } from "./pagination.js";
import { byTaskId, enrichTaskRows } from "./task-enrichment.js";
import { callerProjectIds, searchProjects, STDIO_ALL_PROJECTS_MAX } from "./all-projects.js";
import { ValidationError } from "../shared/errors.js";
import { assertNoMe } from "../delegation/me-query.js";
import type { KanboardHandler } from "../handler/kanboard.js";
import type { Resolvers } from "../handler/resolvers.js";
import type { TaskRow, TaskView } from "../shared/types.js";

/** Longest query accepted. */
export const QUERY_MAX_LENGTH = 500;

// ---------------------------------------------------------------------------
// Input schema
// ---------------------------------------------------------------------------

// NOTE: no top-level .refine(): the MCP SDK only reads ZodObject.shape. The
// all_projects / project exclusivity is checked in the handler body.
export const SearchTasksInput = z
  .object({
    project_id: z.number().int().positive().optional().describe("Kanboard project id (overrides .kanboard.yaml)."),
    project_identifier: z
      .string()
      .min(1)
      .optional()
      .describe("Kanboard project identifier string (overrides .kanboard.yaml)."),
    all_projects: z
      .boolean()
      .optional()
      .describe(
        "Search every project you are a member of (at most KANBOARD_MCP_ALL_PROJECTS_MAX projects over HTTP, " +
          `default 50; ${String(STDIO_ALL_PROJECTS_MAX)} over stdio). ` +
          "Cannot be combined with project_id or project_identifier.",
      ),
    query: z
      .string()
      .trim()
      .min(1)
      .max(QUERY_MAX_LENGTH)
      .describe(
        "Kanboard search syntax, e.g. 'status:open', 'assignee:alice', 'due:<today', 'column:\"In progress\"', " +
          "'category:Bug', 'tag:urgent', or free text matched against the title. " +
          `Required, 1-${String(QUERY_MAX_LENGTH)} characters.`,
      ),
    assigned_to_me: z
      .boolean()
      .optional()
      .describe("Keep only tasks assigned to you (filtered by your user id after the search)."),
    ...paginationShape(TASK_LIST_DEFAULT_LIMIT),
  })
  .strict();

export type SearchTasksInput = z.infer<typeof SearchTasksInput>;

// ---------------------------------------------------------------------------
// Deps
// ---------------------------------------------------------------------------

export interface ToolDeps {
  handler: KanboardHandler;
  resolvers: Resolvers;
  /** `false`: no .kanboard.yaml, no project cache; project_id / project_identifier required (HTTP). */
  localConfig?: boolean;
  /** `true` (HTTP): without `limit`, the first 25; unset (stdio): every match. */
  pageByDefault?: boolean;
  /** Delegated mode: the person "me" stands for. Unset: the caller (`getMe`). */
  actingUserId?: number;
  /** Most projects `all_projects` searches (HTTP: `KANBOARD_MCP_ALL_PROJECTS_MAX`). Unset (stdio): 20. */
  allProjectsMax?: number;
}

// ---------------------------------------------------------------------------
// Result type
// ---------------------------------------------------------------------------

export interface SearchTasksStructured {
  tasks: TaskView[];
  total: number;
  /** `null`: no limit (stdio without `limit`), every match from `offset`. */
  limit: number | null;
  offset: number;
  /** The searched project; `null` with all_projects. */
  project_id: number | null;
  query: string;
}

interface SearchTasksResult {
  content: { type: "text"; text: string }[];
  structuredContent: SearchTasksStructured;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function searchAllProjects(handler: KanboardHandler, query: string, max: number | undefined): Promise<TaskRow[]> {
  const projectIds = await callerProjectIds(handler, { tool: "search_tasks", what: "all_projects", max });
  return searchProjects(handler, projectIds, query);
}

// ---------------------------------------------------------------------------
// Tool
// ---------------------------------------------------------------------------

export const searchTasksTool = {
  name: "search_tasks",
  description:
    "Search tasks with Kanboard's search syntax (status:open, assignee:<name>, due:<today, column:<name>, " +
    "category:<name>, tag:<name>, free text in the title, ...) in one project (project_id or project_identifier), " +
    "or in all your projects with all_projects: true (at most KANBOARD_MCP_ALL_PROJECTS_MAX projects over HTTP, " +
    `default 50; ${String(STDIO_ALL_PROJECTS_MAX)} over stdio). ` +
    "assigned_to_me: true keeps only the tasks assigned to you (in delegated mode use it instead of assignee:me, " +
    "which is refused there). " +
    "Returns { tasks, total, limit, offset, project_id, query }: tasks sorted by id, " +
    `limit 1-100 (default ${String(TASK_LIST_DEFAULT_LIMIT)} over HTTP, all matches over stdio), ` +
    "each with project/column/swimlane/category names, " +
    "owner and creator names, tags, counters and an absolute url.",
  inputSchema: SearchTasksInput,
  handler: async (raw: unknown, deps: ToolDeps): Promise<SearchTasksResult> => {
    const input = SearchTasksInput.parse(raw);

    if (input.all_projects === true && (input.project_id !== undefined || input.project_identifier !== undefined)) {
      throw new ValidationError(
        "search_tasks",
        "all_projects cannot be combined with project_id or project_identifier.",
      );
    }

    const actingUserId = deps.actingUserId;
    if (actingUserId !== undefined) assertNoMe(input.query);

    let projectId: number | null = null;
    let search: Promise<TaskRow[]>;
    if (input.all_projects === true) {
      search = searchAllProjects(deps.handler, input.query, deps.allProjectsMax);
    } else {
      const ctx = await resolveProjectContext(deps.handler, {
        ...(input.project_id !== undefined ? { explicitProjectId: input.project_id } : {}),
        ...(input.project_identifier !== undefined ? { explicitProjectIdentifier: input.project_identifier } : {}),
        ...(deps.localConfig === false ? { localConfig: false } : {}),
      });
      projectId = ctx.projectId;
      search = deps.handler.searchTasks({ project_id: ctx.projectId, query: input.query });
    }

    const me = (): Promise<number> =>
      actingUserId === undefined ? deps.handler.getMeId() : Promise.resolve(actingUserId);
    const [rows, meId] = await Promise.all([search, input.assigned_to_me === true ? me() : Promise.resolve(null)]);

    const matching = (meId === null ? rows : rows.filter((row) => row.owner_id === meId)).sort(byTaskId);
    const page = paginate(matching, pageSize(input.limit, TASK_LIST_DEFAULT_LIMIT, deps.pageByDefault), input.offset);
    const tasks = await enrichTaskRows(deps.handler, page.items, matching);

    const structuredContent: SearchTasksStructured = {
      tasks,
      total: page.total,
      limit: page.limit,
      offset: page.offset,
      project_id: projectId,
      query: input.query,
    };
    return {
      content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }],
      structuredContent,
    };
  },
};
