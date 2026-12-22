/**
 * Shared domain types for kanboard-mcp.
 *
 * These are plain TypeScript types — NOT Zod schemas.
 * Zod schemas live in `src/schemas/` (Batch A.2).
 *
 * Date fields are ISO 8601 strings after normalization (epoch → ISO
 * conversion happens in the schema layer, not here). Those of a project are
 * days, `YYYY-MM-DD`.
 *
 * Nullable FK fields (category_id, swimlane_id, owner_id, etc.) are
 * `number | null` — the "0" / "" Kanboard sentinel is coerced to null
 * in the schema layer.
 *
 * Boolean fields are typed as `boolean` — the "0"/"1" Kanboard representation
 * is coerced in the schema layer.
 */

// ---------------------------------------------------------------------------
// Auth mode
// ---------------------------------------------------------------------------

/**
 * Kanboard authentication mode.
 *
 * - `personal`: HTTP Basic using `<KANBOARD_USERNAME>:<KANBOARD_API_TOKEN>`.
 * - `app`: HTTP Basic using `jsonrpc:<KANBOARD_API_TOKEN>` (admin-level access).
 */
export type KanboardAuthMode = "personal" | "app";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/**
 * Runtime configuration for the Kanboard MCP handler.
 * Populated from env vars (see `src/config/env.ts`).
 */
export interface KanboardConfig {
  /** Base URL of the Kanboard instance, e.g. `https://pm.example.com`. */
  url: string;
  /** API token from Kanboard settings (global token or personal token). */
  apiToken: string;
  /** Auth mode — determines the HTTP Basic username. */
  mode: KanboardAuthMode;
  /**
   * Username for personal-mode auth.
   * Required when `mode === "personal"`, unused when `mode === "app"`.
   */
  username?: string | undefined;
  /** Per-request timeout in milliseconds. Defaults to DEFAULT_TIMEOUT_MS. */
  timeoutMs?: number | undefined;
}

// ---------------------------------------------------------------------------
// JSON-RPC batch support types
// ---------------------------------------------------------------------------

/**
 * A single item in a JSON-RPC 2.0 batch request.
 */
export interface BatchCall {
  method: string;
  params: object;
  /** Used for id-matching in the batch response (not necessarily request order). */
  id: number;
}

/**
 * Result of one item in a JSON-RPC 2.0 batch response.
 * Discriminated union: `ok` distinguishes success from error.
 */
export type BatchResult<T> =
  | { ok: true; index: number; result: T }
  | { ok: false; index: number; error: { code: number; message: string } };

// ---------------------------------------------------------------------------
// Dates (input)
// ---------------------------------------------------------------------------

/**
 * A date of a task or a project as the tools take it: an ISO 8601 string, epoch
 * seconds, or `null` for no date. The handler turns it into what Kanboard's API
 * takes.
 */
export type DateInput = string | number | null;

// ---------------------------------------------------------------------------
// Batch create tasks types
// ---------------------------------------------------------------------------

/**
 * Input shape for a single item in `create_tasks_batch`.
 * Mirrors `createTask` optional fields — all except `title` are optional.
 */
export interface BatchCreateTasksItem {
  title: string;
  description?: string | undefined;
  column_id?: number | undefined;
  owner_id?: number | undefined;
  category_id?: number | undefined;
  swimlane_id?: number | undefined;
  color_id?: string | undefined;
  date_due?: DateInput | undefined;
  score?: number | undefined;
  priority?: number | undefined;
  reference?: string | undefined;
  tags?: string[] | undefined;
  date_started?: DateInput | undefined;
  creator_id?: number | undefined;
}

/**
 * Output shape returned by `create_tasks_batch`.
 * Never throws on partial failure — all outcomes are in created[] or failed[].
 */
export interface BatchCreateTasksResult {
  created: {
    index: number;
    task_id: number;
    title: string;
  }[];
  failed: {
    index: number;
    title: string;
    error: {
      code: string;
      message: string;
    };
  }[];
}

// ---------------------------------------------------------------------------
// Domain types — Kanboard JSON-RPC response shapes (normalized)
// ---------------------------------------------------------------------------

/**
 * Board and list URLs of a project.
 *
 * Kanboard v1.2+ returns `{board, list}` (plus `public_board` / feed URLs that
 * carry the project's public-access token — dropped, spec S21); older versions
 * a plain string (kept as `board`). The handler makes both absolute (S20).
 */
export interface ProjectUrl {
  board: string;
  list: string;
}

/**
 * Kanboard Project entity.
 *
 * Kanboard also returns the project's public-access `token`; it is parsed but
 * never part of this type or any result (spec S21).
 */
export interface Project {
  id: number;
  name: string;
  identifier: string;
  /** Empty string when Kanboard returns null (no description set). */
  description: string;
  is_active: boolean;
  is_public: boolean;
  is_private: boolean;
  owner_id: number | null;
  default_swimlane: string;
  show_default_swimlane: boolean;
  /** `YYYY-MM-DD` or null: a day, without a time or a timezone. */
  start_date: string | null;
  /** `YYYY-MM-DD` or null: a day, without a time or a timezone. */
  end_date: string | null;
  /** Board and list URLs: absolute once returned by the handler. */
  url: ProjectUrl;
}

/**
 * Kanboard Task entity.
 */
export interface Task {
  id: number;
  project_id: number;
  title: string;
  description: string;
  status: boolean;
  column_id: number | null;
  swimlane_id: number | null;
  owner_id: number | null;
  creator_id: number | null;
  category_id: number | null;
  color_id: string;
  position: number;
  priority: number;
  score: number;
  reference: string;
  tags: string[];
  /** ISO 8601 — normalized from epoch seconds. */
  date_creation: string;
  /** ISO 8601 — normalized from epoch seconds. */
  date_modification: string;
  /** ISO 8601 or null — normalized from epoch seconds. */
  date_due: string | null;
  /** ISO 8601 or null — normalized from epoch seconds. */
  date_started: string | null;
  /** ISO 8601 or null — normalized from epoch seconds. */
  date_moved: string | null;
  /** ISO 8601 or null — normalized from epoch seconds. */
  date_completed: string | null;
  url: string;
}

/**
 * A task row of Kanboard's extended task query (`searchTasks`):
 * the {@link Task} fields plus the joined names and counters of
 * `TaskFinderModel::getExtendedQuery()` (Kanboard v1.2.59). Names are `null`
 * when the id is unset or the joined row is missing. The assignee's e-mail and
 * avatar path, which Kanboard also returns, are dropped (spec S21).
 */
export interface TaskRow extends Task {
  project_name: string | null;
  column_name: string | null;
  swimlane_name: string | null;
  category_name: string | null;
  assignee_username: string | null;
  /** Full name of the assignee; `null` when unset or empty. */
  assignee_name: string | null;
  nb_comments: number;
  nb_subtasks: number;
  nb_completed_subtasks: number;
  time_estimated: number;
  time_spent: number;
}

/**
 * A row of Kanboard's overdue task query (`getMyOverdueTasks`,
 * `getOverdueTasks`, `getOverdueTasksByProject`): only these columns, no
 * `is_active`, column or other dates (`TaskFinderModel::getOverdueTasksQuery()`).
 */
export interface OverdueTaskRow {
  id: number;
  project_id: number;
  title: string;
  /** ISO 8601 or null. */
  date_due: string | null;
  owner_id: number | null;
  creator_id: number | null;
}

/**
 * A task as the read tools return it (spec S17, S18, S20, S23): every
 * {@link Task} field (absolute `url`, `tags` filled), the names next to the ids,
 * and the counters.
 *
 * `*_username` is the Kanboard login; `*_name` is the name Kanboard displays:
 * the full name, or the username when the user has none. Both are `null` when
 * the id is unset or the name cannot be learned with the caller's rights
 * (`creator_username` is only known when the creator is the assignee of a
 * task in the same result: `getUser` is admin-only).
 */
export interface TaskView extends Task {
  project_name: string | null;
  column_name: string | null;
  swimlane_name: string | null;
  category_name: string | null;
  owner_username: string | null;
  owner_name: string | null;
  creator_username: string | null;
  creator_name: string | null;
  nb_comments: number;
  nb_subtasks: number;
  nb_completed_subtasks: number;
  time_estimated: number;
  time_spent: number;
}

/**
 * A task comment as `list_comments` and `get_task` (include: comments) return
 * it. The author's e-mail and avatar path, which Kanboard returns, are dropped
 * (spec S21).
 */
export interface TaskComment {
  id: number;
  task_id: number;
  /** `null` when the comment has no author (user id 0). */
  user_id: number | null;
  username: string | null;
  /** Display name: the full name, or the username when the user has none. */
  name: string | null;
  /** ISO 8601 or null. */
  date_creation: string | null;
  /** ISO 8601 or null. */
  date_modification: string | null;
  /** Comment text (Markdown). */
  comment: string;
}

/**
 * Kanboard Subtask entity.
 */
export interface Subtask {
  id: number;
  task_id: number;
  title: string;
  status: number;
  time_estimated: number;
  time_spent: number;
  user_id: number | null;
}

/**
 * Kanboard Comment entity.
 */
export interface Comment {
  id: number;
  task_id: number;
  user_id: number;
  content: string;
  reference: string;
  visibility: string;
  /** ISO 8601 — normalized from epoch seconds. */
  date_creation: string;
  /** ISO 8601 — normalized from epoch seconds. */
  date_modification: string;
}

/**
 * Kanboard Column entity.
 */
export interface Column {
  id: number;
  project_id: number;
  title: string;
  position: number;
  task_limit: number;
  description: string;
  hide_in_dashboard: boolean;
}

/**
 * Kanboard Category entity.
 */
export interface Category {
  id: number;
  project_id: number;
  name: string;
  color_id: string;
}

/**
 * Kanboard Tag entity: a tag defined in a project. The tags of a task are plain
 * names ({@link Task.tags}).
 */
export interface Tag {
  id: number;
  project_id: number;
  name: string;
  /** `null` when the tag has no color. */
  color_id: string | null;
}

/**
 * Kanboard Swimlane entity.
 */
export interface Swimlane {
  id: number;
  project_id: number;
  name: string;
  description: string;
  position: number;
  is_active: boolean;
}

/**
 * Kanboard User entity.
 */
export interface User {
  id: number;
  username: string;
  name: string;
  email: string;
  role: string;
  is_active: boolean;
  is_admin: boolean;
  avatar_path: string | null;
}

/**
 * Lightweight project-member entry returned by `getProjectUsers`.
 *
 * Kanboard's `getProjectUsers(project_id)` returns a sparse `{ user_id: username }`
 * dict — this type is the typed array shape the handler exposes after
 * normalization. It does NOT include role, email, or admin flags (those
 * require admin-level methods like `getAllUsers`).
 */
export interface ProjectMember {
  user_id: number;
  username: string;
}

/**
 * Kanboard FileAttachment entity (task file).
 */
export interface FileAttachment {
  id: number;
  task_id: number;
  project_id: number;
  name: string;
  path: string;
  is_image: boolean;
  size: number;
  user_id: number | null;
  /** ISO 8601 — normalized from epoch seconds. */
  date: string;
}
