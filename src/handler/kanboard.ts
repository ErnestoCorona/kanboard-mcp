/**
 * Typed Kanboard JSON-RPC method layer.
 *
 * This class wraps `ApiClient` with one method per Kanboard JSON-RPC procedure.
 * It is the ONLY place that understands Kanboard's `null` / `false` / `true`
 * result semantics — api-client is transport-agnostic.
 *
 * Three private decoder shapes:
 * - `#decodeGetSingle` — null → NotFoundError; Zod fail → ResponseSchemaError
 *   (UPSTREAM_ERROR: Kanboard's answer is wrong, not the caller's input).
 *   `false` for a project looked up by identifier or name is Kanboard's "not
 *   found or not accessible" → ProjectUnavailableError (NOT_FOUND).
 * - `#decodeGetList`   — false → KanboardApiError; parse each item, drop malformed.
 * - `#decodeMutation`  — false → KanboardApiError; integer → number; true → undefined.
 *
 * URLs (spec S20): task and project URLs leave this class absolute — Kanboard's
 * own value when it is an absolute http(s) URL, otherwise built from the
 * configured KANBOARD_URL (`ApiClient.baseUrl`).
 *
 * `readBatch` reads several things in ONE JSON-RPC batch (one HTTP round trip),
 * each answer decoded exactly like its single-call method.
 *
 * `getMe()` cache: kicked off eagerly in the ctor (eager-but-non-fatal).
 * A failure is not kept: the next `getMe()` asks again. Only refused
 * credentials (401) are, and surface whenever `getMe()` is awaited.
 */

import type { Logger } from "pino";
import type { ZodTypeAny, ZodError, ZodIssue } from "zod";
import {
  KanboardApiError,
  EntityUnavailableError,
  NotFoundError,
  ProjectUnavailableError,
  ResponseSchemaError,
  ValidationError,
  AuthError,
  TimeoutError,
  RateLimitedError,
  type LenientEntity,
} from "../shared/errors.js";
import type {
  Project,
  ProjectUrl,
  Task,
  TaskRow,
  TaskComment,
  OverdueTaskRow,
  Subtask,
  Column,
  Category,
  Tag,
  Swimlane,
  User,
  ProjectMember,
  BatchCall,
  BatchResult,
  BatchCreateTasksItem,
  BatchCreateTasksResult,
  DateInput,
} from "../shared/types.js";
import { BATCH_TASK_CAP } from "../shared/constants.js";
import {
  ProjectSchema,
  TaskSchema,
  TaskRowSchema,
  OverdueTaskRowSchema,
  TaskCommentSchema,
  SubtaskSchema,
  ColumnSchema,
  CategorySchema,
  TagSchema,
  SwimlaneSchema,
  UserSchema,
  kanboardDateFormatter,
  parseDate,
} from "../schemas/index.js";
import { createLogger } from "../shared/logger.js";
import type { ApiClient } from "./api-client.js";

// ---------------------------------------------------------------------------
// Public API types
// ---------------------------------------------------------------------------

export interface KanboardHandlerOptions {
  apiClient: ApiClient;
  logger?: Logger;
  /**
   * Fire the `getMe` call in the constructor (default `true`: the stdio
   * contract below). `false`: the call is made by the first `getMe()` instead,
   * so building a handler makes no network call. The HTTP transport builds one
   * handler per request, and `initialize` / `tools/list` must not reach Kanboard.
   */
  eagerGetMe?: boolean;
}

// ─── Input types (not Zod — those live in the tools layer) ────────────────

export interface CreateTaskInput {
  title: string;
  project_id: number;
  description?: string | undefined;
  color_id?: string | undefined;
  column_id?: number | undefined;
  owner_id?: number | undefined;
  creator_id?: number | undefined;
  date_due?: DateInput | undefined;
  category_id?: number | undefined;
  score?: number | undefined;
  swimlane_id?: number | undefined;
  priority?: number | undefined;
  reference?: string | undefined;
  tags?: string[] | undefined;
  date_started?: DateInput | undefined;
}

export interface UpdateTaskInput {
  /**
   * Task id to update.
   *
   * Renamed from legacy `id` in v0.3.0 for naming uniformity. The handler
   * remaps this to the wire-level `id` Kanboard's JSON-RPC `updateTask`
   * method expects.
   */
  task_id: number;
  title?: string | undefined;
  description?: string | undefined;
  color_id?: string | undefined;
  owner_id?: number | undefined;
  creator_id?: number | undefined;
  /** `null` clears the date. */
  date_due?: DateInput | undefined;
  category_id?: number | undefined;
  score?: number | undefined;
  priority?: number | undefined;
  reference?: string | undefined;
  tags?: string[] | undefined;
  /** `null` clears the date. */
  date_started?: DateInput | undefined;
}

// ─── readBatch ─────────────────────────────────────────────────────────────

/**
 * What {@link KanboardHandler.readBatch} reads, all in one JSON-RPC batch.
 * Every entry is one batch item.
 *
 * Order of the items (Kanboard runs a batch in order): searches, overdue,
 * taskTags, projectUsers, comments, subtasks, tasks. With `searchesLast` the
 * searches come after subtasks; `tasks` are always last. The order is what
 * delegated mode relies on: a lookup of a task that ran AFTER the task's data
 * was read decides whether that data is released.
 */
export interface ReadBatchRequest {
  /** `searchTasks(project_id, query)` — results aligned with this array. */
  searches?: readonly { project_id: number; query: string }[];
  /** Send the searches after everything that is read by task id (default: first). */
  searchesLast?: boolean;
  /** `getOverdueTasksByProject(project_id)` per project id. */
  overdue?: readonly number[];
  /** `getTask(task_id)` per task id: always the last items of the batch. */
  tasks?: readonly number[];
  /** `getTaskTags(task_id)` per task id. */
  taskTags?: readonly number[];
  /** `getProjectUsers(project_id)` per project id. */
  projectUsers?: readonly number[];
  /** `getAllComments(task_id)` per task id. */
  comments?: readonly number[];
  /** `getAllSubtasks(task_id)` per task id. */
  subtasks?: readonly number[];
}

/** The lists of a {@link ReadBatchRequest} an item can belong to. */
export type ReadBatchList = "searches" | "overdue" | "taskTags" | "projectUsers" | "comments" | "subtasks" | "tasks";

/** One item of a {@link KanboardHandler.readBatch} that failed. */
export interface ReadBatchFailure {
  /** The list of the request the item belongs to. */
  list: ReadBatchList;
  /** For `searches` the index in `request.searches`; otherwise the task or project id of the item. */
  key: number;
  /**
   * Why: Kanboard's error for the item (401/403 as an `AuthError`), the error
   * its answer was decoded with (null for a task: `NotFoundError`; a row the
   * schema refuses: `ResponseSchemaError`; `false`: `KanboardApiError`), or no
   * answer at all.
   */
  error: unknown;
}

/**
 * What a {@link KanboardHandler.readBatch} that failed had read nevertheless:
 * the answer of every item that succeeded, decoded, and every item that did
 * not, in the order of the batch. An item that failed has no entry in its map
 * (and a failed search no entry in `searches`): nothing stands in for it.
 */
export interface ReadBatchOutcome {
  result: ReadBatchResult;
  failures: readonly ReadBatchFailure[];
}

/** Outcomes of failed `readBatch` calls, by the error each threw. */
const READ_BATCH_OUTCOMES = new WeakMap<object, ReadBatchOutcome>();

/**
 * What the `readBatch` that threw `err` had read: see {@link ReadBatchOutcome}.
 * `undefined` for any other error, among them one of the batch as a whole
 * (HTTP 403, an answer that was too large, a timeout): no item was read then.
 *
 * For delegated mode, which decides per item what it may release (a read by
 * task id only once the lookup after it placed the task). Everybody else gets
 * the error a failed batch always threw: the first failed item's.
 */
export function readBatchOutcome(err: unknown): ReadBatchOutcome | undefined {
  return typeof err === "object" && err !== null ? READ_BATCH_OUTCOMES.get(err) : undefined;
}

/** Decoded answers of {@link KanboardHandler.readBatch}. */
export interface ReadBatchResult {
  /** One row list per `request.searches` entry, same order. */
  searches: TaskRow[][];
  taskTags: Map<number, string[]>;
  projectUsers: Map<number, ProjectMember[]>;
  comments: Map<number, TaskComment[]>;
  subtasks: Map<number, Subtask[]>;
  /** Overdue rows per project id; present only when `request.overdue` was given. */
  overdue?: Map<number, OverdueTaskRow[]>;
  /** Tasks per id; present only when `request.tasks` was given. */
  tasks?: Map<number, Task>;
}

// ─── MyDashboard shape (composed from getMyDashboard) ─────────────────────

export interface MyDashboard {
  projects: Project[];
  tasks: Task[];
  subtasks: Subtask[];
}

// ─── Application version ───────────────────────────────────────────────────

// ---------------------------------------------------------------------------
// Private decoder helpers
// ---------------------------------------------------------------------------

/** A positive integer, given as a number or as a string of digits; anything else is not an id. */
function lenientId(value: unknown): number | undefined {
  const id = typeof value === "number" ? value : typeof value === "string" && /^[0-9]+$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

/**
 * What can be read of an answer its schema refused: `id` and `project_id`,
 * each only when it is a positive integer or a string of digits. `undefined`
 * when the answer is not an object or carries neither.
 */
function lenientEntity(raw: unknown): LenientEntity | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const row = raw as Record<string, unknown>;
  const id = lenientId(row["id"]);
  const projectId = lenientId(row["project_id"]);
  if (id === undefined && projectId === undefined) return undefined;
  return { ...(id === undefined ? {} : { id }), ...(projectId === undefined ? {} : { project_id: projectId }) };
}

/**
 * Decode a single-entity getter response.
 * - null → NotFoundError
 * - Zod fail → ResponseSchemaError (UPSTREAM_ERROR): Kanboard's answer does not
 *   match the contract. VALIDATION_ERROR is reserved for the caller's input.
 *   The error carries what could be read of the answer ({@link lenientEntity}).
 *   For `false` it is an EntityUnavailableError: same result, own class.
 * - success → typed entity
 */
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
function decodeGetSingle<T>(method: string, raw: unknown, schema: ZodTypeAny, logger: Logger): T {
  if (raw === null || raw === undefined) {
    throw new NotFoundError(method, `${method}: entity not found`);
  }

  const result = schema.safeParse(raw) as { success: true; data: T } | { success: false; error: ZodError };
  if (!result.success) {
    const msg = result.error.issues.map((i: ZodIssue) => i.message).join("; ");
    logger.warn({ method, error: msg }, "decodeGetSingle: Zod parse failed");
    const message = `${method}: response schema mismatch — ${msg}`;
    // `false` is Kanboard saying no rather than a malformed entity: the same tool result as any other
    // mismatch, but a class of its own (see EntityUnavailableError).
    if (raw === false) throw new EntityUnavailableError(method, message);
    throw new ResponseSchemaError(method, message, lenientEntity(raw));
  }

  return result.data;
}

/**
 * Most items one decode logs one by one when it drops them. A malformed
 * answer can hold millions of items (finding D of the T16 check): the rest
 * are counted in one more line.
 */
export const MAX_DROPPED_ITEM_WARNINGS = 5;

/**
 * Count the items one decode drops; the first {@link MAX_DROPPED_ITEM_WARNINGS}
 * are logged one by one (`warn` is called only for them), and `done` logs one
 * line with how many were dropped in all when there were more.
 */
function droppedItems(
  logger: Logger,
  method: string,
  summary: string,
): { drop: (warn: () => void) => void; done: () => void } {
  let dropped = 0;
  return {
    drop: (warn) => {
      dropped++;
      if (dropped <= MAX_DROPPED_ITEM_WARNINGS) warn();
    },
    done: () => {
      if (dropped > MAX_DROPPED_ITEM_WARNINGS) {
        logger.warn({ method, dropped, logged: MAX_DROPPED_ITEM_WARNINGS }, summary);
      }
    },
  };
}

/**
 * Decode a list getter response.
 * - false → KanboardApiError (server-side list failure)
 * - array → parse each item; drop malformed, log warn (a bounded number of
 *   lines: {@link MAX_DROPPED_ITEM_WARNINGS})
 * - empty array → return []
 */
function decodeGetList<T>(method: string, raw: unknown, schema: ZodTypeAny, logger: Logger): T[] {
  if (raw === false) {
    throw new KanboardApiError(method, `${method} failed (Kanboard returned false)`);
  }

  if (!Array.isArray(raw)) {
    throw new KanboardApiError(method, `${method}: expected array, got ${typeof raw}`);
  }

  const items: T[] = [];
  const dropped = droppedItems(logger, method, "decodeGetList: more malformed items were dropped than are logged one by one");
  for (let i = 0; i < raw.length; i++) {
    const result = schema.safeParse(raw[i]) as { success: true; data: T } | { success: false; error: ZodError };
    if (result.success) {
      items.push(result.data);
    } else {
      dropped.drop(() => {
        const msg = result.error.issues.map((issue: ZodIssue) => issue.message).join("; ");
        logger.warn({ method, index: i, error: msg }, "decodeGetList: dropping malformed item");
      });
    }
  }
  dropped.done();

  return items;
}

/**
 * Decode `getProjectUsers`: Kanboard returns a sparse `{ user_id: name }` dict
 * (the value is the display name: full name, or the username without one).
 * Malformed keys / values are dropped with a warning; sorted by user_id.
 */
function decodeProjectUsers(projectId: number, raw: unknown, logger: Logger): ProjectMember[] {
  if (raw === false || raw === null || raw === undefined) {
    throw new KanboardApiError(
      "getProjectUsers",
      `getProjectUsers failed for project ${String(projectId)}`,
    );
  }

  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new KanboardApiError(
      "getProjectUsers",
      `getProjectUsers: expected dict, got ${Array.isArray(raw) ? "array" : typeof raw}`,
    );
  }

  const dict = raw as Record<string, unknown>;
  const members: ProjectMember[] = [];
  const dropped = droppedItems(
    logger,
    "getProjectUsers",
    "getProjectUsers: more malformed entries were dropped than are logged one by one",
  );
  for (const [key, value] of Object.entries(dict)) {
    const userId = Number(key);
    if (!Number.isFinite(userId) || userId <= 0) {
      dropped.drop(() => {
        logger.warn(
          { method: "getProjectUsers", projectId, key },
          "getProjectUsers: dropping malformed user_id key",
        );
      });
      continue;
    }
    if (typeof value !== "string") {
      dropped.drop(() => {
        logger.warn(
          { method: "getProjectUsers", projectId, key, valueType: typeof value },
          "getProjectUsers: dropping non-string username",
        );
      });
      continue;
    }
    members.push({ user_id: userId, username: value });
  }
  dropped.done();

  members.sort((a, b) => a.user_id - b.user_id);
  return members;
}

/**
 * Decode `getTaskTags`: Kanboard returns `{ tag_id: name }` (`{}` without tags;
 * `[]` is accepted too). Returns the names in Kanboard's order; non-string
 * names are dropped with a warning.
 * - false / null / a scalar → KanboardApiError
 */
function decodeTaskTags(taskId: number, raw: unknown, logger: Logger): string[] {
  if (raw === false) {
    throw new KanboardApiError("getTaskTags", "getTaskTags failed (Kanboard returned false)");
  }
  if (raw === null || typeof raw !== "object") {
    throw new KanboardApiError(
      "getTaskTags",
      `getTaskTags: expected {tag_id: name}, got ${raw === null ? "null" : typeof raw}`,
    );
  }
  const values: unknown[] = Array.isArray(raw) ? raw : Object.values(raw);
  const names: string[] = [];
  const dropped = droppedItems(logger, "getTaskTags", "getTaskTags: more non-string tags were dropped than are logged one by one");
  for (const value of values) {
    if (typeof value === "string") {
      names.push(value);
    } else {
      dropped.drop(() => {
        logger.warn({ method: "getTaskTags", taskId, valueType: typeof value }, "getTaskTags: dropping non-string tag");
      });
    }
  }
  dropped.done();
  return names;
}

/** The error a failed batch item becomes: 401/403 → AuthError, else KanboardApiError. */
function batchItemError(method: string, error: { code: number; message: string }): KanboardApiError {
  if (error.code === 401 || error.code === 403) {
    return new AuthError(method, error.message, { code: error.code });
  }
  return new KanboardApiError(method, error.message, { code: error.code });
}

// ─── Dates ─────────────────────────────────────────────────────────────────

/** A date of a tool input as {@link parseDate} read it. */
type ParsedDate = ReturnType<typeof parseDate>;

/** The dates of one task. */
type TaskDates = Record<"date_due" | "date_started", ParsedDate>;

/** The dates of one project. */
type ProjectDates = Record<"start_date" | "end_date", ParsedDate>;

/** The timezone the user sees dates in, and how an instant is written in it. */
interface DateZone {
  timeZone: string;
  format: (epochSeconds: number) => string;
}

/** Whether one of `dates` is a date to store, not one that is left out or cleared. */
function hasDate(dates: readonly TaskDates[]): boolean {
  return dates.some((d) => (d.date_due ?? d.date_started ?? null) !== null);
}

/** @throws {ValidationError} for a date that cannot be read. */
function parseTaskDates(input: { date_due?: DateInput | undefined; date_started?: DateInput | undefined }): TaskDates {
  return {
    date_due: parseDate(input.date_due, "date_due"),
    date_started: parseDate(input.date_started, "date_started"),
  };
}

/** @throws {ValidationError} for a date that cannot be read. */
function parseProjectDates(input: { start_date?: DateInput | undefined; end_date?: DateInput | undefined }): ProjectDates {
  return {
    start_date: parseDate(input.start_date, "start_date"),
    end_date: parseDate(input.end_date, "end_date"),
  };
}

/**
 * A date as Kanboard's wall clock, `YYYY-MM-DD HH:MM`; `undefined` leaves the
 * field out. `noDate` stands for `null`: `""` clears the field in an update.
 */
function dateParam(date: ParsedDate, zone: DateZone | undefined, noDate?: ""): string | undefined {
  return typeof date === "number" ? zone?.format(date) : date === null ? noDate : date;
}

/** The dates of a task as Kanboard's API takes them, see {@link dateParam}. */
function taskDateParams(
  dates: TaskDates,
  zone: DateZone | undefined,
  noDate?: "",
): Record<keyof TaskDates, string | undefined> {
  return {
    date_due: dateParam(dates.date_due, zone, noDate),
    date_started: dateParam(dates.date_started, zone, noDate),
  };
}

/** The dates of a project as Kanboard's API takes them: the days of {@link dateParam}, without the time. */
function projectDateParams(
  dates: ProjectDates,
  zone: DateZone | undefined,
  noDate?: "",
): Record<keyof ProjectDates, string | undefined> {
  const day = (date: ParsedDate): string | undefined => dateParam(date, zone, noDate)?.split(" ")[0];
  return { start_date: day(dates.start_date), end_date: day(dates.end_date) };
}

/** The error of a write that went through although its dates may be off; `failed` is what did not go through. */
function taskDatesMayBeOff(method: string, written: string, failed: BatchCreateTasksResult["failed"] = []): KanboardApiError {
  return new KanboardApiError(
    method,
    `${written}, but Kanboard did not confirm the timezone the dates were converted to, so a date may be off. ` +
      "Do not repeat the call: read what was written with get_task, and correct a wrong date with update_task." +
      (failed.length > 0 ? ` Failed: ${describeFailures(failed)}.` : ""),
  );
}

// Together with the ids of the tasks that were written, this ordinarily stays below the 4 096 characters at which the
// HTTP transport cuts an error text; titles that need much escaping can exceed it, and then the end is cut.
const MAX_FAILURES_NAMED = 20;
const MAX_FAILURE_TITLE = 50;
const MAX_FAILURE_MESSAGE = 80;

/** The first `max` characters of `text`, and `…` when there are more. */
function shortened(text: string, max: number): string {
  const characters = Array.from(text); // whole characters, not halves of a surrogate pair
  return characters.length > max ? `${characters.slice(0, max).join("")}…` : text;
}

/** `index 1 "Title": message; …`: the first {@link MAX_FAILURES_NAMED} failures, and how many more there are. */
function describeFailures(failed: BatchCreateTasksResult["failed"]): string {
  const named = failed
    .slice(0, MAX_FAILURES_NAMED)
    .map(
      ({ index, title, error }) =>
        `index ${String(index)} ${JSON.stringify(shortened(title, MAX_FAILURE_TITLE))}: ${shortened(error.message, MAX_FAILURE_MESSAGE)}`,
    );
  const more = failed.length - named.length;
  return [...named, ...(more > 0 ? [`and ${String(more)} more`] : [])].join("; ");
}

/**
 * `err` of a batch, as the error of `method`: the API client names the first
 * item of a batch, which for a write with a date is `getTimezone`.
 */
function asErrorOf(method: string, err: unknown): unknown {
  if (!KanboardApiError.is(err)) return err;
  const { message } = err;
  const opts = {
    cause: err.cause,
    ...(err.code === undefined ? {} : { code: err.code }),
    ...(err.retryAfter === undefined ? {} : { retryAfter: err.retryAfter }),
  };
  if (RateLimitedError.is(err)) return new RateLimitedError(method, message, err.reason);
  if (TimeoutError.is(err)) return new TimeoutError(method, message, opts);
  if (AuthError.is(err)) return new AuthError(method, message, opts);
  return new KanboardApiError(method, message, opts);
}

const ABSOLUTE_HTTP_URL = /^https?:\/\//i;

/** Kanboard's task URL when absolute, else the task view built from `base`. */
function absoluteTaskUrl(base: string, url: string, taskId: number, projectId: number): string {
  if (ABSOLUTE_HTTP_URL.test(url)) return url;
  return `${base}/?controller=TaskViewController&action=show&task_id=${String(taskId)}&project_id=${String(projectId)}`;
}

/** Kanboard's board / list URLs when absolute, else built from `base`. */
function absoluteProjectUrl(base: string, url: ProjectUrl, projectId: number): ProjectUrl {
  const id = String(projectId);
  return {
    board: ABSOLUTE_HTTP_URL.test(url.board)
      ? url.board
      : `${base}/?controller=BoardViewController&action=show&project_id=${id}`,
    list: ABSOLUTE_HTTP_URL.test(url.list)
      ? url.list
      : `${base}/?controller=TaskListController&action=show&project_id=${id}`,
  };
}

/**
 * Decode a mutation response.
 * - false → KanboardApiError
 * - 0 → KanboardApiError: Kanboard answers it for a row it did not store,
 *   e.g. a task in a column that does not exist
 * - another number → returned as-is (e.g. new entity id)
 * - true → undefined (void success)
 */
function decodeMutation(method: string, raw: unknown): number | undefined {
  if (raw === false) {
    throw new KanboardApiError(
      method,
      `${method} failed (Kanboard returned false — pre-validate inputs)`,
    );
  }

  if (raw === 0) {
    throw new KanboardApiError(method, `${method} failed (Kanboard returned 0: nothing was created)`);
  }

  if (typeof raw === "number") {
    return raw;
  }

  if (raw === true) {
    return undefined;
  }

  // Kanboard sometimes returns a numeric string for create* methods
  if (typeof raw === "string") {
    const n = Number(raw);
    if (!isNaN(n) && n > 0) return n;
  }

  throw new KanboardApiError(method, `${method}: unexpected mutation result: ${JSON.stringify(raw)}`);
}

// ---------------------------------------------------------------------------
// KanboardHandler
// ---------------------------------------------------------------------------

/**
 * Typed Kanboard JSON-RPC client.
 *
 * @example
 * ```ts
 * const handler = new KanboardHandler({ apiClient });
 * const projects = await handler.getMyProjects();
 * ```
 */
export class KanboardHandler {
  readonly #apiClient: ApiClient;
  readonly #logger: Logger;

  /**
   * Promise for the getMe() call initiated in the ctor (or, with
   * `eagerGetMe: false`, by the first `getMe()`); `undefined` until then and
   * after a failure, see {@link KanboardHandler.#startGetMe}.
   */
  #getMePromise: Promise<User> | undefined;

  public constructor(opts: KanboardHandlerOptions) {
    this.#apiClient = opts.apiClient;
    this.#logger = opts.logger ?? createLogger();
    // Kick off getMe eagerly — non-fatal at ctor time.
    if (opts.eagerGetMe !== false) void this.#startGetMe();
  }

  /**
   * Fire the getMe RPC and keep its promise for every later `getMe()`, unless it
   * fails for a reason that can pass. A 401 cannot: the credentials are those of
   * the process, and Kanboard counts every try as a failed login.
   */
  #startGetMe(): Promise<User> {
    const promise = this.#initGetMe();
    this.#getMePromise = promise;
    // Guard the eager promise so a NEVER-awaited rejection can't crash the
    // process. Node ≥15 terminates on an unhandled rejection by default. The
    // failure is still surfaced to whoever awaits `getMe()` (and attaches its
    // own handler), but a registry that only runs
    // `initialize` + `tools/list` — e.g. Glama's Docker introspection with
    // unreachable placeholder credentials — never awaits it. Without this no-op
    // handler that background rejection is "unhandled" and kills the server
    // mid-introspect, which is exactly the "eager-but-non-fatal" contract above.
    void promise.catch((err: unknown) => {
      const refused = AuthError.is(err) && err.code === 401;
      if (!refused && this.#getMePromise === promise) this.#getMePromise = undefined;
    });
    return promise;
  }

  // ─── getMe cache ──────────────────────────────────────────────────────────

  /**
   * Private async method that fires the getMe RPC and caches the User.
   * A failure is an AuthError.
   */
  async #initGetMe(): Promise<User> {
    try {
      const raw = await this.#apiClient.call("getMe", undefined);
      const parsed = UserSchema.safeParse(raw);
      if (!parsed.success) {
        // Kanboard's answer is malformed: UPSTREAM_ERROR (via the cause), not AUTH_FAILED.
        throw new KanboardApiError(
          "getMe",
          `getMe: response schema mismatch — ${parsed.error.issues.map((i) => i.message).join("; ")}`,
        );
      }
      return parsed.data;
    } catch (err) {
      // Wrap as AuthError so callers get a clear error type.
      if (err instanceof AuthError) throw err;
      const wrapped = new AuthError(
        "getMe",
        `getMe() failed: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
      throw wrapped;
    }
  }

  /**
   * Returns the cached User, from the `getMe` call initiated at construction or,
   * when that failed, from a new one.
   *
   * In `app` mode this resolves to the `jsonrpc` system user — comments authored
   * via `createComment` will show that user as author. Use `personal` mode for
   * human-attributed comments.
   *
   * @throws {AuthError} when the getMe call fails (wrong token, etc.)
   */
  public getMe(): Promise<User> {
    return this.#getMePromise ?? this.#startGetMe();
  }

  /**
   * Convenience: returns only the numeric `id` of the current user.
   * @throws {AuthError} when getMe() fails.
   */
  public async getMeId(): Promise<number> {
    const user = await this.getMe();
    return user.id;
  }

  // ─── Absolute URLs (S20) ──────────────────────────────────────────────────

  #withTaskUrl<T extends Task>(task: T): T {
    return { ...task, url: absoluteTaskUrl(this.#apiClient.baseUrl, task.url, task.id, task.project_id) };
  }

  #withProjectUrl(project: Project): Project {
    return { ...project, url: absoluteProjectUrl(this.#apiClient.baseUrl, project.url, project.id) };
  }

  /**
   * Decode `getProjectByName` / `getProjectByIdentifier`. Kanboard answers
   * `false` both for a project that does not exist and for one the caller may
   * not access: one NOT_FOUND for both ({@link ProjectUnavailableError}).
   */
  #decodeProjectLookup(method: string, raw: unknown): Project {
    if (raw === false) throw new ProjectUnavailableError(method);
    return this.#withProjectUrl(decodeGetSingle<Project>(method, raw, ProjectSchema, this.#logger));
  }

  #decodeTaskRows(raw: unknown): TaskRow[] {
    return decodeGetList<TaskRow>("searchTasks", raw, TaskRowSchema, this.#logger).map((row) =>
      this.#withTaskUrl(row),
    );
  }

  // ─── Health ───────────────────────────────────────────────────────────────

  /**
   * Returns the Kanboard server application version string.
   */
  public async getVersion(): Promise<string> {
    const raw = await this.#apiClient.call<unknown>("getVersion", undefined);

    this.#logger.debug({ method: "getVersion" }, "getVersion OK");

    if (typeof raw === "string") return raw;
    if (typeof raw === "object" && raw !== null) {
      const obj = raw as Record<string, unknown>;
      if (typeof obj["application_version"] === "string") return obj["application_version"];
    }
    // Fallback: coerce to string for unknown shapes
    return JSON.stringify(raw);
  }

  // ─── Projects ─────────────────────────────────────────────────────────────

  /** Returns the projects where the calling user is a member. */
  public async getMyProjects(): Promise<Project[]> {
    const raw = await this.#apiClient.call("getMyProjects", undefined);
    this.#logger.debug({ method: "getMyProjects" }, "getMyProjects OK");
    return decodeGetList<Project>("getMyProjects", raw, ProjectSchema, this.#logger).map((p) =>
      this.#withProjectUrl(p),
    );
  }

  /**
   * Returns a project by numeric id.
   * @throws {NotFoundError} when the project does not exist.
   */
  public async getProjectById(projectId: number): Promise<Project> {
    const raw = await this.#apiClient.call("getProjectById", { project_id: projectId });
    this.#logger.debug({ method: "getProjectById" }, "getProjectById OK");
    return this.#withProjectUrl(decodeGetSingle<Project>("getProjectById", raw, ProjectSchema, this.#logger));
  }

  /**
   * Returns a project by name.
   * @throws {ProjectUnavailableError} when Kanboard answers `false`: no such
   *   project, or none the caller may access (NOT_FOUND).
   * @throws {NotFoundError} when Kanboard answers `null`.
   */
  public async getProjectByName(name: string): Promise<Project> {
    const raw = await this.#apiClient.call("getProjectByName", { name });
    this.#logger.debug({ method: "getProjectByName" }, "getProjectByName OK");
    return this.#decodeProjectLookup("getProjectByName", raw);
  }

  /**
   * Returns a project by its short identifier (e.g. "PRJ").
   * @throws {ProjectUnavailableError} when Kanboard answers `false`: no such
   *   project, or none the caller may access (NOT_FOUND).
   * @throws {NotFoundError} when Kanboard answers `null`.
   */
  public async getProjectByIdentifier(identifier: string): Promise<Project> {
    const raw = await this.#apiClient.call("getProjectByIdentifier", { identifier });
    this.#logger.debug({ method: "getProjectByIdentifier" }, "getProjectByIdentifier OK");
    return this.#decodeProjectLookup("getProjectByIdentifier", raw);
  }

  /**
   * Creates a new project. A date that is `null` is left out.
   * @returns The numeric `project_id` of the new project.
   * @throws {ValidationError} for a date that cannot be read.
   * @throws {KanboardApiError} when Kanboard returns false.
   */
  public async createProject(input: {
    name: string;
    description?: string | undefined;
    identifier?: string | undefined;
    owner_id?: number | undefined;
    start_date?: DateInput | undefined;
    end_date?: DateInput | undefined;
    email?: string | undefined;
  }): Promise<number> {
    const dates = parseProjectDates(input);
    const zone = await this.#dateZone(Object.values(dates));
    const raw = await this.#apiClient.call("createProject", { ...input, ...projectDateParams(dates, zone) });
    this.#logger.debug({ method: "createProject" }, "createProject OK");
    const id = decodeMutation("createProject", raw);
    if (id === undefined) {
      throw new KanboardApiError("createProject", "createProject returned true but expected a project_id");
    }
    return id;
  }

  /**
   * Updates an existing project (partial update). A date that is `null` is cleared.
   * @throws {ValidationError} for a date that cannot be read.
   * @throws {KanboardApiError} when Kanboard returns false.
   */
  public async updateProject(input: {
    project_id: number;
    name?: string | undefined;
    description?: string | undefined;
    identifier?: string | undefined;
    owner_id?: number | undefined;
    start_date?: DateInput | undefined;
    end_date?: DateInput | undefined;
    email?: string | undefined;
  }): Promise<void> {
    const dates = parseProjectDates(input);
    const zone = await this.#dateZone(Object.values(dates));
    const raw = await this.#apiClient.call("updateProject", { ...input, ...projectDateParams(dates, zone, "") });
    this.#logger.debug({ method: "updateProject" }, "updateProject OK");
    decodeMutation("updateProject", raw);
  }

  /**
   * Adds a user to a project with the given role.
   * @throws {KanboardApiError} when Kanboard returns false.
   */
  public async addProjectUser(input: {
    project_id: number;
    user_id: number;
    role?: "project-manager" | "project-member" | "project-viewer" | undefined;
  }): Promise<void> {
    const params = {
      project_id: input.project_id,
      user_id: input.user_id,
      role: input.role ?? "project-member",
    };
    const raw = await this.#apiClient.call("addProjectUser", params);
    this.#logger.debug({ method: "addProjectUser" }, "addProjectUser OK");
    decodeMutation("addProjectUser", raw);
  }

  // ─── Tasks ────────────────────────────────────────────────────────────────

  /**
   * Returns all tasks for a project, optionally filtered by status.
   * @param input.status_id 1 = active (default), 0 = inactive/closed.
   */
  public async getAllTasks(input: { project_id: number; status_id?: 0 | 1 | undefined }): Promise<Task[]> {
    const params = { project_id: input.project_id, status_id: input.status_id ?? 1 };
    const raw = await this.#apiClient.call("getAllTasks", params);
    this.#logger.debug({ method: "getAllTasks" }, "getAllTasks OK");
    return decodeGetList<Task>("getAllTasks", raw, TaskSchema, this.#logger).map((t) => this.#withTaskUrl(t));
  }

  /**
   * Returns a single task by id.
   * @throws {NotFoundError} when the task does not exist.
   */
  public async getTask(taskId: number): Promise<Task> {
    const raw = await this.#apiClient.call("getTask", { task_id: taskId });
    this.#logger.debug({ method: "getTask" }, "getTask OK");
    return this.#withTaskUrl(decodeGetSingle<Task>("getTask", raw, TaskSchema, this.#logger));
  }

  // Kanboard takes the dates of a task as wall-clock strings, and reads them in PHP's current timezone. For the
  // first call of a request that is the application's timezone (it is set before the user is known), for every later
  // item of a batch the one `getTimezone` answers: the user's own, else the application's. That is the timezone the
  // user sees in Kanboard, so every write with a date goes in a batch that starts with `getTimezone`. A date without
  // an offset is passed on as it is; only for an instant the timezone must be known before, to write it as such a string.
  // The dates of a project are days that Kanboard stores as text, in no timezone: they need the timezone for an instant
  // too, but no batch.

  /**
   * The timezone to write the instants among `dates` in; `undefined` when there is none, and then nothing is asked.
   * @throws {KanboardApiError} when Kanboard's answer is no timezone. Nothing has been written then.
   */
  async #dateZone(dates: readonly ParsedDate[]): Promise<DateZone | undefined> {
    if (!dates.some((date) => typeof date === "number")) return undefined;
    const timeZone = await this.#apiClient.call<unknown>("getTimezone", undefined);
    try {
      if (typeof timeZone === "string" && timeZone !== "") return { timeZone, format: kanboardDateFormatter(timeZone) };
    } catch {
      // unknown to Intl: refused below
    }
    throw new KanboardApiError(
      "getTimezone",
      `Kanboard's timezone is not usable (${JSON.stringify(timeZone)}), so the date cannot be converted; nothing was written. ` +
        "Pass the date without Z or offset to have it read as Kanboard's local time.",
    );
  }

  /**
   * Send `calls` (all of `method`) in one batch behind a `getTimezone`, so that Kanboard reads all their dates in the
   * timezone that call answers. `confirmed` is whether it is `zone`, the one instants were converted to; without
   * instants there is no `zone`, and the answer does not matter.
   */
  async #batchBehindTimezone(
    method: string,
    calls: BatchCall[],
    zone: DateZone | undefined,
  ): Promise<{ results: BatchResult<unknown>[]; confirmed: boolean }> {
    const first: BatchCall = { method: "getTimezone", params: {}, id: calls.length };
    let answers: BatchResult<unknown>[];
    try {
      answers = await this.#apiClient.batch([first, ...calls]);
    } catch (err) {
      throw asErrorOf(method, err);
    }
    return {
      results: answers.filter((answer) => answer.index !== first.id),
      confirmed:
        zone === undefined ||
        answers.some((answer) => answer.index === first.id && answer.ok && answer.result === zone.timeZone),
    };
  }

  /** Send one write of a task, in a batch only when it has a date, and decode its answer. */
  async #writeTask(
    method: string,
    params: object,
    dates: TaskDates,
    zone: DateZone | undefined,
  ): Promise<{ id: number | undefined; confirmed: boolean }> {
    if (!hasDate([dates])) {
      const raw = await this.#apiClient.call(method, params);
      this.#logger.debug({ method }, `${method} OK`);
      return { id: decodeMutation(method, raw), confirmed: true };
    }
    const { results, confirmed } = await this.#batchBehindTimezone(method, [{ method, params, id: 0 }], zone);
    const [answer] = results;
    if (answer === undefined) throw new KanboardApiError(method, `${method}: no answer in the batch response`);
    if (!answer.ok) throw batchItemError(method, answer.error);
    this.#logger.debug({ method }, `${method} OK`);
    return { id: decodeMutation(method, answer.result), confirmed };
  }

  /**
   * Creates a new task. A date that is `null` is left out.
   * @returns The numeric `task_id` of the new task.
   * @throws {ValidationError} for a date that cannot be read.
   * @throws {KanboardApiError} when Kanboard returns false.
   */
  public async createTask(input: CreateTaskInput): Promise<number> {
    const dates = parseTaskDates(input);
    const zone = await this.#dateZone(Object.values(dates));
    const params = { ...input, ...taskDateParams(dates, zone) };
    const { id, confirmed } = await this.#writeTask("createTask", params, dates, zone);
    if (id === undefined) {
      throw new KanboardApiError("createTask", "createTask returned true but expected a task_id");
    }
    if (!confirmed) throw taskDatesMayBeOff("createTask", `Task ${String(id)} was written`);
    return id;
  }

  /**
   * Updates an existing task (partial update).
   *
   * The MCP-facing input field is `task_id` (v0.3.0+); Kanboard's JSON-RPC
   * `updateTask` expects the wire param `id`, so we remap here at the
   * transport boundary. A date that is `null` is cleared.
   *
   * @throws {ValidationError} for a date that cannot be read.
   * @throws {KanboardApiError} when Kanboard returns false.
   */
  public async updateTask(input: UpdateTaskInput): Promise<void> {
    const { task_id, ...rest } = input;
    const dates = parseTaskDates(input);
    const zone = await this.#dateZone(Object.values(dates));
    const params = { id: task_id, ...rest, ...taskDateParams(dates, zone, "") };
    const { confirmed } = await this.#writeTask("updateTask", params, dates, zone);
    if (!confirmed) throw taskDatesMayBeOff("updateTask", `Task ${String(task_id)} was written`);
  }

  /**
   * Moves a task to a different column/position/swimlane.
   * All five params are required by the Kanboard API.
   * @throws {KanboardApiError} when Kanboard returns false.
   */
  public async moveTaskPosition(input: {
    project_id: number;
    task_id: number;
    column_id: number;
    position: number;
    swimlane_id: number;
  }): Promise<void> {
    const raw = await this.#apiClient.call("moveTaskPosition", input);
    this.#logger.debug({ method: "moveTaskPosition" }, "moveTaskPosition OK");
    decodeMutation("moveTaskPosition", raw);
  }

  /**
   * Search tasks in a project using Kanboard's advanced search syntax.
   * Example query: `"assignee:me status:open"`.
   *
   * Rows of Kanboard's extended task query: names and counters included,
   * no url (built from KANBOARD_URL here), no tags.
   */
  public async searchTasks(input: { project_id: number; query: string }): Promise<TaskRow[]> {
    const raw = await this.#apiClient.call("searchTasks", { project_id: input.project_id, query: input.query });
    this.#logger.debug({ method: "searchTasks" }, "searchTasks OK");
    return this.#decodeTaskRows(raw);
  }

  /**
   * Returns the tag names of a task (`getTaskTags`: `{tag_id: name}`).
   * @throws {KanboardApiError} when Kanboard returns false or a malformed answer.
   */
  public async getTaskTags(taskId: number): Promise<string[]> {
    const raw = await this.#apiClient.call("getTaskTags", { task_id: taskId });
    this.#logger.debug({ method: "getTaskTags" }, "getTaskTags OK");
    return decodeTaskTags(taskId, raw, this.#logger);
  }

  /**
   * Read several things in ONE JSON-RPC batch (one HTTP round trip). Each
   * answer is decoded like its single-call method. Nothing is sent for an
   * empty request.
   *
   * When an item fails, the call fails with the error of the first failed item
   * in batch order, as it always did: no partial result. Every other item is
   * still decoded, and {@link readBatchOutcome} reads from that error what was
   * answered and why each failed item failed (for delegated mode).
   *
   * @throws {AuthError} when an item is refused with 401/403 (FORBIDDEN).
   * @throws {KanboardApiError} when any item fails or is malformed: no partial result.
   */
  public async readBatch(request: ReadBatchRequest): Promise<ReadBatchResult> {
    const result: ReadBatchResult = {
      searches: [],
      taskTags: new Map(),
      projectUsers: new Map(),
      comments: new Map(),
      subtasks: new Map(),
    };
    const calls: BatchCall[] = [];
    const decoders = new Map<
      number,
      { method: string; list: ReadBatchList; key: number; decode: (raw: unknown) => void }
    >();
    const add = (
      method: string,
      params: object,
      list: ReadBatchList,
      key: number,
      decode: (raw: unknown) => void,
    ): void => {
      const id = calls.length + 1;
      calls.push({ method, params, id });
      decoders.set(id, { method, list, key, decode });
    };

    // A search's rows are set when its answer is decoded: a failed search has no entry.
    const addSearches = (): void => {
      (request.searches ?? []).forEach((search, index) => {
        add("searchTasks", { project_id: search.project_id, query: search.query }, "searches", index, (raw) => {
          result.searches[index] = this.#decodeTaskRows(raw);
        });
      });
    };

    if (request.searchesLast !== true) addSearches();
    if (request.overdue !== undefined) {
      const overdue = new Map<number, OverdueTaskRow[]>();
      result.overdue = overdue;
      for (const projectId of request.overdue) {
        add("getOverdueTasksByProject", { project_id: projectId }, "overdue", projectId, (raw) => {
          overdue.set(
            projectId,
            decodeGetList<OverdueTaskRow>("getOverdueTasksByProject", raw, OverdueTaskRowSchema, this.#logger),
          );
        });
      }
    }
    for (const taskId of request.taskTags ?? []) {
      add("getTaskTags", { task_id: taskId }, "taskTags", taskId, (raw) => {
        result.taskTags.set(taskId, decodeTaskTags(taskId, raw, this.#logger));
      });
    }
    for (const projectId of request.projectUsers ?? []) {
      add("getProjectUsers", { project_id: projectId }, "projectUsers", projectId, (raw) => {
        result.projectUsers.set(projectId, decodeProjectUsers(projectId, raw, this.#logger));
      });
    }
    for (const taskId of request.comments ?? []) {
      add("getAllComments", { task_id: taskId }, "comments", taskId, (raw) => {
        result.comments.set(taskId, decodeGetList<TaskComment>("getAllComments", raw, TaskCommentSchema, this.#logger));
      });
    }
    for (const taskId of request.subtasks ?? []) {
      add("getAllSubtasks", { task_id: taskId }, "subtasks", taskId, (raw) => {
        result.subtasks.set(taskId, decodeGetList<Subtask>("getAllSubtasks", raw, SubtaskSchema, this.#logger));
      });
    }
    if (request.searchesLast === true) addSearches();
    // Always last: these lookups say where each task is once everything else has been read.
    if (request.tasks !== undefined) {
      const tasks = new Map<number, Task>();
      result.tasks = tasks;
      for (const taskId of request.tasks) {
        add("getTask", { task_id: taskId }, "tasks", taskId, (raw) => {
          tasks.set(taskId, this.#withTaskUrl(decodeGetSingle<Task>("getTask", raw, TaskSchema, this.#logger)));
        });
      }
    }

    if (calls.length === 0) return result;

    const answers = await this.#apiClient.batch(calls);
    this.#logger.debug({ method: "readBatch", count: calls.length }, "readBatch OK");

    const byIndex = new Map(answers.map((answer) => [answer.index, answer]));
    const failures: ReadBatchFailure[] = [];
    for (const call of calls) {
      const entry = decoders.get(call.id);
      if (entry === undefined) continue;
      const answer = byIndex.get(call.id);
      try {
        if (answer === undefined) {
          throw new KanboardApiError(call.method, `${call.method}: no answer in the batch response`);
        }
        if (!answer.ok) throw batchItemError(entry.method, answer.error);
        entry.decode(answer.result);
      } catch (err) {
        failures.push({ list: entry.list, key: entry.key, error: err });
      }
    }

    const [first] = failures;
    if (first !== undefined) {
      if (typeof first.error === "object" && first.error !== null) {
        READ_BATCH_OUTCOMES.set(first.error, { result, failures });
      }
      throw first.error;
    }
    return result;
  }

  // ─── Personal ─────────────────────────────────────────────────────────────

  /**
   * Returns the current user's dashboard (projects, tasks, subtasks).
   * In `app` mode returns the `jsonrpc` system user's dashboard.
   */
  public async getMyDashboard(): Promise<MyDashboard> {
    const answer = await this.#apiClient.call<unknown>("getMyDashboard", undefined);
    this.#logger.debug({ method: "getMyDashboard" }, "getMyDashboard OK");
    if (answer === null || typeof answer !== "object" || Array.isArray(answer)) {
      throw new KanboardApiError("getMyDashboard", "getMyDashboard: expected an object");
    }
    const raw = answer as Record<string, unknown>;

    const projects = decodeGetList<Project>("getMyDashboard.projects", raw["projects"] ?? [], ProjectSchema, this.#logger);
    const tasks = decodeGetList<Task>("getMyDashboard.tasks", raw["tasks"] ?? [], TaskSchema, this.#logger);
    const subtasks = decodeGetList<Subtask>("getMyDashboard.subtasks", raw["subtasks"] ?? [], SubtaskSchema, this.#logger);

    return { projects, tasks, subtasks };
  }

  /**
   * Returns tasks that are overdue for the current user.
   *
   * Kanboard's overdue rows carry only id, title, date_due, project_id,
   * owner_id and creator_id (no is_active, column or other dates): the tools
   * read the full rows by id.
   */
  public async getMyOverdueTasks(): Promise<OverdueTaskRow[]> {
    const raw = await this.#apiClient.call("getMyOverdueTasks", undefined);
    this.#logger.debug({ method: "getMyOverdueTasks" }, "getMyOverdueTasks OK");
    return decodeGetList("getMyOverdueTasks", raw, OverdueTaskRowSchema, this.#logger);
  }

  /**
   * Returns all overdue tasks for a specific project (overdue rows, see
   * {@link getMyOverdueTasks}).
   */
  public async getOverdueTasksByProject(projectId: number): Promise<OverdueTaskRow[]> {
    const raw = await this.#apiClient.call("getOverdueTasksByProject", { project_id: projectId });
    this.#logger.debug({ method: "getOverdueTasksByProject" }, "getOverdueTasksByProject OK");
    return decodeGetList("getOverdueTasksByProject", raw, OverdueTaskRowSchema, this.#logger);
  }

  /**
   * Returns all overdue tasks across all projects (admin-level; overdue rows,
   * see {@link getMyOverdueTasks}).
   */
  public async getOverdueTasks(): Promise<OverdueTaskRow[]> {
    const raw = await this.#apiClient.call("getOverdueTasks", undefined);
    this.#logger.debug({ method: "getOverdueTasks" }, "getOverdueTasks OK");
    return decodeGetList("getOverdueTasks", raw, OverdueTaskRowSchema, this.#logger);
  }

  // ─── Batch task creation ──────────────────────────────────────────────────

  /**
   * Creates multiple tasks in a single JSON-RPC batch POST.
   *
   * Non-atomic: Kanboard does NOT wrap batch calls in a transaction — partial
   * failure is expected and reported in `failed[]`. This method NEVER throws on
   * partial failure; always returns the `{created, failed}` envelope.
   *
   * The caller MUST pre-validate that `items.length` is in the range `[0, BATCH_TASK_CAP]`.
   * This method also enforces the cap defensively.
   *
   * When a task has a date, the batch starts with a `getTimezone` item, which is not one of the tasks. If a date is
   * an instant, that item does not confirm its timezone and tasks were created, the method throws, and names them and
   * the tasks that failed.
   *
   * @param projectId - Project id applied to every task.
   * @param items - Array of task creation inputs.
   * @returns Envelope with `created[]` and `failed[]`, indexed by original input position.
   */
  public async createTasksBatch(
    projectId: number,
    items: BatchCreateTasksItem[],
  ): Promise<BatchCreateTasksResult> {
    if (items.length === 0) {
      return { created: [], failed: [] };
    }

    if (items.length > BATCH_TASK_CAP) {
      throw new ValidationError(
        "createTasksBatch",
        `createTasksBatch: items count ${String(items.length)} exceeds cap ${String(BATCH_TASK_CAP)}`,
      );
    }

    const dates = items.map(parseTaskDates);
    const zone = await this.#dateZone(dates.flatMap((d) => Object.values(d)));
    const dateParams = dates.map((d) => taskDateParams(d, zone));

    // Build batch calls — use index as the id for alignment.
    // Map id → original input index (index IS the id here, but we build
    // the map explicitly for clarity and future-proofing).
    const idToIndex = new Map<number, number>();
    const calls: BatchCall[] = items.map((item, index) => {
      idToIndex.set(index, index);
      return {
        method: "createTask",
        params: { project_id: projectId, ...item, ...dateParams[index] },
        id: index,
      };
    });

    this.#logger.debug({ method: "createTasksBatch", count: items.length }, "batch starting");

    const { results, confirmed } = hasDate(dates)
      ? await this.#batchBehindTimezone("createTask", calls, zone)
      : { results: await this.#apiClient.batch(calls), confirmed: true };

    const created: BatchCreateTasksResult["created"] = [];
    const failed: BatchCreateTasksResult["failed"] = [];

    for (const batchResult of results) {
      const originalIndex = idToIndex.get(batchResult.index) ?? batchResult.index;
      const item = items[originalIndex];
      const title = item?.title ?? "";

      if (batchResult.ok) {
        const raw = batchResult.result;
        // Result can be an integer task_id or false (Kanboard returns false in
        // the result field for some failure cases even in batch mode)
        if (raw === false) {
          failed.push({
            index: originalIndex,
            title,
            error: {
              code: "API_ERROR",
              message: "createTask returned false (pre-validate inputs)",
            },
          });
        } else if (typeof raw === "number" && raw > 0) {
          created.push({ index: originalIndex, task_id: raw, title });
        } else if (typeof raw === "string") {
          const n = Number(raw);
          if (!isNaN(n) && n > 0) {
            created.push({ index: originalIndex, task_id: n, title });
          } else {
            failed.push({
              index: originalIndex,
              title,
              error: { code: "API_ERROR", message: `Unexpected result: ${raw}` },
            });
          }
        } else {
          failed.push({
            index: originalIndex,
            title,
            error: {
              code: "API_ERROR",
              message:
                raw === 0
                  ? "createTask returned 0: nothing was created"
                  : `Unexpected result type: ${typeof raw}`,
            },
          });
        }
      } else {
        const err = batchResult.error;
        failed.push({
          index: originalIndex,
          title,
          error: {
            code: err.code < 0 ? "RPC_ERROR" : "API_ERROR",
            message: err.message,
          },
        });
      }
    }

    // Sort by original index for deterministic output
    created.sort((a, b) => a.index - b.index);
    failed.sort((a, b) => a.index - b.index);

    this.#logger.debug(
      { method: "createTasksBatch", createdCount: created.length, failedCount: failed.length },
      "batch complete",
    );

    if (!confirmed && created.length > 0) {
      const ids = created.map((task) => String(task.task_id)).join(", ");
      const count = `${String(created.length)} of ${String(items.length)} tasks`;
      throw taskDatesMayBeOff("createTask", `${count} were written (id ${ids})`, failed);
    }

    return { created, failed };
  }

  // ─── Attachments ──────────────────────────────────────────────────────────

  /**
   * Uploads a base64-encoded file to a task.
   * @returns The numeric `file_id` of the created attachment.
   * @throws {KanboardApiError} when Kanboard returns false.
   */
  public async createTaskFile(input: {
    project_id: number;
    task_id: number;
    filename: string;
    blob_base64: string;
  }): Promise<number> {
    const params = {
      project_id: input.project_id,
      task_id: input.task_id,
      filename: input.filename,
      blob: input.blob_base64,
    };
    const raw = await this.#apiClient.call("createTaskFile", params);
    this.#logger.debug({ method: "createTaskFile" }, "createTaskFile OK");
    const id = decodeMutation("createTaskFile", raw);
    if (id === undefined) {
      throw new KanboardApiError("createTaskFile", "createTaskFile returned true but expected a file_id");
    }
    return id;
  }

  // ─── Comments ─────────────────────────────────────────────────────────────

  /**
   * Creates a comment on a task.
   *
   * The `user_id` is automatically injected from the cached `getMe()` result.
   * No need (and no way) to pass `user_id` from the tool layer.
   *
   * @throws {AuthError} when getMe() failed (wrong token).
   * @throws {KanboardApiError} when Kanboard returns false.
   * @returns The numeric `comment_id`.
   */
  public async createComment(input: {
    task_id: number;
    content: string;
    reference?: string | undefined;
    visibility?: "app-user" | "app-manager" | "app-admin" | undefined;
  }): Promise<number> {
    const me = await this.getMe();
    const params = {
      task_id: input.task_id,
      user_id: me.id,
      content: input.content,
      ...(input.reference !== undefined ? { reference: input.reference } : {}),
      ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
    };
    const raw = await this.#apiClient.call("createComment", params);
    this.#logger.debug({ method: "createComment" }, "createComment OK");
    const id = decodeMutation("createComment", raw);
    if (id === undefined) {
      throw new KanboardApiError("createComment", "createComment returned true but expected a comment_id");
    }
    return id;
  }

  /**
   * Returns the comments of a task, oldest first (Kanboard's order).
   *
   * Kanboard filters them by the caller's application role: an app-user sees
   * only comments with visibility `app-user`, an app-manager all but
   * `app-admin`. Author e-mail and avatar path are dropped (S21).
   *
   * @throws {KanboardApiError} when Kanboard returns false or a non-list.
   */
  public async getAllComments(taskId: number): Promise<TaskComment[]> {
    const raw = await this.#apiClient.call("getAllComments", { task_id: taskId });
    this.#logger.debug({ method: "getAllComments" }, "getAllComments OK");
    return decodeGetList("getAllComments", raw, TaskCommentSchema, this.#logger);
  }

  // ─── Subtasks ─────────────────────────────────────────────────────────────

  /**
   * Creates a subtask under a task.
   * @returns The numeric `subtask_id`.
   * @throws {KanboardApiError} when Kanboard returns false.
   */
  public async createSubtask(input: {
    task_id: number;
    title: string;
    user_id?: number | undefined;
    time_estimated?: number | undefined;
    time_spent?: number | undefined;
    status?: 0 | 1 | 2 | undefined;
  }): Promise<number> {
    const raw = await this.#apiClient.call("createSubtask", input);
    this.#logger.debug({ method: "createSubtask" }, "createSubtask OK");
    const id = decodeMutation("createSubtask", raw);
    if (id === undefined) {
      throw new KanboardApiError("createSubtask", "createSubtask returned true but expected a subtask_id");
    }
    return id;
  }

  /**
   * Updates an existing subtask (partial update).
   *
   * The MCP-facing input field is `subtask_id` (v0.3.0+); Kanboard's JSON-RPC
   * `updateSubtask` expects the wire param `id`, so we remap here at the
   * transport boundary.
   *
   * @throws {KanboardApiError} when Kanboard returns false.
   */
  public async updateSubtask(input: {
    subtask_id: number;
    task_id: number;
    title?: string | undefined;
    status?: 0 | 1 | 2 | undefined;
    user_id?: number | undefined;
    time_estimated?: number | undefined;
    time_spent?: number | undefined;
  }): Promise<void> {
    const { subtask_id, ...rest } = input;
    const raw = await this.#apiClient.call("updateSubtask", { id: subtask_id, ...rest });
    this.#logger.debug({ method: "updateSubtask" }, "updateSubtask OK");
    decodeMutation("updateSubtask", raw);
  }

  /**
   * Returns all subtasks for a task.
   */
  public async getAllSubtasks(taskId: number): Promise<Subtask[]> {
    const raw = await this.#apiClient.call("getAllSubtasks", { task_id: taskId });
    this.#logger.debug({ method: "getAllSubtasks" }, "getAllSubtasks OK");
    return decodeGetList("getAllSubtasks", raw, SubtaskSchema, this.#logger);
  }

  // ─── Lookups ──────────────────────────────────────────────────────────────

  /**
   * Returns all columns for a project.
   */
  public async getColumns(projectId: number): Promise<Column[]> {
    const raw = await this.#apiClient.call("getColumns", { project_id: projectId });
    this.#logger.debug({ method: "getColumns" }, "getColumns OK");
    return decodeGetList("getColumns", raw, ColumnSchema, this.#logger);
  }

  /**
   * Returns a single column by id.
   * @throws {NotFoundError} when the column does not exist.
   */
  public async getColumn(columnId: number): Promise<Column> {
    const raw = await this.#apiClient.call("getColumn", { column_id: columnId });
    this.#logger.debug({ method: "getColumn" }, "getColumn OK");
    return decodeGetSingle("getColumn", raw, ColumnSchema, this.#logger);
  }

  /**
   * Adds a new column to a project board.
   * @returns The numeric `column_id` of the new column.
   * @throws {KanboardApiError} when Kanboard returns false.
   */
  public async addColumn(input: {
    project_id: number;
    title: string;
    task_limit?: number | undefined;
    description?: string | undefined;
  }): Promise<number> {
    const raw = await this.#apiClient.call("addColumn", input);
    this.#logger.debug({ method: "addColumn" }, "addColumn OK");
    const id = decodeMutation("addColumn", raw);
    if (id === undefined) {
      throw new KanboardApiError("addColumn", "addColumn returned true but expected a column_id");
    }
    return id;
  }

  /**
   * Updates an existing column (title, task_limit, description).
   * Kanboard's JSON-RPC `updateColumn` requires `title` to be present.
   * When the caller omits `title`, this method fetches the existing column
   * via `getColumn` and forwards its title — ensuring the wire payload is
   * always valid regardless of the call site (tool layer, integration test,
   * or any future programmatic consumer).
   * @throws {KanboardApiError} when Kanboard returns false.
   * @throws {NotFoundError} when the column does not exist (propagated from getColumn).
   */
  public async updateColumn(input: {
    column_id: number;
    title?: string | undefined;
    task_limit?: number | undefined;
    description?: string | undefined;
  }): Promise<void> {
    // Kanboard requires title on every updateColumn call.  Fetch the existing
    // title when the caller omits it so the wire payload is always valid.
    // `??` short-circuits: getColumn is NOT called when input.title is already defined.
    const resolvedTitle =
      input.title ?? (await this.getColumn(input.column_id)).title;

    const raw = await this.#apiClient.call("updateColumn", {
      ...input,
      title: resolvedTitle,
    });
    this.#logger.debug({ method: "updateColumn" }, "updateColumn OK");
    decodeMutation("updateColumn", raw);
  }

  /**
   * Moves a column to a new position on the board.
   * @throws {KanboardApiError} when Kanboard returns false.
   */
  public async changeColumnPosition(input: {
    project_id: number;
    column_id: number;
    position: number;
  }): Promise<void> {
    const raw = await this.#apiClient.call("changeColumnPosition", input);
    this.#logger.debug({ method: "changeColumnPosition" }, "changeColumnPosition OK");
    decodeMutation("changeColumnPosition", raw);
  }

  /**
   * Returns all categories for a project.
   */
  public async getAllCategories(projectId: number): Promise<Category[]> {
    const raw = await this.#apiClient.call("getAllCategories", { project_id: projectId });
    this.#logger.debug({ method: "getAllCategories" }, "getAllCategories OK");
    return decodeGetList("getAllCategories", raw, CategorySchema, this.#logger);
  }

  /**
   * Returns the tags defined in a project. Kanboard's global tags are not in it.
   */
  public async getTagsByProject(projectId: number): Promise<Tag[]> {
    const raw = await this.#apiClient.call("getTagsByProject", { project_id: projectId });
    this.#logger.debug({ method: "getTagsByProject" }, "getTagsByProject OK");
    return decodeGetList("getTagsByProject", raw, TagSchema, this.#logger);
  }

  /**
   * Returns the members of a project (user_id + username pairs).
   *
   * Wraps Kanboard's `getProjectUsers(project_id)` which returns a sparse
   * `{ user_id: username }` dict. This method normalizes that into a typed
   * `ProjectMember[]` sorted by `user_id` for deterministic output.
   *
   * Available to any user who can see the project — does NOT require admin.
   * Replaces the v0.2.5 `getAllUsers()` method, which required `app-admin`
   * and broke for `app-manager` / `app-user` callers.
   *
   * @throws {KanboardApiError} when the underlying call fails or returns an
   *   unexpected shape.
   */
  public async getProjectUsers(projectId: number): Promise<ProjectMember[]> {
    const raw = await this.#apiClient.call("getProjectUsers", { project_id: projectId });
    this.#logger.debug({ method: "getProjectUsers", projectId }, "getProjectUsers OK");
    return decodeProjectUsers(projectId, raw, this.#logger);
  }

  /**
   * Returns active swimlanes for a project.
   * The default swimlane is included if enabled in project settings.
   */
  public async getActiveSwimlanes(projectId: number): Promise<Swimlane[]> {
    const raw = await this.#apiClient.call("getActiveSwimlanes", { project_id: projectId });
    this.#logger.debug({ method: "getActiveSwimlanes" }, "getActiveSwimlanes OK");
    return decodeGetList("getActiveSwimlanes", raw, SwimlaneSchema, this.#logger);
  }

  /**
   * Returns all swimlanes (including disabled) for a project.
   */
  public async getAllSwimlanes(projectId: number): Promise<Swimlane[]> {
    const raw = await this.#apiClient.call("getAllSwimlanes", { project_id: projectId });
    this.#logger.debug({ method: "getAllSwimlanes" }, "getAllSwimlanes OK");
    return decodeGetList("getAllSwimlanes", raw, SwimlaneSchema, this.#logger);
  }

  /**
   * Returns a single swimlane by id.
   * @throws {NotFoundError} when the swimlane does not exist.
   */
  public async getSwimlane(swimlaneId: number): Promise<Swimlane> {
    const raw = await this.#apiClient.call("getSwimlane", { swimlane_id: swimlaneId });
    this.#logger.debug({ method: "getSwimlane" }, "getSwimlane OK");
    return decodeGetSingle("getSwimlane", raw, SwimlaneSchema, this.#logger);
  }

  /**
   * Adds a new swimlane to a project.
   * @returns The numeric `swimlane_id` of the new swimlane.
   * @throws {KanboardApiError} when Kanboard returns false.
   */
  public async addSwimlane(input: {
    project_id: number;
    name: string;
    description?: string | undefined;
  }): Promise<number> {
    const raw = await this.#apiClient.call("addSwimlane", input);
    this.#logger.debug({ method: "addSwimlane" }, "addSwimlane OK");
    const id = decodeMutation("addSwimlane", raw);
    if (id === undefined) {
      throw new KanboardApiError("addSwimlane", "addSwimlane returned true but expected a swimlane_id");
    }
    return id;
  }

  /**
   * Updates an existing swimlane (partial — name and/or description).
   * @throws {KanboardApiError} when Kanboard returns false.
   */
  public async updateSwimlane(input: {
    swimlane_id: number;
    name?: string | undefined;
    description?: string | undefined;
  }): Promise<void> {
    const raw = await this.#apiClient.call("updateSwimlane", input);
    this.#logger.debug({ method: "updateSwimlane" }, "updateSwimlane OK");
    decodeMutation("updateSwimlane", raw);
  }

  /**
   * Moves a swimlane to a new position within its project.
   * @throws {KanboardApiError} when Kanboard returns false.
   */
  public async changeSwimlanePosition(input: {
    project_id: number;
    swimlane_id: number;
    position: number;
  }): Promise<void> {
    const raw = await this.#apiClient.call("changeSwimlanePosition", input);
    this.#logger.debug({ method: "changeSwimlanePosition" }, "changeSwimlanePosition OK");
    decodeMutation("changeSwimlanePosition", raw);
  }

  /**
   * Removes a swimlane from a project.
   * @throws {KanboardApiError} when Kanboard returns false.
   */
  public async removeSwimlane(input: {
    project_id: number;
    swimlane_id: number;
  }): Promise<void> {
    const raw = await this.#apiClient.call("removeSwimlane", input);
    this.#logger.debug({ method: "removeSwimlane" }, "removeSwimlane OK");
    decodeMutation("removeSwimlane", raw);
  }

  /**
   * Permanently removes a column from a project.
   * Kanboard's wire param for this method is `column_id`.
   * @throws {KanboardApiError} when Kanboard returns false.
   */
  public async removeColumn(columnId: number): Promise<void> {
    const raw = await this.#apiClient.call("removeColumn", { column_id: columnId });
    this.#logger.debug({ method: "removeColumn" }, "removeColumn OK");
    decodeMutation("removeColumn", raw);
  }

  // ─── Destructive operations ───────────────────────────────────────────────

  /**
   * Permanently removes a task.
   * The wire param Kanboard expects is `task_id`.
   * @throws {KanboardApiError} when Kanboard returns false.
   */
  public async removeTask(taskId: number): Promise<void> {
    const raw = await this.#apiClient.call("removeTask", { task_id: taskId });
    this.#logger.debug({ method: "removeTask" }, "removeTask OK");
    decodeMutation("removeTask", raw);
  }

  /**
   * Permanently removes a project (and every entity inside it).
   * The wire param Kanboard expects is `project_id`.
   * @throws {KanboardApiError} when Kanboard returns false.
   */
  public async removeProject(projectId: number): Promise<void> {
    const raw = await this.#apiClient.call("removeProject", { project_id: projectId });
    this.#logger.debug({ method: "removeProject" }, "removeProject OK");
    decodeMutation("removeProject", raw);
  }

  /**
   * Permanently removes a subtask.
   * Kanboard's wire param for this method is `subtask_id`.
   * @throws {KanboardApiError} when Kanboard returns false.
   */
  public async removeSubtask(subtaskId: number): Promise<void> {
    const raw = await this.#apiClient.call("removeSubtask", { subtask_id: subtaskId });
    this.#logger.debug({ method: "removeSubtask" }, "removeSubtask OK");
    decodeMutation("removeSubtask", raw);
  }

  /**
   * Permanently removes a comment.
   * Kanboard's wire param for this method is `comment_id`.
   * @throws {KanboardApiError} when Kanboard returns false.
   */
  public async removeComment(commentId: number): Promise<void> {
    const raw = await this.#apiClient.call("removeComment", { comment_id: commentId });
    this.#logger.debug({ method: "removeComment" }, "removeComment OK");
    decodeMutation("removeComment", raw);
  }

  /**
   * Permanently removes a task attachment (file).
   * Kanboard's wire param for this method is `file_id`.
   * @throws {KanboardApiError} when Kanboard returns false.
   */
  public async removeTaskFile(fileId: number): Promise<void> {
    const raw = await this.#apiClient.call("removeTaskFile", { file_id: fileId });
    this.#logger.debug({ method: "removeTaskFile" }, "removeTaskFile OK");
    decodeMutation("removeTaskFile", raw);
  }

  /**
   * Removes the link between a user and a project.
   * Kanboard's wire params are `project_id` and `user_id`.
   * @throws {KanboardApiError} when Kanboard returns false.
   */
  public async removeProjectUser(input: {
    project_id: number;
    user_id: number;
  }): Promise<void> {
    const raw = await this.#apiClient.call("removeProjectUser", input);
    this.#logger.debug({ method: "removeProjectUser" }, "removeProjectUser OK");
    decodeMutation("removeProjectUser", raw);
  }

  // ─── Comment update ───────────────────────────────────────────────────────

  /**
   * Updates the body of an existing comment.
   * Kanboard's wire params are `id` (the comment id) and `content`.
   * The MCP tool layer accepts `comment_id` and remaps to wire `id` here.
   * @throws {KanboardApiError} when Kanboard returns false.
   */
  public async updateComment(input: {
    comment_id: number;
    content: string;
  }): Promise<void> {
    const raw = await this.#apiClient.call("updateComment", {
      id: input.comment_id,
      content: input.content,
    });
    this.#logger.debug({ method: "updateComment" }, "updateComment OK");
    decodeMutation("updateComment", raw);
  }

  // ─── Task close (Phase 9 board hygiene) ───────────────────────────────────

  /**
   * Closes a task (sets `is_active` to 0 in Kanboard).
   *
   * Phase 9 board-hygiene helper for v0.3.0: closes stale-but-done cards
   * left in the Erledigt column with `status: 1`. Kanboard exposes a dedicated
   * `closeTask` JSON-RPC method on standard installs — this handler attempts
   * it directly. If the deployment lacks `closeTask`, callers may fall back to
   * `updateTask({ task_id, status: false })` (a separate code path is provided
   * at the tool/script layer when this method is unavailable).
   *
   * Wire param is `task_id`.
   * @throws {KanboardApiError} when Kanboard returns false (e.g. method not exposed).
   */
  public async closeTask(taskId: number): Promise<void> {
    const raw = await this.#apiClient.call("closeTask", { task_id: taskId });
    this.#logger.debug({ method: "closeTask" }, "closeTask OK");
    decodeMutation("closeTask", raw);
  }

  /**
   * Reopens a task (sets `is_active` to 1 in Kanboard).
   *
   * The inverse of {@link closeTask}: restores a previously closed task to the
   * active board without altering anything else. Kanboard exposes a dedicated
   * `openTask` JSON-RPC method on standard installs — this handler calls it
   * directly.
   *
   * Wire param is `task_id`.
   * @throws {KanboardApiError} when Kanboard returns false (e.g. method not exposed).
   */
  public async openTask(taskId: number): Promise<void> {
    const raw = await this.#apiClient.call("openTask", { task_id: taskId });
    this.#logger.debug({ method: "openTask" }, "openTask OK");
    decodeMutation("openTask", raw);
  }
}
