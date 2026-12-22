/**
 * MCP tool annotations — one entry per registered tool.
 *
 * Clients use these hints to decide what a tool may do before calling it. A
 * read-only consumer (for example an assistant that must never write) keeps
 * only the tools whose `readOnlyHint` is `true`, so every tool MUST have an
 * entry here: {@link registerTools} refuses to register a tool without one, and
 * `tests/unit/tools/annotations.test.ts` pins the value of each entry.
 *
 * Rules:
 * - `readOnlyHint: true` — the tool only reads from Kanboard.
 * - `destructiveHint: true` — the tool removes something or overwrites
 *   existing values (`delete_*`, `remove_project_user`, `update_*`).
 * - `idempotentHint: true` — calling it again with the same arguments has no
 *   further effect on Kanboard.
 * - `openWorldHint: false` — every tool talks only to the one configured
 *   Kanboard server.
 */

import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";

/** Annotations every tool declares; `title` is the human-readable name. */
export type KanboardToolAnnotations = ToolAnnotations & { title: string };

const read = (title: string): KanboardToolAnnotations => ({
  title,
  readOnlyHint: true,
  openWorldHint: false,
});

const write = (title: string, idempotent: boolean): KanboardToolAnnotations => ({
  title,
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: idempotent,
  openWorldHint: false,
});

const destructive = (title: string): KanboardToolAnnotations => ({
  title,
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
});

/** Annotations by tool name. */
export const TOOL_ANNOTATIONS: Readonly<Record<string, KanboardToolAnnotations>> = Object.freeze({
  // ── read ────────────────────────────────────────────────────────────────
  get_project: read("Get project"),
  get_task: read("Get task"),
  list_categories: read("List categories"),
  list_columns: read("List columns"),
  list_comments: read("List comments"),
  list_my_tasks: read("List my tasks"),
  list_overdue_tasks: read("List overdue tasks"),
  list_project_users: read("List project users"),
  list_projects: read("List projects"),
  list_subtasks: read("List subtasks"),
  list_swimlanes: read("List swimlanes"),
  list_tags: read("List tags"),
  list_tasks: read("List tasks"),
  search_tasks: read("Search tasks"),

  // ── write, nothing removed or overwritten ───────────────────────────────
  add_project_user: write("Add project user", true),
  attach_file_to_task: write("Attach file to task", false),
  close_task: write("Close task", true),
  create_column: write("Create column", false),
  create_comment: write("Create comment", false),
  create_project: write("Create project", false),
  create_subtask: write("Create subtask", false),
  create_swimlane: write("Create swimlane", false),
  create_task: write("Create task", false),
  create_tasks_batch: write("Create tasks (batch)", false),
  move_column: write("Move column", true),
  move_swimlane: write("Move swimlane", true),
  move_task_position: write("Move task", true),
  reopen_task: write("Reopen task", true),

  // ── destructive: removes or overwrites ──────────────────────────────────
  delete_column: destructive("Delete column"),
  delete_comment: destructive("Delete comment"),
  delete_project: destructive("Delete project"),
  delete_subtask: destructive("Delete subtask"),
  delete_swimlane: destructive("Delete swimlane"),
  delete_task: destructive("Delete task"),
  delete_task_file: destructive("Delete task file"),
  remove_project_user: destructive("Remove project user"),
  update_column: destructive("Update column"),
  update_comment: destructive("Update comment"),
  update_project: destructive("Update project"),
  update_subtask: destructive("Update subtask"),
  update_swimlane: destructive("Update swimlane"),
  update_task: destructive("Update task"),
});

/**
 * Tools that read or write a path on the machine the server runs on. They are
 * not registered when the server serves remote callers (HTTP transport): the
 * disk would be the server's, not the caller's.
 */
export const LOCAL_FILE_TOOLS: ReadonlySet<string> = new Set(["attach_file_to_task"]);
