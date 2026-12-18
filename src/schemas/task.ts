/**
 * Zod schema for the Kanboard Task entity.
 *
 * Covers: getTask, getAllTasks responses (`TaskSchema`), searchTasks rows
 * (`TaskRowSchema`, Kanboard's extended task query with joined names) and the
 * overdue task rows (`OverdueTaskRowSchema`: getOverdueTasks,
 * getOverdueTasksByProject, getMyOverdueTasks — they carry only a few columns).
 *
 * @well-known fields: id, project_id, title, description, status,
 * column_id, swimlane_id, owner_id, creator_id, category_id, color_id,
 * position, priority, score, reference, tags, date_creation,
 * date_modification, date_due, date_started, date_moved, date_completed, url.
 *
 * @permissively-included fields: recurrence_* fields, nb_* counters,
 * time_estimated, time_spent — returned by Kanboard but not always documented.
 *
 * @module schemas/task
 */

import { z } from "zod";
import {
  epochSeconds,
  kanboardBoolean,
  nullableForeignKey,
  numericId,
} from "./common.js";
import type { OverdueTaskRow, Task, TaskRow } from "../shared/types.js";

// Fallback ISO string for required date fields that returned 0/null
const EPOCH_ZERO_ISO = new Date(0).toISOString();

/** Text column of a LEFT JOIN: `null`, missing or "" → null. */
const joinedText = z
  .string()
  .nullable()
  .optional()
  .transform((v): string | null => (v === undefined || v === null || v === "" ? null : v));

/**
 * Text column Kanboard may store as NULL (a task created without a
 * description or a reference): `null` and a missing field → "".
 */
const textOrEmpty = z
  .string()
  .nullable()
  .optional()
  .transform((v): string => v ?? "");

/** The task columns every task schema reads. */
const taskShape = {
  // Primary key
  id: numericId,

  // Required FK (not nullable — every task has a project)
  project_id: numericId,

  // Core fields
  title: z.string(),
  description: textOrEmpty,

  // is_active in Kanboard terms → maps to status (boolean)
  is_active: kanboardBoolean,

  // Nullable foreign keys
  column_id: nullableForeignKey,
  swimlane_id: nullableForeignKey,
  owner_id: nullableForeignKey,
  creator_id: nullableForeignKey,
  category_id: nullableForeignKey,

  // Non-nullable basic fields with defaults
  // Missing → "blue" as before; an explicit null → "" (Kanboard names no color).
  color_id: z
    .string()
    .nullable()
    .optional()
    .default("blue")
    .transform((v): string => v ?? ""),
  position: z.coerce.number().optional().default(0),
  priority: z.coerce.number().optional().default(0),
  score: z.coerce.number().optional().default(0),
  reference: textOrEmpty,

  // Tags: Kanboard's task rows carry none (filled from getTaskTags by the tools)
  tags: z.array(z.string()).optional().default([]),

  // Dates (epoch seconds → ISO)
  date_creation: epochSeconds,
  date_modification: epochSeconds,
  date_due: epochSeconds,
  date_started: epochSeconds,
  date_moved: epochSeconds,
  date_completed: epochSeconds,

  // URL (getTask / getAllTasks only; the handler makes it absolute)
  url: z.string().optional().default(""),

  // Permissively-included: recurrence fields
  recurrence_status: z.coerce.number().optional().default(0),
  recurrence_trigger: z.coerce.number().optional().default(0),
  recurrence_factor: z.coerce.number().optional().default(0),
  recurrence_timeframe: z.coerce.number().optional().default(0),
  recurrence_basedate: z.coerce.number().optional().default(0),
  recurrence_parent: nullableForeignKey.optional(),
  recurrence_child: nullableForeignKey.optional(),

  // Permissively-included: counters
  nb_subtasks: z.coerce.number().optional().default(0),
  nb_completed_subtasks: z.coerce.number().optional().default(0),
  nb_links: z.coerce.number().optional().default(0),
  nb_comments: z.coerce.number().optional().default(0),
  nb_files: z.coerce.number().optional().default(0),

  // Permissively-included: time tracking
  time_estimated: z.coerce.number().optional().default(0),
  time_spent: z.coerce.number().optional().default(0),
};

const TaskObject = z.object(taskShape);

/** Map the parsed task columns to the {@link Task} contract. */
function toTask(data: z.output<typeof TaskObject>): Task {
  return {
    id: data.id,
    project_id: data.project_id,
    title: data.title,
    // Zod .default() guarantees these are defined
    description: data.description,
    status: data.is_active,
    column_id: data.column_id,
    swimlane_id: data.swimlane_id,
    owner_id: data.owner_id,
    creator_id: data.creator_id,
    category_id: data.category_id,
    color_id: data.color_id,
    position: data.position,
    priority: data.priority,
    score: data.score,
    reference: data.reference,
    tags: data.tags,
    // date_creation and date_modification are "required" per spec but Kanboard
    // can return 0 — fall back to epoch zero ISO string to avoid null in non-nullable field
    date_creation: data.date_creation ?? EPOCH_ZERO_ISO,
    date_modification: data.date_modification ?? EPOCH_ZERO_ISO,
    date_due: data.date_due,
    date_started: data.date_started,
    date_moved: data.date_moved,
    date_completed: data.date_completed,
    url: data.url,
  };
}

/**
 * Zod schema for Kanboard Task.
 * Output type matches {@link Task} from `src/shared/types.ts`.
 */
export const TaskSchema = TaskObject.passthrough().transform((data): Task => toTask(data));

/**
 * Zod schema for a `searchTasks` row (`TaskFinderModel::getExtendedQuery()`,
 * Kanboard v1.2.59): the task columns plus the joined names and counters.
 * `assignee_email` / `assignee_avatar_path` are read past and dropped (S21).
 * Output type matches {@link TaskRow}.
 */
export const TaskRowSchema = TaskObject.extend({
  project_name: joinedText,
  column_name: joinedText,
  swimlane_name: joinedText,
  category_name: joinedText,
  assignee_username: joinedText,
  assignee_name: joinedText,
})
  .passthrough()
  .transform(
    (data): TaskRow => ({
      ...toTask(data),
      project_name: data.project_name,
      column_name: data.column_name,
      swimlane_name: data.swimlane_name,
      category_name: data.category_name,
      assignee_username: data.assignee_username,
      assignee_name: data.assignee_name,
      nb_comments: data.nb_comments,
      nb_subtasks: data.nb_subtasks,
      nb_completed_subtasks: data.nb_completed_subtasks,
      time_estimated: data.time_estimated,
      time_spent: data.time_spent,
    }),
  );

/**
 * Zod schema for an overdue task row (`TaskFinderModel::getOverdueTasksQuery()`):
 * id, title, date_due, project_id, creator_id, owner_id (+ project_name and the
 * assignee's username / name, not kept: the tools read the full row by id).
 * Output type matches {@link OverdueTaskRow}.
 */
export const OverdueTaskRowSchema = z
  .object({
    id: numericId,
    project_id: numericId,
    title: z.string(),
    date_due: epochSeconds.optional(),
    owner_id: nullableForeignKey.optional(),
    creator_id: nullableForeignKey.optional(),
  })
  .passthrough()
  .transform(
    (data): OverdueTaskRow => ({
      id: data.id,
      project_id: data.project_id,
      title: data.title,
      date_due: data.date_due ?? null,
      owner_id: data.owner_id ?? null,
      creator_id: data.creator_id ?? null,
    }),
  );
