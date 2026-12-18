/**
 * Task results of the read tools: one {@link TaskView} per task (spec S17,
 * S18, S20, S23), built with ONE extra Kanboard round trip per tool call up to
 * {@link BATCH_MAX_ITEMS} batch items, and as few as possible beyond.
 *
 * Where the data comes from (Kanboard v1.2.59, a normal user's rights):
 * - names and counters: the rows of `searchTasks` (Kanboard's extended task
 *   query joins project, column, swimlane, category and assignee). Tools whose
 *   source call returns plain task rows (getTask, getAllTasks, the overdue
 *   calls) read those rows with `searchTasks(project_id, "id:1 id:2 ...")`.
 * - tags: `getTaskTags(task_id)` per task (task rows carry none: Kanboard task 6513).
 * - creator: Kanboard joins no creator name for the API. The creator's
 *   username and name are known when the creator is the assignee of a task in
 *   the same result; otherwise the display name comes from
 *   `getProjectUsers(project_id)` (`{user_id: name ?: username}`) and the
 *   username stays null (`getUser` is admin-only).
 *
 * All of these go into one `readBatch` (one JSON-RPC batch). An empty page
 * makes no call. Any failed or malformed batch item fails the tool call: a
 * result is never silently missing its names or tags.
 *
 * Bounded per Kanboard request (a stdio list without `limit` is unpaged, so a
 * page can hold thousands of tasks): one `searchTasks "id:..."` item carries at
 * most {@link SEARCH_IDS_PER_QUERY} ids, and one JSON-RPC batch at most
 * {@link BATCH_MAX_ITEMS} items. A larger enrichment is split into
 * ceil(items / 500) batches, sent one after the other. Cost for N tasks:
 * - tasks known by id (get_task, list_tasks, list_overdue_tasks), N_p of them
 *   in project p: items = Σ_p ceil(N_p / 100) searchTasks + N getTaskTags
 *   + U getProjectUsers (U ≤ number of projects);
 * - searchTasks rows (search_tasks, list_my_tasks): items = N getTaskTags + U.
 * A page over HTTP (at most 100 tasks) is always one batch.
 */

import { KanboardApiError } from "../shared/errors.js";
import type { KanboardHandler, ReadBatchRequest, ReadBatchResult } from "../handler/kanboard.js";
import type { ProjectMember, Subtask, TaskComment, TaskRow, TaskView } from "../shared/types.js";

/** A task known only by id (source rows without names): its full row is read in the batch. */
export interface TaskRef {
  id: number;
  project_id: number;
  owner_id: number | null;
  creator_id: number | null;
  /** Kanboard's own (already absolute) url, when the source call returned one. */
  url?: string;
}

/** What else `enrichTaskRefs` reads in the same batch (get_task `include`). */
export interface EnrichOptions {
  comments?: boolean;
  subtasks?: boolean;
}

export interface EnrichedTasks {
  tasks: TaskView[];
  /** Comments per task id (only with `comments: true`). */
  comments: Map<number, TaskComment[]>;
  /** Subtasks per task id (only with `subtasks: true`). */
  subtasks: Map<number, Subtask[]>;
}

interface Person {
  username: string | null;
  name: string | null;
}

const NOBODY: Person = { username: null, name: null };

/** Most task ids in one `searchTasks "id:..."` query (one batch item). */
export const SEARCH_IDS_PER_QUERY = 100;

/**
 * Most items in one JSON-RPC batch (one HTTP round trip to Kanboard), so a
 * single request stays small (about 40 KB of body), quick for Kanboard and well
 * inside KANBOARD_TIMEOUT_MS however long the list is.
 */
export const BATCH_MAX_ITEMS = 500;

function unique(values: Iterable<number>): number[] {
  return [...new Set(values)];
}

/** `items` in consecutive chunks of at most `size`. */
function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let start = 0; start < items.length; start += size) out.push(items.slice(start, start + size));
  return out;
}

type IdList = "taskTags" | "projectUsers" | "comments" | "subtasks";

type BatchItem = { search: { project_id: number; query: string } } | { list: IdList; id: number };

/**
 * `handler.readBatch(request)` in batches of at most {@link BATCH_MAX_ITEMS}
 * items, sent one after the other; the answers are merged into one result,
 * aligned with `request` as a single `readBatch` would be. A request within the
 * limit is sent unchanged, as ONE batch. Any failed batch fails the whole call.
 * Also the batch of searches over all of a caller's projects (`./all-projects.ts`).
 */
export async function readBatchBounded(handler: KanboardHandler, request: ReadBatchRequest): Promise<ReadBatchResult> {
  const lists: IdList[] = ["taskTags", "projectUsers", "comments", "subtasks"];
  const items: BatchItem[] = [
    ...(request.searches ?? []).map((search) => ({ search })),
    ...lists.flatMap((list) => (request[list] ?? []).map((id) => ({ list, id }))),
  ];
  if (items.length <= BATCH_MAX_ITEMS) return handler.readBatch(request);

  const merged: ReadBatchResult = {
    searches: [],
    taskTags: new Map(),
    projectUsers: new Map(),
    comments: new Map(),
    subtasks: new Map(),
  };
  for (const chunk of chunks(items, BATCH_MAX_ITEMS)) {
    const part: { searches: { project_id: number; query: string }[] } & Record<IdList, number[]> = {
      searches: [],
      taskTags: [],
      projectUsers: [],
      comments: [],
      subtasks: [],
    };
    for (const item of chunk) {
      if ("search" in item) part.searches.push(item.search);
      else part[item.list].push(item.id);
    }
    // One batch at a time: Kanboard never gets more than one of them at once.
    const answer = await handler.readBatch(part);
    merged.searches.push(...answer.searches);
    copyInto(merged.taskTags, answer.taskTags);
    copyInto(merged.projectUsers, answer.projectUsers);
    copyInto(merged.comments, answer.comments);
    copyInto(merged.subtasks, answer.subtasks);
  }
  return merged;
}

function copyInto<V>(target: Map<number, V>, source: ReadonlyMap<number, V>): void {
  for (const [key, value] of source) target.set(key, value);
}

/** People the rows reveal: each assignee's username and display name, by user id. */
function knownPeople(rows: Iterable<TaskRow>): Map<number, Person> {
  const people = new Map<number, Person>();
  for (const row of rows) {
    if (row.owner_id !== null && row.assignee_username !== null) {
      people.set(row.owner_id, {
        username: row.assignee_username,
        name: row.assignee_name ?? row.assignee_username,
      });
    }
  }
  return people;
}

/** Projects whose user list is needed: a creator who is not among the known people. */
function projectsNeedingUsers(
  tasks: readonly { project_id: number; creator_id: number | null }[],
  knownIds: ReadonlySet<number>,
): number[] {
  return unique(
    tasks
      .filter((t) => t.creator_id !== null && !knownIds.has(t.creator_id))
      .map((t) => t.project_id),
  );
}

function creatorOf(
  row: TaskRow,
  known: ReadonlyMap<number, Person>,
  projectUsers: ReadonlyMap<number, ProjectMember[]>,
): Person {
  if (row.creator_id === null) return NOBODY;
  const person = known.get(row.creator_id);
  if (person !== undefined) return person;
  // getProjectUsers gives the display name only (name ?: username).
  const member = projectUsers.get(row.project_id)?.find((m) => m.user_id === row.creator_id);
  return member === undefined ? NOBODY : { username: null, name: member.username };
}

function toView(
  row: TaskRow,
  url: string,
  tags: string[],
  known: ReadonlyMap<number, Person>,
  projectUsers: ReadonlyMap<number, ProjectMember[]>,
): TaskView {
  const owner: Person =
    row.owner_id === null
      ? NOBODY
      : { username: row.assignee_username, name: row.assignee_name ?? row.assignee_username };
  const creator = creatorOf(row, known, projectUsers);
  return {
    id: row.id,
    project_id: row.project_id,
    title: row.title,
    description: row.description,
    status: row.status,
    column_id: row.column_id,
    swimlane_id: row.swimlane_id,
    owner_id: row.owner_id,
    creator_id: row.creator_id,
    category_id: row.category_id,
    color_id: row.color_id,
    position: row.position,
    priority: row.priority,
    score: row.score,
    reference: row.reference,
    tags,
    date_creation: row.date_creation,
    date_modification: row.date_modification,
    date_due: row.date_due,
    date_started: row.date_started,
    date_moved: row.date_moved,
    date_completed: row.date_completed,
    url,
    project_name: row.project_name,
    column_name: row.column_name,
    swimlane_name: row.swimlane_name,
    category_name: row.category_name,
    owner_username: owner.username,
    owner_name: owner.name,
    creator_username: creator.username,
    creator_name: creator.name,
    nb_comments: row.nb_comments,
    nb_subtasks: row.nb_subtasks,
    nb_completed_subtasks: row.nb_completed_subtasks,
    time_estimated: row.time_estimated,
    time_spent: row.time_spent,
  };
}

/**
 * Enrich a page of `searchTasks` rows (names already joined): one batch with
 * `getTaskTags` per task and `getProjectUsers` for projects with an unknown creator.
 *
 * @param page - The rows to return, in output order.
 * @param all  - Every row of the result (the page included): their assignees
 *               identify creators without a call.
 */
export async function enrichTaskRows(
  handler: KanboardHandler,
  page: readonly TaskRow[],
  all: readonly TaskRow[] = page,
): Promise<TaskView[]> {
  if (page.length === 0) return [];
  const known = knownPeople(all);
  const batch = await readBatchBounded(handler, {
    taskTags: unique(page.map((t) => t.id)),
    projectUsers: projectsNeedingUsers(page, new Set(known.keys())),
  });
  return page.map((row) => toView(row, row.url, batch.taskTags.get(row.id) ?? [], known, batch.projectUsers));
}

/**
 * Enrich tasks known by id: one batch with `searchTasks(project_id, "id:...")`
 * per project and per {@link SEARCH_IDS_PER_QUERY} ids, `getTaskTags` per task,
 * `getProjectUsers` for projects with a creator who is not an assignee of the
 * page, and (options) the comments and subtasks; split into batches of at most
 * {@link BATCH_MAX_ITEMS} items. Kanboard's own url is kept when the ref has one.
 *
 * @throws {KanboardApiError} when the search does not return a task of the page.
 */
/**
 * The id search of the enrichment did not return a task of the page: it was
 * deleted or moved meanwhile, or the caller cannot read its project.
 */
export class TaskNotReturnedError extends KanboardApiError {
  public override readonly name: string = "TaskNotReturnedError";

  public constructor(taskId: number, projectId: number) {
    super("searchTasks", `searchTasks did not return task ${String(taskId)} of project ${String(projectId)}`);
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export async function enrichTaskRefs(
  handler: KanboardHandler,
  refs: readonly TaskRef[],
  opts: EnrichOptions = {},
): Promise<EnrichedTasks> {
  if (refs.length === 0) return { tasks: [], comments: new Map(), subtasks: new Map() };

  const idsByProject = new Map<number, Set<number>>();
  for (const ref of refs) {
    const ids = idsByProject.get(ref.project_id) ?? new Set<number>();
    ids.add(ref.id);
    idsByProject.set(ref.project_id, ids);
  }
  const taskIds = unique(refs.map((r) => r.id));
  const ownerIds = new Set(refs.flatMap((r) => (r.owner_id === null ? [] : [r.owner_id])));

  const request: ReadBatchRequest = {
    searches: [...idsByProject].flatMap(([projectId, ids]) =>
      chunks([...ids], SEARCH_IDS_PER_QUERY).map((chunk) => ({
        project_id: projectId,
        query: chunk.map((id) => `id:${String(id)}`).join(" "),
      })),
    ),
    taskTags: taskIds,
    projectUsers: projectsNeedingUsers(refs, ownerIds),
    ...(opts.comments === true ? { comments: taskIds } : {}),
    ...(opts.subtasks === true ? { subtasks: taskIds } : {}),
  };
  const batch = await readBatchBounded(handler, request);

  const rows = new Map<number, TaskRow>();
  for (const found of batch.searches) {
    for (const row of found) rows.set(row.id, row);
  }
  const known = knownPeople(rows.values());

  const tasks = refs.map((ref) => {
    const row = rows.get(ref.id);
    if (row === undefined) {
      throw new TaskNotReturnedError(ref.id, ref.project_id);
    }
    return toView(row, ref.url ?? row.url, batch.taskTags.get(ref.id) ?? [], known, batch.projectUsers);
  });

  return { tasks, comments: batch.comments, subtasks: batch.subtasks };
}

/** Sort tasks by id, ascending: the stable order every task list pages over. */
export function byTaskId<T extends { id: number }>(a: T, b: T): number {
  return a.id - b.id;
}
