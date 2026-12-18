/**
 * Helpers for tool tests that fake `KanboardHandler` with vi.fn(): build the
 * row types the handler returns from `Task` fixtures, and a `readBatch` fake
 * that answers the enrichment batch from those rows.
 *
 * Not a test file itself (no `.test.ts`).
 */

import { vi } from "vitest";
import type { KanboardHandler, ReadBatchRequest, ReadBatchResult } from "../../../src/handler/kanboard.js";
import type { OverdueTaskRow, Task, TaskRow } from "../../../src/shared/types.js";

/** A `searchTasks` row for a Task fixture: names null, counters 0, unless given. */
export function taskRow(task: Task, extra: Partial<TaskRow> = {}): TaskRow {
  return {
    ...task,
    project_name: null,
    column_name: null,
    swimlane_name: null,
    category_name: null,
    assignee_username: null,
    assignee_name: null,
    nb_comments: 0,
    nb_subtasks: 0,
    nb_completed_subtasks: 0,
    time_estimated: 0,
    time_spent: 0,
    ...extra,
  };
}

/** The overdue row Kanboard returns for a Task fixture. */
export function overdueRow(task: Task): OverdueTaskRow {
  return {
    id: task.id,
    project_id: task.project_id,
    title: task.title,
    date_due: task.date_due,
    owner_id: task.owner_id,
    creator_id: task.creator_id,
  };
}

/**
 * A `readBatch` fake answering from `rows`: `searchTasks` by its `id:` tokens
 * within the project, tags from the rows, empty project users / comments /
 * subtasks.
 */
export function fakeReadBatch(rows: readonly TaskRow[]): ReturnType<typeof vi.fn<KanboardHandler["readBatch"]>> {
  return vi.fn<KanboardHandler["readBatch"]>((request: ReadBatchRequest) => {
    const result: ReadBatchResult = {
      searches: [],
      taskTags: new Map(),
      projectUsers: new Map(),
      comments: new Map(),
      subtasks: new Map(),
    };
    for (const search of request.searches ?? []) {
      const ids = [...search.query.matchAll(/\bid:(\d+)/g)].map((m) => Number(m[1]));
      result.searches.push(rows.filter((r) => r.project_id === search.project_id && ids.includes(r.id)));
    }
    for (const id of request.taskTags ?? []) result.taskTags.set(id, rows.find((r) => r.id === id)?.tags ?? []);
    for (const id of request.projectUsers ?? []) result.projectUsers.set(id, []);
    for (const id of request.comments ?? []) result.comments.set(id, []);
    for (const id of request.subtasks ?? []) result.subtasks.set(id, []);
    return Promise.resolve(result);
  });
}
