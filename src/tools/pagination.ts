/**
 * `limit` / `offset` for every list tool (spec S19, S26; owner decision L11 of
 * odd/tasks/http-transport-v040.md).
 *
 * Kanboard's JSON-RPC API has no paging: the tools fetch the full list and
 * slice it here. `total` is the size of the full list, so a caller can tell
 * whether more pages exist (`offset + limit < total`).
 *
 * Default page size per transport: over HTTP (`ToolDeps.pageByDefault: true`)
 * a list called without `limit` returns the first {@link TASK_LIST_DEFAULT_LIMIT}
 * or {@link LIST_DEFAULT_LIMIT} items; over stdio (`pageByDefault` unset) it
 * returns every item from `offset`, as 0.3.6 did, with `limit: null`.
 */

import { z } from "zod";

/** Default page size of task and comment lists over HTTP. */
export const TASK_LIST_DEFAULT_LIMIT = 25;

/** Default page size of every other list (projects, columns, users, ...) over HTTP. */
export const LIST_DEFAULT_LIMIT = 100;

/** Largest page a caller may ask for. */
export const MAX_LIMIT = 100;

/**
 * The `limit` and `offset` fields of a list tool's input schema, to spread into
 * its `z.object({...})` (a plain ZodObject shape: no top-level refinement).
 * `limit` has no Zod default: the default depends on the transport (see
 * {@link pageSize}).
 *
 * @param defaultLimit - The default over HTTP: {@link TASK_LIST_DEFAULT_LIMIT} or {@link LIST_DEFAULT_LIMIT}.
 */
export function paginationShape(defaultLimit: number): {
  limit: z.ZodOptional<z.ZodNumber>;
  offset: z.ZodDefault<z.ZodNumber>;
} {
  return {
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_LIMIT)
      .optional()
      .describe(
        `Page size, 1-${String(MAX_LIMIT)} (default: ${String(defaultLimit)} over HTTP; all items over stdio).`,
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe("Number of items to skip (default 0). The result's `total` is the size of the full list."),
  };
}

/**
 * The page size a list applies: the caller's `limit`; without one, the HTTP
 * default when the transport pages by default, else `null` (no limit: the
 * whole list from `offset`).
 *
 * @param limit         - The validated `limit` input, `undefined` when absent.
 * @param defaultLimit  - {@link TASK_LIST_DEFAULT_LIMIT} or {@link LIST_DEFAULT_LIMIT}.
 * @param pageByDefault - `ToolDeps.pageByDefault` (`true` over HTTP, unset over stdio).
 */
export function pageSize(
  limit: number | undefined,
  defaultLimit: number,
  pageByDefault: boolean | undefined,
): number | null {
  if (limit !== undefined) return limit;
  return pageByDefault === true ? defaultLimit : null;
}

/** One page of a list plus the paging fields every list result carries. */
export interface Page<T> {
  items: T[];
  total: number;
  /** The applied page size; `null` when the page is the whole list from `offset`. */
  limit: number | null;
  offset: number;
}

/**
 * Slice one page out of the full list. `limit: null` returns every item from
 * `offset`. An offset past the end gives an empty page with the full `total`.
 */
export function paginate<T>(all: readonly T[], limit: number | null, offset: number): Page<T> {
  const items = limit === null ? all.slice(offset) : all.slice(offset, offset + limit);
  return { items, total: all.length, limit, offset };
}
