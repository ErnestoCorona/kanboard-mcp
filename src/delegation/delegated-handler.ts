/**
 * The handler of delegated mode (HTTP "on behalf of", design sections 5 to 8).
 *
 * Tools reach Kanboard only through the handler object in their deps. For a
 * request made on behalf of a person that object is the one built here: the
 * single place that decides what the person may read.
 *
 * Deny by default. It is not the normal handler and does not inherit from it:
 * it is an explicit table of the read methods that are open, each with its
 * check, behind a `Proxy`. Every other method of `KanboardHandler` (all writes,
 * `getMe`, `getMyDashboard`, and whatever is added to the class later) throws
 * `FORBIDDEN: this operation is not available in delegated mode.`
 *
 * The rules, with `visible` = the projects the person shares with the service
 * account (`./visibility.ts`):
 *
 * - A call that takes a project id: a project outside `visible` is not found
 *   BEFORE Kanboard is called; afterwards every returned row must carry that
 *   project id, or the call fails and returns nothing.
 * - A call that takes a task id: what it reads is released only when a lookup
 *   of the task that ran AFTER the read, in the same JSON-RPC batch, places
 *   the task in a visible project. The project of a task is never remembered.
 * - Not visible = does not exist: one fixed text per kind, whatever the cause
 *   (the id does not exist, the person is not in the project, the service
 *   account is not in the project and Kanboard answered 403). That holds for
 *   a row the schema refuses too: unless what can be read of it places it in
 *   a visible project, the error for it is that same text. And for an answer
 *   that is larger than this server reads: the row of a task or project
 *   nobody may see can be, the 403 of one that does not exist never is.
 * - What is read by task id is released only after the lookup: its data, and
 *   its errors as well (Kanboard's error for the item, `false`, an answer the
 *   schema refuses, no answer). A task the lookup does not place in a visible
 *   project is not found, whatever went wrong with its lists.
 * - A result over several tasks never says where one of them went: when one
 *   is not in a visible project at the check after the read, the answer is
 *   the same whatever happened to it.
 * - Every item asked for in a batch has its answer, or the call fails: a
 *   missing answer never stands for an empty list.
 * - A 403 that Kanboard reports for one item of a batch is mapped by that
 *   item: a project-scoped one is the project not found, a task lookup the
 *   task. A 403 of the whole batch cannot tell which item it was, and is
 *   mapped by what the batch held.
 * - `me` is the person: `getMeId` answers the person's id, and a search query
 *   that uses `me` is refused (`./me-query.ts`).
 *
 * An empty `visible` and a failed lookup fail every call of the table except
 * `getMeId`: nothing ever falls back to the service account's own view.
 */

import {
  AuthError,
  EntityUnavailableError,
  KanboardApiError,
  NotFoundError,
  ResponseSchemaError,
} from "../shared/errors.js";
import { isAnswerTooLarge } from "../handler/api-client.js";
import {
  KanboardHandler,
  readBatchOutcome,
  type ReadBatchFailure,
  type ReadBatchRequest,
  type ReadBatchResult,
} from "../handler/kanboard.js";
import type { OverdueTaskRow, Project, Task } from "../shared/types.js";
import { operationDenied, projectNotFound, resultChanged, taskNotFound, type DelegationError } from "./errors.js";
import { assertNoMe } from "./me-query.js";

/** The methods of `KanboardHandler` that are open in delegated mode. */
export const DELEGATED_METHODS = [
  "getMeId",
  "getMyProjects",
  "getProjectById",
  "getProjectByIdentifier",
  "getProjectByName",
  "getAllTasks",
  "searchTasks",
  "getColumns",
  "getAllCategories",
  "getTagsByProject",
  "getActiveSwimlanes",
  "getProjectUsers",
  "getOverdueTasksByProject",
  "getTask",
  "getTaskTags",
  "getAllComments",
  "getAllSubtasks",
  "readBatch",
  "getMyOverdueTasks",
  "getOverdueTasks",
] as const;

export type DelegatedMethod = (typeof DELEGATED_METHODS)[number];

/** The table behind the proxy: exactly the open methods, nothing else. */
type DelegatedTable = Pick<KanboardHandler, DelegatedMethod>;

/** Options of {@link createDelegatedHandler}. */
export interface DelegatedHandlerOptions {
  /** The normal handler, carrying the service account's credentials. */
  inner: KanboardHandler;
  /** Kanboard user id of the person the request is made for. */
  personId: number;
  /**
   * The projects the person may see. Must reject when they cannot be
   * determined and when there are none (`FORBIDDEN`); it is asked at most once.
   */
  visible: () => Promise<ReadonlySet<number>>;
}

/** The lists of `ReadBatchRequest` a tool may ask for; anything else in a request is refused. */
const OPEN_BATCH_KEYS: ReadonlySet<string> = new Set(["searches", "taskTags", "projectUsers", "comments", "subtasks"]);

/** Most `getOverdueTasksByProject` calls in one JSON-RPC batch. */
const OVERDUE_BATCH_SIZE = 500;

/** A query that only names task ids, as the task enrichment writes it. */
const ID_QUERY = /^id:[0-9]+(?: id:[0-9]+)*$/;

/**
 * Whether Kanboard said "no such thing for you": `null` or `false` for a
 * getter, or HTTP 403. Kanboard answers 403 both for something outside the
 * caller's projects and for an id that does not exist, and `false` both for a
 * project name nobody has and for one the caller may not access, so inside
 * this handler they are all one. A 401 (the credentials themselves) is never this.
 */
function notVisible(err: unknown): boolean {
  return NotFoundError.is(err) || EntityUnavailableError.is(err) || (AuthError.is(err) && err.code === 403);
}

/** The lookups of a project by something else than its id. */
const PROJECT_LOOKUPS: readonly string[] = ["getProjectByIdentifier", "getProjectByName"];

/** The lookup of a task. */
const TASK_LOOKUPS: readonly string[] = ["getTask"];

/**
 * Whether `err` stands for a row that must stay hidden: Kanboard answered one
 * of `lookups` with a row the schema refused, and what could be read of the
 * row (`key`: the id of its project) does not place it in a visible project.
 *
 * The error for such a row would otherwise say that the row exists (spec
 * S32). A refused row that is in a visible project is one the person may know
 * about: its error is passed on as it is.
 */
function hiddenRow(
  err: unknown,
  lookups: readonly string[],
  key: "id" | "project_id",
  visible: ReadonlySet<number>,
): boolean {
  if (!ResponseSchemaError.is(err) || !lookups.includes(err.method)) return false;
  const projectId = err.entity?.[key];
  return projectId === undefined || !visible.has(projectId);
}

function assertRowsInProject(method: string, rows: readonly { project_id: number }[], projectId: number): void {
  if (rows.some((row) => row.project_id !== projectId)) {
    throw new KanboardApiError(method, `${method}: Kanboard returned a row of another project`);
  }
}

function assertRowsOfTask(method: string, rows: readonly { task_id: number }[], taskId: number): void {
  if (rows.some((row) => row.task_id !== taskId)) {
    throw new KanboardApiError(method, `${method}: Kanboard returned a row of another task`);
  }
}

function unique(values: Iterable<number>): number[] {
  return [...new Set(values)];
}

/** The error of a batch item that was asked for and has no answer. */
function noAnswer(method: string): KanboardApiError {
  return new KanboardApiError(method, `${method}: no answer in the batch response`);
}

/** The task ids an id search names (`id:1 id:2`); none for any other query. */
function idsOf(query: string): number[] {
  return ID_QUERY.test(query) ? query.split(" ").map((token) => Number(token.slice("id:".length))) : [];
}

/**
 * The batch as far as Kanboard answered it: the result, and the items that
 * failed. A batch that failed as a whole (HTTP 403, an answer too large, a
 * timeout) has no items: its error is passed to `whole`, whose answer is thrown.
 */
async function settledBatch(
  read: () => Promise<ReadBatchResult>,
  whole: (err: unknown) => unknown,
): Promise<{ batch: ReadBatchResult; failures: readonly ReadBatchFailure[] }> {
  try {
    return { batch: await read(), failures: [] };
  } catch (err) {
    const outcome = readBatchOutcome(err);
    if (outcome === undefined) throw whole(err);
    return { batch: outcome.result, failures: outcome.failures };
  }
}

/**
 * Build the handler of one delegated request.
 *
 * @returns An object typed as `KanboardHandler` on which only
 *   {@link DELEGATED_METHODS} do anything; every other method of the class
 *   throws a `DelegationError` (`FORBIDDEN`), and nothing else exists on it.
 *
 * @example
 * ```ts
 * const handler = createDelegatedHandler({ inner: bundle.handler, personId: 42, visible });
 * await handler.getTask(7);     // the task, or NOT_FOUND: Task 7 not found.
 * await handler.removeTask(7);  // FORBIDDEN: this operation is not available in delegated mode.
 * ```
 */
export function createDelegatedHandler(opts: DelegatedHandlerOptions): KanboardHandler {
  const { inner, personId } = opts;

  let asked: Promise<ReadonlySet<number>> | undefined;
  /** The visible projects: looked up by the first guarded call, the same answer for the rest. */
  const visibleProjects = (): Promise<ReadonlySet<number>> => (asked ??= opts.visible());

  /** Refuse a project outside `visible` before Kanboard hears of it. */
  async function requireProject(projectId: number): Promise<void> {
    if (!(await visibleProjects()).has(projectId)) throw projectNotFound();
  }

  /** A read of Kanboard about a visible project; its 403 means the project is gone for us. */
  async function aboutProject<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (err) {
      throw notVisible(err) ? projectNotFound() : err;
    }
  }

  /** Rows of a call that takes a project id. */
  async function rowsOfProject<T extends { project_id: number }>(
    method: string,
    projectId: number,
    read: () => Promise<T[]>,
  ): Promise<T[]> {
    await requireProject(projectId);
    const rows = await aboutProject(read);
    assertRowsInProject(method, rows, projectId);
    return rows;
  }

  /**
   * A project looked up by something else than its id: checked once Kanboard
   * has named it. A row that is too large to be read says no more than `false`.
   */
  async function projectBy(read: () => Promise<Project>): Promise<Project> {
    const visible = await visibleProjects();
    let project: Project;
    try {
      project = await read();
    } catch (err) {
      throw notVisible(err) || hiddenRow(err, PROJECT_LOOKUPS, "id", visible) || isAnswerTooLarge(err)
        ? projectNotFound()
        : err;
    }
    if (!visible.has(project.id)) throw projectNotFound();
    return project;
  }

  /**
   * Read one list of a task and look the task up in the same batch, after the
   * read. The list is returned only when that lookup places the task in a
   * visible project; so is an error of the list. Until then nothing of the
   * list is released, and a batch too large to be read is a task not found:
   * the lookup never ran.
   */
  async function ofTask<T>(
    method: string,
    taskId: number,
    request: ReadBatchRequest,
    pick: (batch: ReadBatchResult) => T | undefined,
  ): Promise<T> {
    const visible = await visibleProjects();
    const { batch, failures } = await settledBatch(
      () => inner.readBatch({ ...request, tasks: [taskId] }),
      (err) =>
        notVisible(err) || hiddenRow(err, TASK_LOOKUPS, "project_id", visible) || isAnswerTooLarge(err)
          ? taskNotFound(taskId)
          : err,
    );

    // The lookup first: a failed one is the answer, with the error it is allowed to say.
    const lookup = failures.find((failure) => failure.list === "tasks");
    if (lookup !== undefined) {
      const err = lookup.error;
      throw notVisible(err) || hiddenRow(err, TASK_LOOKUPS, "project_id", visible) ? taskNotFound(taskId) : err;
    }
    const task = batch.tasks?.get(taskId);
    if (task?.id !== taskId) {
      throw new KanboardApiError("getTask", `getTask: no answer for task ${String(taskId)} in the batch response`);
    }
    if (!visible.has(task.project_id)) throw taskNotFound(taskId);

    // The task is the person's: what went wrong with its list may be said. A 403 of the list
    // means Kanboard did not let it be read where the task was then.
    const [listFailure] = failures;
    if (listFailure !== undefined) throw notVisible(listFailure.error) ? taskNotFound(taskId) : listFailure.error;
    const value = pick(batch);
    if (value === undefined) throw noAnswer(method);
    return value;
  }

  /** The overdue rows of every visible project, in one batch per {@link OVERDUE_BATCH_SIZE} projects. */
  async function overdueOfVisibleProjects(): Promise<OverdueTaskRow[]> {
    const projectIds = [...(await visibleProjects())].sort((a, b) => a - b);
    const rows: OverdueTaskRow[] = [];
    for (let start = 0; start < projectIds.length; start += OVERDUE_BATCH_SIZE) {
      const chunk = projectIds.slice(start, start + OVERDUE_BATCH_SIZE);
      let batch: ReadBatchResult;
      try {
        batch = await inner.readBatch({ overdue: chunk });
      } catch (err) {
        // The service account lost one of the projects meanwhile. Which one is not said.
        throw notVisible(err) ? resultChanged() : err;
      }
      for (const projectId of chunk) {
        const found = batch.overdue?.get(projectId);
        if (found === undefined) {
          throw new KanboardApiError(
            "getOverdueTasksByProject",
            "getOverdueTasksByProject: no answer in the batch response",
          );
        }
        assertRowsInProject("getOverdueTasksByProject", found, projectId);
        rows.push(...found);
      }
    }
    return rows;
  }

  const table: DelegatedTable = {
    // ── Me ──────────────────────────────────────────────────────────────────
    getMeId: () => Promise.resolve(personId),

    // ── Projects ────────────────────────────────────────────────────────────
    getMyProjects: async () => {
      const visible = await visibleProjects();
      return (await inner.getMyProjects()).filter((project) => visible.has(project.id));
    },

    getProjectById: async (projectId) => {
      await requireProject(projectId);
      const project = await aboutProject(() => inner.getProjectById(projectId));
      if (project.id !== projectId) {
        throw new KanboardApiError("getProjectById", "getProjectById: Kanboard returned another project");
      }
      return project;
    },

    getProjectByIdentifier: (identifier) => projectBy(() => inner.getProjectByIdentifier(identifier)),

    getProjectByName: (name) => projectBy(() => inner.getProjectByName(name)),

    // ── Calls that take a project id ────────────────────────────────────────
    getAllTasks: (input) => rowsOfProject("getAllTasks", input.project_id, () => inner.getAllTasks(input)),

    searchTasks: async (input) => {
      assertNoMe(input.query);
      return rowsOfProject("searchTasks", input.project_id, () => inner.searchTasks(input));
    },

    getColumns: (projectId) => rowsOfProject("getColumns", projectId, () => inner.getColumns(projectId)),

    getAllCategories: (projectId) =>
      rowsOfProject("getAllCategories", projectId, () => inner.getAllCategories(projectId)),

    getTagsByProject: (projectId) =>
      rowsOfProject("getTagsByProject", projectId, () => inner.getTagsByProject(projectId)),

    getActiveSwimlanes: (projectId) =>
      rowsOfProject("getActiveSwimlanes", projectId, () => inner.getActiveSwimlanes(projectId)),

    // `{user id: name}` carries no project id: the project check before the call is all there is.
    getProjectUsers: async (projectId) => {
      await requireProject(projectId);
      return aboutProject(() => inner.getProjectUsers(projectId));
    },

    getOverdueTasksByProject: (projectId) =>
      rowsOfProject("getOverdueTasksByProject", projectId, () => inner.getOverdueTasksByProject(projectId)),

    // ── Calls that take a task id ───────────────────────────────────────────
    // The task row is both what is read and where the task is.
    getTask: async (taskId) => {
      const visible = await visibleProjects();
      let task: Task;
      try {
        task = await inner.getTask(taskId);
      } catch (err) {
        // A row too large to be read is the row of a task that exists: it must not say so (S32).
        throw notVisible(err) || hiddenRow(err, TASK_LOOKUPS, "project_id", visible) || isAnswerTooLarge(err)
          ? taskNotFound(taskId)
          : err;
      }
      if (task.id !== taskId) {
        throw new KanboardApiError("getTask", "getTask: Kanboard returned another task");
      }
      if (!visible.has(task.project_id)) throw taskNotFound(taskId);
      return task;
    },

    getTaskTags: (taskId) => ofTask("getTaskTags", taskId, { taskTags: [taskId] }, (batch) => batch.taskTags.get(taskId)),

    getAllComments: async (taskId) => {
      const comments = await ofTask("getAllComments", taskId, { comments: [taskId] }, (batch) =>
        batch.comments.get(taskId),
      );
      assertRowsOfTask("getAllComments", comments, taskId);
      return comments;
    },

    getAllSubtasks: async (taskId) => {
      const subtasks = await ofTask("getAllSubtasks", taskId, { subtasks: [taskId] }, (batch) =>
        batch.subtasks.get(taskId),
      );
      assertRowsOfTask("getAllSubtasks", subtasks, taskId);
      return subtasks;
    },

    // ── Several reads in one batch: each item by the rule of its method ─────
    readBatch: async (request) => {
      // Only the lists the read tools use. `tasks`, `overdue` and the order of the batch are this handler's own.
      if (Object.keys(request).some((key) => !OPEN_BATCH_KEYS.has(key))) throw operationDenied();
      const searches = request.searches ?? [];
      for (const search of searches) assertNoMe(search.query);

      const visible = await visibleProjects();
      const projectIds = unique([...searches.map((search) => search.project_id), ...(request.projectUsers ?? [])]);
      if (projectIds.some((projectId) => !visible.has(projectId))) throw projectNotFound();

      // Every task something is read of. An id search of the batch looks the task up already;
      // for every other task a getTask is added. Both run after everything read by task id.
      const taskIds = unique([...(request.taskTags ?? []), ...(request.comments ?? []), ...(request.subtasks ?? [])]);
      const readByTask = new Set(taskIds);
      const named = new Set(searches.flatMap((search) => idsOf(search.query)));
      const unnamed = taskIds.filter((taskId) => !named.has(taskId));
      /** For a batch with tasks: one task is not found; with several the result changed (it does not say which one left). */
      const tasksGone = (): DelegationError => {
        const [onlyTask] = taskIds;
        return onlyTask !== undefined && taskIds.length === 1 ? taskNotFound(onlyTask) : resultChanged();
      };

      const { batch, failures } = await settledBatch(
        () =>
          inner.readBatch({
            ...request,
            searchesLast: true,
            ...(unnamed.length > 0 ? { tasks: unnamed } : {}),
          }),
        (err) => {
          // The whole batch: Kanboard's 403 does not say which item it refused.
          if (notVisible(err) || hiddenRow(err, TASK_LOOKUPS, "project_id", visible)) {
            if (taskIds.length > 0) return tasksGone();
            return projectIds.length > 0 ? projectNotFound() : resultChanged();
          }
          // Too large to be read: for one task the lookup never ran, and the row of a task nobody
          // may see is not to say more than a 403. Several tasks were all listed as the person's.
          if (isAnswerTooLarge(err) && taskIds.length === 1) return tasksGone();
          return err;
        },
      );

      searches.forEach((search, index) => {
        const rows = batch.searches[index];
        if (rows !== undefined) assertRowsInProject("searchTasks", rows, search.project_id);
      });

      // Where each task is, by an answer obtained after its data was read. Search rows are in a
      // visible project: their search was, and every row carries the project of its search.
      const placed = new Set<number>();
      // A failed search has no entry, but a hole in `batch.searches`: `forEach` skips it, `for...of` would not.
      batch.searches.forEach((rows) => {
        for (const row of rows) placed.add(row.id);
      });
      for (const [taskId, task] of batch.tasks ?? []) {
        if (task.id === taskId && visible.has(task.project_id)) placed.add(taskId);
      }

      // What the failed items say. A task is hidden when its lookup or a read by its id was refused
      // as "not for you"; a lookup that failed otherwise has an error that may be said, once no
      // task is hidden. Nothing read by task id is said before every task is placed.
      const hidden = new Set<number>();
      const lookupErrors = new Map<number, unknown>();
      const projectErrors: unknown[] = [];
      const listErrors: unknown[] = [];
      for (const { list, key, error } of failures) {
        if (list === "tasks") {
          if (notVisible(error) || hiddenRow(error, TASK_LOOKUPS, "project_id", visible)) hidden.add(key);
          else lookupErrors.set(key, error);
        } else if (list === "searches") {
          const looksUp = idsOf(searches[key]?.query ?? "").filter((taskId) => readByTask.has(taskId));
          if (looksUp.length === 0) projectErrors.push(error);
          for (const taskId of looksUp) {
            if (notVisible(error)) hidden.add(taskId);
            else lookupErrors.set(taskId, error);
          }
        } else if (list === "projectUsers") {
          projectErrors.push(error);
        } else if (notVisible(error)) {
          hidden.add(key);
        } else {
          listErrors.push(error);
        }
      }

      const unplaced = taskIds.filter((taskId) => hidden.has(taskId) || !(placed.has(taskId) || lookupErrors.has(taskId)));
      if (unplaced.length > 0) {
        // With several tasks, the answer of Kanboard's 403 above: it does not say which task left,
        // nor whether it went to another project of the account, to one without it, or was removed.
        throw tasksGone();
      }
      for (const taskId of taskIds) {
        if (!placed.has(taskId) && lookupErrors.has(taskId)) throw lookupErrors.get(taskId);
      }
      if (projectErrors.length > 0) {
        const projectError: unknown = projectErrors[0];
        throw notVisible(projectError) ? projectNotFound() : projectError;
      }
      if (listErrors.length > 0) throw listErrors[0];

      // Every item asked for has its answer: a missing one is never an empty list.
      const rowsOfSearches = searches.map((_search, index) => {
        const rows = batch.searches[index];
        if (rows === undefined) throw noAnswer("searchTasks");
        return rows;
      });
      const answered = (ids: readonly number[] | undefined, map: ReadonlyMap<number, unknown>, method: string): void => {
        for (const id of ids ?? []) if (!map.has(id)) throw noAnswer(method);
      };
      answered(request.taskTags, batch.taskTags, "getTaskTags");
      answered(request.projectUsers, batch.projectUsers, "getProjectUsers");
      answered(request.comments, batch.comments, "getAllComments");
      answered(request.subtasks, batch.subtasks, "getAllSubtasks");

      // What is read by task id belongs to the task it was asked for, as the single calls require.
      for (const [taskId, rows] of batch.comments) assertRowsOfTask("getAllComments", rows, taskId);
      for (const [taskId, rows] of batch.subtasks) assertRowsOfTask("getAllSubtasks", rows, taskId);

      return {
        searches: rowsOfSearches,
        taskTags: batch.taskTags,
        projectUsers: batch.projectUsers,
        comments: batch.comments,
        subtasks: batch.subtasks,
      };
    },

    // ── Overdue: never Kanboard's "my" (the service account) or "all" (administrators) ──
    getMyOverdueTasks: async () => (await overdueOfVisibleProjects()).filter((row) => row.owner_id === personId),

    getOverdueTasks: () => overdueOfVisibleProjects(),
  };

  const denied = (): never => {
    throw operationDenied();
  };

  return new Proxy(Object.freeze(Object.create(null) as object) as KanboardHandler, {
    get(_target, property): unknown {
      if (typeof property !== "string") return undefined;
      if (Object.hasOwn(table, property)) return table[property as DelegatedMethod];
      // Any other method of the normal handler, today's and tomorrow's, is closed.
      const descriptor = Object.getOwnPropertyDescriptor(KanboardHandler.prototype, property);
      return typeof descriptor?.value === "function" ? denied : undefined;
    },
    has: (_target, property) => typeof property === "string" && Object.hasOwn(table, property),
    set: () => false,
    defineProperty: () => false,
    deleteProperty: () => false,
  });
}
