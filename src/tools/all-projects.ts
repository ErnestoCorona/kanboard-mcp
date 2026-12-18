/**
 * One search over all of a caller's projects (specs S16, S48, S49), shared by
 * `search_tasks` with `all_projects: true` and `list_my_tasks` without a
 * project over HTTP.
 *
 * 1. The projects: `handler.getMyProjects()`, the active projects of the
 *    caller. In delegated mode the handler is the delegated one, which answers
 *    only the projects the person shares with the service account.
 * 2. The limit: more than `max` projects fail with a `VALIDATION_ERROR` that
 *    names both numbers, before any project is searched. Over HTTP `max` is
 *    `KANBOARD_MCP_ALL_PROJECTS_MAX` (default 50) and the error names the
 *    variable; over stdio, which does not read it, it is
 *    {@link STDIO_ALL_PROJECTS_MAX} with the text of 0.4.0.
 * 3. The searches: one `searchTasks(project_id, query)` per project, all in
 *    ONE JSON-RPC batch through `handler.readBatch` (split only above 500
 *    items, as the enrichment is: `readBatchBounded`). So delegated mode checks
 *    every item by its own rules, and over HTTP the answer counts against the
 *    budget for Kanboard's answers like any other: all the searches of one
 *    call are ONE answer, and must fit the cap of one answer.
 * 4. No partial list: a search that fails fails the call, and so does a row
 *    that does not carry the project of its search.
 *
 * Kanboard calls: `getMyProjects` (one round trip), then one batch with one
 * `searchTasks` per project (one round trip). In delegated mode the lookup of
 * the person's projects comes first on a cache miss (two round trips).
 */

import { KanboardApiError, ValidationError } from "../shared/errors.js";
import type { KanboardHandler } from "../handler/kanboard.js";
import type { TaskRow } from "../shared/types.js";
import { readBatchBounded } from "./task-enrichment.js";

/** Most projects a search over all of a caller's projects covers over stdio (as in 0.4.0). */
export const STDIO_ALL_PROJECTS_MAX = 20;

/** The variable that sets the limit over HTTP (`src/config/http-env.ts`). */
export const ALL_PROJECTS_MAX_VARIABLE = "KANBOARD_MCP_ALL_PROJECTS_MAX";

/** Which search over all projects, for its error. */
export interface AllProjectsLimit {
  /** The tool, as the error names it (`[<tool>]`). */
  tool: string;
  /** What searches every project, as the error starts: `all_projects`, `without project_id or project_identifier, list_my_tasks`. */
  what: string;
  /**
   * Most projects (HTTP: `KANBOARD_MCP_ALL_PROJECTS_MAX`). Unset: stdio, at
   * most {@link STDIO_ALL_PROJECTS_MAX}, and the error names no variable.
   */
  max?: number | undefined;
}

/**
 * The ids of the caller's projects, in the order Kanboard lists them.
 *
 * @throws {ValidationError} when there are more than the limit; no search is made.
 */
export async function callerProjectIds(handler: KanboardHandler, limit: AllProjectsLimit): Promise<number[]> {
  const projects = await handler.getMyProjects();
  const max = limit.max ?? STDIO_ALL_PROJECTS_MAX;
  if (projects.length > max) {
    const setting = limit.max === undefined ? "" : ` (${ALL_PROJECTS_MAX_VARIABLE})`;
    throw new ValidationError(
      limit.tool,
      `${limit.what} searches at most ${String(max)} project${max === 1 ? "" : "s"}${setting}; ` +
        `you are a member of ${String(projects.length)}. Pass project_id or project_identifier instead.`,
    );
  }
  return projects.map((project) => project.id);
}

/**
 * Search `query` in every project of `projectIds`, in one JSON-RPC batch, and
 * return the rows of all of them. Nothing is sent for no project.
 *
 * @throws {KanboardApiError} when a search has no answer or returns a row of
 *   another project; any error of the batch (a failed search) as it is.
 */
export async function searchProjects(
  handler: KanboardHandler,
  projectIds: readonly number[],
  query: string,
): Promise<TaskRow[]> {
  if (projectIds.length === 0) return [];
  const searches = projectIds.map((projectId) => ({ project_id: projectId, query }));
  const batch = await readBatchBounded(handler, { searches });
  return searches.flatMap((search, index) => {
    const rows = batch.searches[index];
    if (rows === undefined) {
      throw new KanboardApiError("searchTasks", "searchTasks: no answer in the batch response");
    }
    if (rows.some((row) => row.project_id !== search.project_id)) {
      throw new KanboardApiError("searchTasks", "searchTasks returned a task of another project");
    }
    return rows;
  });
}
