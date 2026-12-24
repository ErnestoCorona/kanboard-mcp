/**
 * list_overdue_tasks — List overdue tasks with 3-way scope dispatch.
 *
 * FR-13: Dispatch by `scope` field:
 *   - "mine"    (default) → getMyOverdueTasks()
 *   - "all"               → getOverdueTasks() (global; may require admin token)
 *   - "project"           → getOverdueTasksByProject(project_id)
 *                           Project context resolved via standard precedence chain.
 *
 * Note: getOverdueTasksByUser is NOT exposed by Kanboard JSON-RPC API v1 — that
 * branch is unsupported. Use scope="mine" for current-user overdue tasks.
 *
 * Kanboard's overdue rows carry only id, title, date_due, project and people
 * ids, so the full rows are read by id in one enrichment batch (searchTasks per
 * project, getTaskTags, getProjectUsers): every task has the full fields, names,
 * tags and an absolute url (S17, S20, S23). Sorted by task id, paged (S19;
 * without limit: 25 over HTTP, every task over stdio).
 * Kanboard calls: the overdue call (+ project check for scope="project") + the
 * enrichment batch (one per 500 items, see task-enrichment.ts).
 */

import { z } from "zod";
import { resolveProjectContext } from "./kanboard-context.js";
import { pageSize, paginate, paginationShape, TASK_LIST_DEFAULT_LIMIT } from "./pagination.js";
import { byTaskId, enrichTaskRefs, TaskNotReturnedError } from "./task-enrichment.js";
import { AuthError, RateLimitedError } from "../shared/errors.js";
import type { KanboardHandler } from "../handler/kanboard.js";
import type { Resolvers } from "../handler/resolvers.js";
import type { OverdueTaskRow, TaskView } from "../shared/types.js";

// ---------------------------------------------------------------------------
// Input schema
// ---------------------------------------------------------------------------

export const ListOverdueTasksInput = z
  .object({
    scope: z
      .enum(["mine", "all", "project"])
      .default("mine")
      .describe(
        'Scope of overdue tasks to return: ' +
          '"mine" (default) = tasks overdue for the current user via getMyOverdueTasks; ' +
          '"all" = all overdue tasks across all projects (admin-level) via getOverdueTasks; ' +
          '"project" = overdue tasks for a specific project (requires project_id or project_identifier; stdio: or .kanboard.yaml) ' +
          'via getOverdueTasksByProject.',
      ),
    project_id: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Required when scope="project": Kanboard project id (overrides .kanboard.yaml).'),
    project_identifier: z
      .string()
      .optional()
      .describe(
        'Required when scope="project": Kanboard project identifier string (overrides .kanboard.yaml).',
      ),
    ...paginationShape(TASK_LIST_DEFAULT_LIMIT),
  })
  .strict();

export type ListOverdueTasksInput = z.infer<typeof ListOverdueTasksInput>;

// ---------------------------------------------------------------------------
// Deps
// ---------------------------------------------------------------------------

export interface ToolDeps {
  handler: KanboardHandler;
  resolvers: Resolvers;
  /** `false`: no .kanboard.yaml, no project cache; project_id / project_identifier required (HTTP). */
  localConfig?: boolean;
  /** `true` (HTTP): without `limit`, the first 25; unset (stdio): every task. */
  pageByDefault?: boolean;
  /** Set for a delegated request: its handler fails closed, nothing is returned unenriched. */
  actingUserId?: number;
}

/** Kanboard refused to enrich a task of the page, or did not return it. */
function isEnrichmentGap(err: unknown): boolean {
  return err instanceof TaskNotReturnedError || (AuthError.is(err) && err.code === 403);
}

function refsOf(rows: readonly OverdueTaskRow[]): { id: number; project_id: number; owner_id: number | null; creator_id: number | null }[] {
  return rows.map((r) => ({ id: r.id, project_id: r.project_id, owner_id: r.owner_id, creator_id: r.creator_id }));
}

// ---------------------------------------------------------------------------
// Result type
// ---------------------------------------------------------------------------

interface ListOverdueTasksResult {
  content: { type: "text"; text: string }[];
  structuredContent: {
    tasks: TaskView[];
    /** Overdue tasks of projects the caller cannot read in full: Kanboard's overdue row only. */
    unenriched?: OverdueTaskRow[];
    total: number;
    limit: number | null;
    offset: number;
  };
}

// ---------------------------------------------------------------------------
// Tool
// ---------------------------------------------------------------------------

export const listOverdueTasksTool = {
  name: "list_overdue_tasks",
  description:
    'List overdue tasks with configurable scope. ' +
    'scope="mine" (default): your overdue tasks. ' +
    'scope="all": all overdue tasks across all projects (needs an administrator or the application token; ' +
    "in delegated mode: the projects the person can see). " +
    'scope="project": one project (project_id or project_identifier; stdio: or .kanboard.yaml). ' +
    'Returns { tasks, total, limit, offset }: tasks sorted by id, ' +
    `limit 1-100 (default ${String(TASK_LIST_DEFAULT_LIMIT)} over HTTP, all tasks over stdio), ` +
    "each with names next to the ids, tags and an absolute url; " +
    'tasks is empty when nothing is overdue. Overdue tasks of projects the caller cannot read in full ' +
    'are listed under unenriched with Kanboard\'s overdue fields only (stdio: also projects not asked for after several refusals).',
  inputSchema: ListOverdueTasksInput,
  handler: async (raw: unknown, deps: ToolDeps): Promise<ListOverdueTasksResult> => {
    const input = ListOverdueTasksInput.parse(raw);

    let rows: OverdueTaskRow[];

    switch (input.scope) {
      case "mine": {
        rows = await deps.handler.getMyOverdueTasks();
        break;
      }

      case "all": {
        rows = await deps.handler.getOverdueTasks();
        break;
      }

      case "project": {
        // Resolve project context — uses explicit args first, then yaml.
        const ctx = await resolveProjectContext(deps.handler, {
          ...(input.project_id !== undefined ? { explicitProjectId: input.project_id } : {}),
          ...(input.project_identifier !== undefined
            ? { explicitProjectIdentifier: input.project_identifier }
            : {}),
          ...(deps.localConfig === false ? { localConfig: false } : {}),
        });
        rows = await deps.handler.getOverdueTasksByProject(ctx.projectId);
        break;
      }

      default: {
        // TypeScript exhaustiveness — should never reach here.
        const _exhaustive: never = input.scope;
        throw new Error(`Unknown scope: ${String(_exhaustive)}`);
      }
    }

    const page = paginate(
      [...rows].sort(byTaskId),
      pageSize(input.limit, TASK_LIST_DEFAULT_LIMIT, deps.pageByDefault),
      input.offset,
    );
    let tasks: TaskView[];
    const unenriched: OverdueTaskRow[] = [];
    try {
      ({ tasks } = await enrichTaskRefs(deps.handler, refsOf(page.items)));
    } catch (err) {
      // Kanboard's overdue lists can name tasks of projects the caller cannot read (an
      // administrator's scope "all", an assignment kept after leaving a project). Rather than
      // failing the whole list, each project is enriched on its own and the rows of a project
      // that cannot be are returned as Kanboard gave them. Delegated requests fail closed.
      if (deps.actingUserId !== undefined || !isEnrichmentGap(err)) throw err;
      tasks = [];
      const byProject = new Map<number, OverdueTaskRow[]>();
      for (const row of page.items) byProject.set(row.project_id, [...(byProject.get(row.project_id) ?? []), row]);
      for (const rows of byProject.values()) {
        try {
          tasks.push(...(await enrichTaskRefs(deps.handler, refsOf(rows))).tasks);
        } catch (projectErr) {
          // Every refused project is an HTTP 403, and after a few of them the pace of stdio sends
          // nothing for a while: the projects left are listed like the refused ones. Not so when
          // it sends nothing for another reason, such as a Kanboard that is down.
          const isAfterRefusals = RateLimitedError.is(projectErr) && projectErr.reason === "refused";
          if (!isEnrichmentGap(projectErr) && !isAfterRefusals) throw projectErr;
          unenriched.push(...rows);
        }
      }
      tasks.sort(byTaskId);
    }

    const structuredContent = {
      tasks,
      ...(unenriched.length > 0 ? { unenriched } : {}),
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
