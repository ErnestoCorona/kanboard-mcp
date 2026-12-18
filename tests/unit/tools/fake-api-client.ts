/**
 * An in-memory Kanboard JSON-RPC API for tool tests that run the REAL
 * `KanboardHandler` (decoders, batch, URL building) instead of a vi.fn handler.
 *
 * `call` and `batch` answer from raw rows shaped as Kanboard v1.2.59 returns
 * them (numbers as strings, LEFT JOIN columns null when unset):
 * - `getTask` / `getAllTasks`: `tasks.*` + `url` (+ `color`), no names
 *   (TaskProcedure + TaskApiFormatter).
 * - `searchTasks`: the columns of `TaskFinderModel::getExtendedQuery()` — joined
 *   names, counters, `assignee_email` / `assignee_avatar_path`, no `url`, no tags.
 * - `getMyOverdueTasks` / `getOverdueTasks` / `getOverdueTasksByProject`: the
 *   columns of `getOverdueTasksQuery()` only.
 * - `getTaskTags`: `{tag_id: name}`; `getProjectUsers`: `{user_id: name ?: username}`.
 * - `getAllComments`: `CommentModel::getAll()` columns (`comment`, `email`, `avatar_path`).
 *
 * Not a test file itself (no `.test.ts`).
 */

import { KanboardHandler } from "../../../src/handler/kanboard.js";
import type { ApiClient } from "../../../src/handler/api-client.js";
import type { BatchCall, BatchResult } from "../../../src/shared/types.js";
import { createLogger } from "../../../src/shared/logger.js";

/** KANBOARD_URL of the fake (no trailing slash). */
export const BASE_URL = "https://kb.example.com/kanboard";

/** Kanboard's `application_url`: the absolute base of the URLs Kanboard itself returns. */
export const PUBLIC_URL = "https://public.example.com";

export interface FakeUser {
  id: number;
  username: string;
  name: string;
  email: string;
}

export interface FakeProject {
  id: number;
  name: string;
  identifier: string;
  /** Public-access token: must never reach a tool result. */
  token: string;
  /** `url` as Kanboard returns it; default: absolute board/list/public_board URLs. */
  url?: unknown;
  /** User ids of the members (direct or by group). */
  members: number[];
}

export interface FakeTask {
  id: number;
  project_id: number;
  title: string;
  is_active?: 0 | 1;
  column_id?: number;
  swimlane_id?: number;
  owner_id?: number;
  creator_id?: number;
  category_id?: number;
  /** Epoch seconds; 0 = none. */
  date_due?: number;
  /** `url` that getTask / getAllTasks return; `null` = Kanboard returns none. */
  url?: string | null;
  tags?: Record<string, string>;
  nb_comments?: number;
  nb_subtasks?: number;
  nb_completed_subtasks?: number;
  time_estimated?: number;
  time_spent?: number;
}

export interface FakeComment {
  id: number;
  user_id: number;
  comment: string;
  date_creation: number;
  date_modification: number;
  visibility?: string;
}

export interface FakeData {
  me: FakeUser;
  users: FakeUser[];
  projects: FakeProject[];
  columns: Record<number, string>;
  swimlanes: Record<number, string>;
  categories: Record<number, string>;
  tasks: FakeTask[];
  comments?: Record<number, FakeComment[]>;
  subtasks?: Record<number, Record<string, unknown>[]>;
}

/** One HTTP round trip the handler made. */
export interface RoundTrip {
  kind: "call" | "batch";
  methods: string[];
  params: unknown[];
}

/** Replace the answer of one method (single call or batch item). */
export type Override = (params: Record<string, unknown>) => unknown;

/** A batch item answered with a JSON-RPC error instead of a result. */
export interface ItemError {
  code: number;
  message: string;
}

export interface FakeApi {
  apiClient: ApiClient;
  handler: KanboardHandler;
  trips: RoundTrip[];
  /** Answer `method` with `fn(params)` from now on. */
  override: (method: string, fn: Override) => void;
  /** Answer `method` in a batch with a JSON-RPC error item from now on. */
  failInBatch: (method: string, error: ItemError) => void;
  /** Methods of every call (single and batch items) in order. */
  methods: () => string[];
}

// ---------------------------------------------------------------------------
// Raw row builders (Kanboard v1.2.59 shapes)
// ---------------------------------------------------------------------------

const s = (n: number | undefined): string => String(n ?? 0);

function rawUser(user: FakeUser): Record<string, unknown> {
  return {
    id: String(user.id),
    username: user.username,
    name: user.name,
    email: user.email,
    role: "app-user",
    is_active: "1",
    is_admin: "0",
    avatar_path: null,
  };
}

function rawProject(project: FakeProject): Record<string, unknown> {
  const url =
    project.url !== undefined
      ? project.url
      : {
          board: `${PUBLIC_URL}/?controller=BoardViewController&action=show&project_id=${String(project.id)}`,
          list: `${PUBLIC_URL}/?controller=TaskListController&action=show&project_id=${String(project.id)}`,
          public_board: `${PUBLIC_URL}/?controller=BoardViewController&action=readonly&token=${project.token}`,
          rss_feed: `${PUBLIC_URL}/?controller=FeedController&action=project&token=${project.token}`,
          ical_feed: `${PUBLIC_URL}/?controller=ICalendarController&action=project&token=${project.token}`,
        };
  return {
    id: String(project.id),
    name: project.name,
    identifier: project.identifier,
    description: null,
    is_active: "1",
    is_public: "1",
    is_private: "0",
    token: project.token,
    owner_id: "0",
    default_swimlane: "Default swimlane",
    show_default_swimlane: "1",
    start_date: "0",
    end_date: "0",
    url,
  };
}

/** `tasks.*` columns (getTask / getAllTasks, before TaskApiFormatter). */
function rawTaskColumns(task: FakeTask): Record<string, unknown> {
  return {
    id: String(task.id),
    title: task.title,
    description: "",
    date_creation: "1700000000",
    color_id: "blue",
    project_id: String(task.project_id),
    column_id: s(task.column_id),
    owner_id: s(task.owner_id),
    position: "1",
    is_active: String(task.is_active ?? 1),
    date_completed: null,
    score: "0",
    date_due: s(task.date_due),
    category_id: s(task.category_id),
    creator_id: s(task.creator_id),
    date_modification: "1700000500",
    reference: "",
    date_started: "0",
    time_spent: String(task.time_spent ?? 0),
    time_estimated: String(task.time_estimated ?? 0),
    swimlane_id: s(task.swimlane_id),
    date_moved: "1700000000",
    recurrence_status: "0",
    recurrence_trigger: "0",
    recurrence_factor: "0",
    recurrence_timeframe: "0",
    recurrence_basedate: "0",
    recurrence_parent: null,
    recurrence_child: null,
    priority: "0",
    external_provider: null,
    external_uri: null,
  };
}

export function createFakeApi(data: FakeData): FakeApi {
  const trips: RoundTrip[] = [];
  const overrides = new Map<string, Override>();
  const batchErrors = new Map<string, ItemError>();

  const userById = (id: number | undefined): FakeUser | undefined =>
    id === undefined || id === 0 ? undefined : data.users.find((u) => u.id === id);
  const projectById = (id: unknown): FakeProject | undefined =>
    data.projects.find((p) => p.id === Number(id));
  const taskById = (id: unknown): FakeTask | undefined => data.tasks.find((t) => t.id === Number(id));

  function withUrl(task: FakeTask): Record<string, unknown> {
    const row = rawTaskColumns(task);
    if (task.url !== null) {
      row["url"] = task.url ?? `${PUBLIC_URL}/?controller=TaskViewController&action=show&task_id=${String(task.id)}`;
    }
    row["color"] = { name: "Blue", background: "rgb(219, 235, 255)", border: "rgb(168, 207, 255)" };
    return row;
  }

  function extendedRow(task: FakeTask): Record<string, unknown> {
    const owner = userById(task.owner_id);
    const project = projectById(task.project_id);
    const category = task.category_id !== undefined ? data.categories[task.category_id] : undefined;
    const column = task.column_id !== undefined ? data.columns[task.column_id] : undefined;
    const swimlane = task.swimlane_id !== undefined ? data.swimlanes[task.swimlane_id] : undefined;
    return {
      nb_comments: String(task.nb_comments ?? 0),
      nb_files: "0",
      nb_subtasks: String(task.nb_subtasks ?? 0),
      nb_completed_subtasks: String(task.nb_completed_subtasks ?? 0),
      nb_links: "0",
      nb_external_links: "0",
      is_milestone: null,
      ...rawTaskColumns(task),
      assignee_username: owner?.username ?? null,
      assignee_name: owner?.name ?? null,
      assignee_email: owner?.email ?? null,
      assignee_avatar_path: null,
      category_name: category ?? null,
      category_description: category === undefined ? null : "",
      category_color_id: null,
      column_name: column ?? null,
      column_position: column === undefined ? null : "1",
      swimlane_name: swimlane ?? null,
      project_name: project?.name ?? null,
    };
  }

  function overdueRow(task: FakeTask): Record<string, unknown> {
    const owner = userById(task.owner_id);
    return {
      id: String(task.id),
      title: task.title,
      date_due: s(task.date_due),
      project_id: String(task.project_id),
      creator_id: s(task.creator_id),
      owner_id: s(task.owner_id),
      project_name: projectById(task.project_id)?.name ?? null,
      assignee_username: owner?.username ?? null,
      assignee_name: owner?.name ?? null,
    };
  }

  const isOverdue = (t: FakeTask): boolean =>
    (t.is_active ?? 1) === 1 && t.date_due !== undefined && t.date_due > 0 && t.date_due < 1_800_000_000;

  /** Enough of Kanboard's search syntax for the tests: id:, status:, assignee:me; the rest matches all. */
  function search(projectId: number, query: string): Record<string, unknown>[] {
    const ids = [...query.matchAll(/\bid:(\d+)/g)].map((m) => Number(m[1]));
    const status = /\bstatus:(open|closed)/.exec(query)?.[1];
    const mine = /\bassignee:me\b/.test(query);
    return data.tasks
      .filter((t) => t.project_id === projectId)
      .filter((t) => ids.length === 0 || ids.includes(t.id))
      .filter((t) => status === undefined || (t.is_active ?? 1) === (status === "open" ? 1 : 0))
      .filter((t) => !mine || t.owner_id === data.me.id)
      .map(extendedRow);
  }

  function answer(method: string, params: Record<string, unknown>): unknown {
    const override = overrides.get(method);
    if (override !== undefined) return override(params);
    switch (method) {
      case "getMe":
        return rawUser(data.me);
      case "getMyProjects":
        return data.projects.filter((p) => p.members.includes(data.me.id)).map(rawProject);
      case "getProjectById": {
        const project = projectById(params["project_id"]);
        return project === undefined ? null : rawProject(project);
      }
      case "getProjectByIdentifier": {
        const project = data.projects.find((p) => p.identifier === params["identifier"]);
        return project === undefined ? null : rawProject(project);
      }
      case "getTask": {
        const task = taskById(params["task_id"]);
        return task === undefined ? null : withUrl(task);
      }
      case "getAllTasks":
        return data.tasks
          .filter((t) => t.project_id === Number(params["project_id"]))
          .filter((t) => (t.is_active ?? 1) === Number(params["status_id"]))
          .map(withUrl);
      case "searchTasks":
        return search(Number(params["project_id"]), String(params["query"]));
      case "getMyOverdueTasks":
        return data.tasks.filter((t) => isOverdue(t) && t.owner_id === data.me.id).map(overdueRow);
      case "getOverdueTasks":
        return data.tasks.filter(isOverdue).map(overdueRow);
      case "getOverdueTasksByProject":
        return data.tasks
          .filter((t) => isOverdue(t) && t.project_id === Number(params["project_id"]))
          .map(overdueRow);
      case "getTaskTags":
        return taskById(params["task_id"])?.tags ?? {};
      case "getProjectUsers": {
        const project = projectById(params["project_id"]);
        if (project === undefined) return false;
        const dict: Record<string, string> = {};
        for (const id of project.members) {
          const user = userById(id);
          if (user !== undefined) dict[String(id)] = user.name !== "" ? user.name : user.username;
        }
        return dict;
      }
      case "getAllComments":
        return (data.comments?.[Number(params["task_id"])] ?? []).map((c) => {
          const author = userById(c.user_id);
          return {
            id: String(c.id),
            date_creation: String(c.date_creation),
            date_modification: String(c.date_modification),
            task_id: String(params["task_id"]),
            user_id: String(c.user_id),
            comment: c.comment,
            visibility: c.visibility ?? "app-user",
            username: author?.username ?? null,
            name: author?.name ?? null,
            email: author?.email ?? null,
            avatar_path: author === undefined ? null : `avatars/${String(author.id)}.png`,
          };
        });
      case "getAllSubtasks":
        return data.subtasks?.[Number(params["task_id"])] ?? [];
      default:
        throw new Error(`fake-api-client: no answer for ${method}`);
    }
  }

  const apiClient = {
    baseUrl: BASE_URL,
    call: (method: string, params?: unknown): Promise<unknown> => {
      trips.push({ kind: "call", methods: [method], params: [params] });
      try {
        return Promise.resolve(answer(method, (params ?? {}) as Record<string, unknown>));
      } catch (err) {
        return Promise.reject(err instanceof Error ? err : new Error(String(err)));
      }
    },
    batch: (calls: BatchCall[]): Promise<BatchResult<unknown>[]> => {
      trips.push({ kind: "batch", methods: calls.map((c) => c.method), params: calls.map((c) => c.params) });
      return Promise.resolve(
        calls.map((c): BatchResult<unknown> => {
          const error = batchErrors.get(c.method);
          if (error !== undefined) return { ok: false, index: c.id, error };
          return { ok: true, index: c.id, result: answer(c.method, c.params as Record<string, unknown>) };
        }),
      );
    },
  } as unknown as ApiClient;

  const handler = new KanboardHandler({
    apiClient,
    logger: createLogger({ level: "silent" }),
    eagerGetMe: false,
  });

  return {
    apiClient,
    handler,
    trips,
    override: (method, fn) => {
      overrides.set(method, fn);
    },
    failInBatch: (method, error) => {
      batchErrors.set(method, error);
    },
    methods: () => trips.flatMap((t) => t.methods),
  };
}

// ---------------------------------------------------------------------------
// A default data set
// ---------------------------------------------------------------------------

export const ALICE: FakeUser = { id: 3, username: "alice", name: "Alice Doe", email: "alice@example.com" };
export const BOB: FakeUser = { id: 4, username: "bob", name: "", email: "bob@example.com" };
export const CAROL: FakeUser = { id: 5, username: "carol", name: "Carol Roe", email: "carol@example.com" };

/** Project 12 "Website" (ALICE, BOB, CAROL), project 13 "Ops" (ALICE). */
export function defaultData(overrides: Partial<FakeData> = {}): FakeData {
  return {
    me: ALICE,
    users: [ALICE, BOB, CAROL],
    projects: [
      { id: 12, name: "Website", identifier: "WEB", token: "pub-token-12", members: [3, 4, 5] },
      { id: 13, name: "Ops", identifier: "OPS", token: "pub-token-13", members: [3] },
    ],
    columns: { 1: "Backlog", 2: "Doing" },
    swimlanes: { 1: "Default swimlane" },
    categories: { 7: "Bug" },
    tasks: [
      {
        id: 101,
        project_id: 12,
        title: "Fix login",
        column_id: 2,
        swimlane_id: 1,
        owner_id: 3,
        creator_id: 5,
        category_id: 7,
        date_due: 1_700_100_000,
        tags: { "1": "auth", "2": "urgent" },
        nb_comments: 2,
        nb_subtasks: 3,
        nb_completed_subtasks: 1,
        time_estimated: 4,
        time_spent: 1.5,
      },
      {
        id: 102,
        project_id: 12,
        title: "Write docs",
        column_id: 1,
        swimlane_id: 1,
        owner_id: 4,
        creator_id: 4,
        url: "/kanboard/?controller=TaskViewController&action=show&task_id=102",
      },
      { id: 103, project_id: 12, title: "Old closed task", is_active: 0, column_id: 1, swimlane_id: 1 },
      { id: 201, project_id: 13, title: "Rotate keys", column_id: 1, swimlane_id: 1, owner_id: 3, date_due: 1_700_200_000 },
    ],
    comments: {
      101: [
        { id: 900, user_id: 5, comment: "First!", date_creation: 1_700_000_100, date_modification: 1_700_000_100 },
        { id: 901, user_id: 4, comment: "Second", date_creation: 1_700_000_200, date_modification: 1_700_000_300 },
      ],
    },
    subtasks: {
      101: [
        { id: "50", task_id: "101", title: "Reproduce", status: "2", user_id: "3", time_estimated: "1", time_spent: "1", position: "1", username: "alice", name: "Alice Doe" },
      ],
    },
    ...overrides,
  };
}

/** Build `count` tasks in project 12 with ids 1001.. (for pagination tests). */
export function manyTasks(count: number): FakeTask[] {
  return Array.from({ length: count }, (_, i) => ({
    id: 1001 + i,
    project_id: 12,
    title: `Task ${String(i + 1)}`,
    column_id: 1,
    swimlane_id: 1,
    owner_id: 3,
    creator_id: 3,
  }));
}
