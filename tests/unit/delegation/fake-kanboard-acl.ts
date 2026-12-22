/**
 * A fake Kanboard JSON-RPC endpoint with Kanboard's access rules, for the tests
 * of delegated mode. A real `node:http` server on a loopback port.
 *
 * What it reproduces of Kanboard v1.2.59 (file names are those of its source):
 *
 * - Authentication (`AuthenticationMiddleware`, `ApiAccessTokenAuth`): username
 *   and API token of an ACTIVE user, otherwise HTTP 401.
 * - Access to a project (`ProjectAuthorization`, `ProjectUserRoleModel`): the
 *   caller's role in it, directly or the highest one through a group. No role
 *   (and a project that does not exist) is HTTP 403. There is no administrator
 *   shortcut. A closed project is still accessible by id.
 * - Access to a task (`TaskAuthorization`): through the project the task is in
 *   NOW. A task id that does not exist is HTTP 403 too.
 * - `getProjectUserRole(project_id, user_id)`: checks the CALLER's access to
 *   the project, then answers for ANY user id: the direct role, else the
 *   highest role through a group, else `""`. It does not look at `is_active`.
 * - `getProjectByIdentifier` / `getProjectByName` answer `false` for a project
 *   that does not exist AND for one the caller may not access
 *   (`ProjectProcedure::formatProjectIfAllowed`).
 * - `getMyProjects`: the ACTIVE projects the caller has a role in.
 * - `getOverdueTasks` is for application administrators (`getApiAccessMap`).
 * - `getAllComments` hides what is above the caller's APPLICATION role
 *   (`CommentProcedure`).
 * - `searchTasks(project_id, query)`: Kanboard's own lexer (`./kanboard-lexer.ts`),
 *   the project forced after the query; `me` is the caller.
 * - A JSON-RPC batch is executed item by item, in order. An item that is denied
 *   ends the whole response with HTTP 403 (the JSON-RPC library does not relay
 *   `AccessDeniedException` per item); `forbiddenInBatch: "item"` answers it as
 *   an item error instead, for a Kanboard that would.
 *
 * For the tests: every call is recorded with its credentials and its position
 * in the HTTP request; `data` can be changed at any time (remove a member, move
 * a task); `beforeCall` runs before each call is executed, also between two
 * items of a batch; `beforeTrip` can hold a whole HTTP request back; `rewrite`
 * replaces the result of a call (to answer what Kanboard never should);
 * `fail` makes a method answer with an HTTP status, a JSON-RPC error or not
 * at all.
 *
 * Not a test file itself (no `.test.ts`).
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tokenizeQuery } from "./kanboard-lexer.js";

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

export type AppRole = "app-user" | "app-manager" | "app-admin";

export interface AclUser {
  id: number;
  username: string;
  token: string;
  name: string;
  /** Application role; default `app-user`. */
  role?: AppRole;
  /** Default `true`. An inactive user cannot authenticate, and keeps its project roles. */
  active?: boolean;
  /** Rewrite what `getMe` answers for this user (to test the check of the service account). */
  getMe?: (raw: Record<string, unknown>) => unknown;
}

export interface AclGroup {
  id: number;
  members: number[];
}

export interface AclProject {
  id: number;
  name: string;
  identifier: string;
  /** Default `true`. A closed project is not in `getMyProjects`. */
  active?: boolean;
  /** Direct roles: user id → role. */
  users?: Record<number, string>;
  /** Group roles: group id → role. */
  groups?: Record<number, string>;
}

export interface AclComment {
  id: number;
  userId: number;
  text: string;
  /** Default `app-user`: visible to everybody. */
  visibility?: AppRole;
}

export interface AclSubtask {
  id: number;
  title: string;
  userId?: number;
  status?: 0 | 1 | 2;
}

export interface AclTask {
  id: number;
  projectId: number;
  title: string;
  ownerId?: number;
  creatorId?: number;
  /** Epoch seconds; 0 or unset = no due date. In the past = overdue while the task is open. */
  due?: number;
  closed?: boolean;
  tags?: string[];
  comments?: AclComment[];
  subtasks?: AclSubtask[];
}

export interface AclData {
  users: AclUser[];
  groups: AclGroup[];
  projects: AclProject[];
  tasks: AclTask[];
}

/** One JSON-RPC call as the fake received it. */
export interface AclCall {
  /** Username of the Basic credentials, or `null` when there were none. */
  username: string | null;
  token: string | null;
  method: string;
  params: Record<string, unknown>;
  /** Number of the HTTP request (1, 2, ...) the call came in. */
  trip: number;
  /** Position of the call in its HTTP request (0 for a single call). */
  index: number;
  /** Whether the HTTP request was a JSON-RPC batch. */
  batch: boolean;
}

/** How {@link FakeKanboardAcl.fail} makes a method fail. */
export type Failure =
  | { http: number }
  | { rpc: { code: number; message: string } }
  /** No answer at all: the request stays open until the fake is closed. */
  | "hang";

export interface FakeKanboardAcl {
  /** Base URL to configure as `KANBOARD_URL`. */
  url: string;
  /** The data the fake answers from; change it at any time. */
  data: AclData;
  /** Every call received so far, in arrival order. */
  calls: AclCall[];
  /** The methods of every HTTP request received so far: one entry per round trip. */
  trips: string[][];
  /** Runs before each call is executed, also between two items of one batch. */
  beforeCall: ((call: AclCall) => void) | undefined;
  /** Awaited once per HTTP request, before anything of it is executed: hold a request back with it. */
  beforeTrip: ((calls: readonly AclCall[]) => Promise<void> | void) | undefined;
  /** Replaces the result of a call that was executed; return `result` to leave it alone. */
  rewrite: ((call: AclCall, result: unknown) => unknown) | undefined;
  /** How a denied item of a batch is answered. Default `"http"` (the whole response is HTTP 403). */
  forbiddenInBatch: "http" | "item";
  /** Make every request that contains `method` fail; returns the function that ends it. */
  fail: (method: string, failure: Failure) => () => void;
  close: () => Promise<void>;
}

// ---------------------------------------------------------------------------
// Access rules
// ---------------------------------------------------------------------------

/** `JsonRPC\Exception\AccessDeniedException`: ends the request with HTTP 403. */
class AccessDenied extends Error {}

const ROLE_ORDER = ["project-viewer", "project-member", "project-manager"];

/** `ProjectUserRoleModel::getUserRole`: the direct role, else the highest through a group, else `""`. */
export function projectRole(data: AclData, projectId: number, userId: number): string {
  const project = data.projects.find((p) => p.id === projectId);
  if (project === undefined) return "";
  const direct = project.users?.[userId];
  if (direct !== undefined && direct !== "") return direct;
  const viaGroups = data.groups
    .filter((group) => group.members.includes(userId))
    .flatMap((group) => {
      const role = project.groups?.[group.id];
      return role === undefined || role === "" ? [] : [role];
    });
  if (viaGroups.length === 0) return "";
  return viaGroups.reduce((best, role) => (ROLE_ORDER.indexOf(role) > ROLE_ORDER.indexOf(best) ? role : best));
}

const appRole = (user: AclUser): AppRole => user.role ?? "app-user";

// ---------------------------------------------------------------------------
// Raw Kanboard shapes (numbers as strings, as Kanboard's JSON-RPC sends them)
// ---------------------------------------------------------------------------

function rawUser(user: AclUser): Record<string, unknown> {
  return {
    id: user.id,
    username: user.username,
    name: user.name,
    email: `${user.username}@kanboard.invalid`,
    role: appRole(user),
    is_active: user.active === false ? "0" : "1",
    is_ldap_user: false,
    twofactor_activated: false,
    avatar_path: null,
  };
}

function rawProject(project: AclProject): Record<string, unknown> {
  return {
    id: String(project.id),
    name: project.name,
    identifier: project.identifier,
    description: `Description of ${project.name}`,
    is_active: project.active === false ? "0" : "1",
    is_public: "0",
    is_private: "0",
    token: "",
    owner_id: "0",
    default_swimlane: "Default swimlane",
    show_default_swimlane: "1",
    start_date: "0",
    end_date: "0",
    url: { board: "", list: "" },
  };
}

function rawTask(task: AclTask): Record<string, unknown> {
  return {
    id: String(task.id),
    project_id: String(task.projectId),
    title: task.title,
    description: `Description of ${task.title}`,
    is_active: task.closed === true ? "0" : "1",
    column_id: String(task.projectId * 10 + 1),
    swimlane_id: String(task.projectId * 10 + 1),
    owner_id: String(task.ownerId ?? 0),
    creator_id: String(task.creatorId ?? 0),
    category_id: "0",
    color_id: "blue",
    position: "1",
    priority: "0",
    score: "0",
    reference: "",
    date_creation: "1700000000",
    date_modification: "1700000000",
    date_due: String(task.due ?? 0),
    date_started: "0",
    date_moved: "0",
    date_completed: "0",
    url: "",
  };
}

function rawSearchRow(data: AclData, task: AclTask): Record<string, unknown> {
  const owner = data.users.find((u) => u.id === task.ownerId);
  const project = data.projects.find((p) => p.id === task.projectId);
  const { url: _url, ...columns } = rawTask(task);
  return {
    ...columns,
    nb_comments: String(task.comments?.length ?? 0),
    nb_subtasks: String(task.subtasks?.length ?? 0),
    nb_completed_subtasks: String(task.subtasks?.filter((s) => s.status === 2).length ?? 0),
    nb_files: "0",
    nb_links: "0",
    time_estimated: "0",
    time_spent: "0",
    assignee_username: owner?.username ?? null,
    assignee_name: owner?.name ?? null,
    assignee_email: owner === undefined ? null : `${owner.username}@kanboard.invalid`,
    category_name: null,
    column_name: `Backlog of ${project?.name ?? "?"}`,
    swimlane_name: "Default swimlane",
    project_name: project?.name ?? null,
  };
}

function rawOverdue(data: AclData, task: AclTask): Record<string, unknown> {
  const project = data.projects.find((p) => p.id === task.projectId);
  return {
    id: String(task.id),
    title: task.title,
    date_due: String(task.due ?? 0),
    project_id: String(task.projectId),
    project_name: project?.name ?? null,
    owner_id: String(task.ownerId ?? 0),
    creator_id: String(task.creatorId ?? 0),
  };
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

/** One value of `assignee:` / `creator:`: a user id, `me`, `nobody`, `anybody`, or part of a name. */
function matchesPerson(data: AclData, value: string, userId: number | undefined, callerId: number): boolean {
  const id = userId ?? 0;
  if (/^[0-9]+$/.test(value)) return id === Number(value);
  if (value === "me") return id === callerId;
  if (value === "nobody") return id === 0;
  if (value === "anybody") return id > 0;
  const user = data.users.find((u) => u.id === id);
  const needle = value.toLowerCase();
  return user !== undefined && (user.username.toLowerCase().includes(needle) || user.name.toLowerCase().includes(needle));
}

/** `TaskProcedure::searchTasks`: the query's filters, then the project, always. */
function search(data: AclData, projectId: number, query: string, callerId: number): AclTask[] {
  const filters = tokenizeQuery(query);
  const any = (attribute: string, test: (value: string) => boolean): boolean => {
    const values = filters.get(attribute);
    return values === undefined || values.some(test);
  };
  return data.tasks.filter(
    (task) =>
      task.projectId === projectId &&
      any("id", (v) => task.id === Number(v)) &&
      any("status", (v) => (v === "open" ? task.closed !== true : v === "closed" ? task.closed === true : true)) &&
      any("assignee", (v) => matchesPerson(data, v, task.ownerId, callerId)) &&
      any("creator", (v) => matchesPerson(data, v, task.creatorId, callerId)) &&
      any("subtask:assignee", (v) => (task.subtasks ?? []).some((s) => matchesPerson(data, v, s.userId, callerId))) &&
      any("tag", (v) => (task.tags ?? []).includes(v)) &&
      // `project:` can only narrow: the project of the call is applied whatever the query says.
      any("project", (v) => {
        const project = data.projects.find((p) => p.id === task.projectId);
        return /^[0-9]+$/.test(v) ? task.projectId === Number(v) : project?.name === v;
      }) &&
      any("title", (v) => task.title.toLowerCase().includes(v.toLowerCase())),
  );
}

// ---------------------------------------------------------------------------
// Procedures
// ---------------------------------------------------------------------------

function isOverdue(task: AclTask, now: number): boolean {
  return task.closed !== true && task.due !== undefined && task.due > 0 && task.due < now;
}

/** Execute one procedure as `caller`. `undefined` = the method does not exist. */
function execute(data: AclData, caller: AclUser, method: string, params: Record<string, unknown>): unknown {
  const requireProject = (id: unknown): AclProject => {
    const projectId = Number(id);
    const project = data.projects.find((p) => p.id === projectId);
    // `ProjectAuthorization`: no role, no access. A project that does not exist has no roles.
    if (project === undefined || projectRole(data, projectId, caller.id) === "") throw new AccessDenied();
    return project;
  };
  const requireTask = (id: unknown): AclTask => {
    const task = data.tasks.find((t) => t.id === Number(id));
    // `TaskAuthorization`: the project the task is in now; a task that does not exist is denied too.
    if (task === undefined) throw new AccessDenied();
    requireProject(task.projectId);
    return task;
  };
  const projectIfAllowed = (project: AclProject | undefined): unknown =>
    project === undefined || projectRole(data, project.id, caller.id) === "" ? false : rawProject(project);
  const now = Math.floor(Date.now() / 1000);

  switch (method) {
    case "getVersion":
      return "1.2.59";
    case "getMe": {
      const raw = rawUser(caller);
      return caller.getMe === undefined ? raw : caller.getMe(raw);
    }
    case "getMyProjects":
      return data.projects
        .filter((p) => p.active !== false && projectRole(data, p.id, caller.id) !== "")
        .map(rawProject);
    case "getProjectById":
      return rawProject(requireProject(params["project_id"]));
    case "getProjectByIdentifier":
      return projectIfAllowed(data.projects.find((p) => p.identifier === params["identifier"]));
    case "getProjectByName":
      return projectIfAllowed(data.projects.find((p) => p.name === params["name"]));
    case "getProjectUserRole":
      requireProject(params["project_id"]);
      return projectRole(data, Number(params["project_id"]), Number(params["user_id"]));
    case "getProjectUsers": {
      const project = requireProject(params["project_id"]);
      const members: Record<string, string> = {};
      for (const user of data.users) {
        if (projectRole(data, project.id, user.id) !== "") members[String(user.id)] = user.name || user.username;
      }
      return members;
    }
    case "getColumns": {
      const project = requireProject(params["project_id"]);
      return [
        { id: String(project.id * 10 + 1), project_id: String(project.id), title: `Backlog of ${project.name}`, position: "1", task_limit: "0", description: "", hide_in_dashboard: "0" },
        { id: String(project.id * 10 + 2), project_id: String(project.id), title: `Done of ${project.name}`, position: "2", task_limit: "0", description: "", hide_in_dashboard: "0" },
      ];
    }
    case "getAllCategories": {
      const project = requireProject(params["project_id"]);
      return [{ id: String(project.id * 10 + 1), project_id: String(project.id), name: `Category of ${project.name}`, color_id: "" }];
    }
    case "getTagsByProject": {
      // The project's own tags; Kanboard's global ones (project 0) are not in it.
      const project = requireProject(params["project_id"]);
      return [{ id: project.id * 10 + 1, name: `Tag of ${project.name}`, project_id: project.id, color_id: null }];
    }
    case "getActiveSwimlanes": {
      const project = requireProject(params["project_id"]);
      return [{ id: String(project.id * 10 + 1), project_id: String(project.id), name: `Swimlane of ${project.name}`, description: "", position: "1", is_active: "1" }];
    }
    case "getAllTasks": {
      const project = requireProject(params["project_id"]);
      const open = Number(params["status_id"] ?? 1) === 1;
      return data.tasks.filter((t) => t.projectId === project.id && (t.closed !== true) === open).map(rawTask);
    }
    case "searchTasks": {
      const project = requireProject(params["project_id"]);
      const query = typeof params["query"] === "string" ? params["query"] : "";
      return search(data, project.id, query, caller.id).map((t) => rawSearchRow(data, t));
    }
    case "getOverdueTasksByProject": {
      const project = requireProject(params["project_id"]);
      return data.tasks.filter((t) => t.projectId === project.id && isOverdue(t, now)).map((t) => rawOverdue(data, t));
    }
    case "getMyOverdueTasks":
      return data.tasks.filter((t) => t.ownerId === caller.id && isOverdue(t, now)).map((t) => rawOverdue(data, t));
    case "getOverdueTasks":
      // `getApiAccessMap`: application administrators only.
      if (appRole(caller) !== "app-admin") throw new AccessDenied();
      return data.tasks.filter((t) => isOverdue(t, now)).map((t) => rawOverdue(data, t));
    case "getTask":
      return rawTask(requireTask(params["task_id"]));
    case "getTaskTags": {
      const task = requireTask(params["task_id"]);
      return Object.fromEntries((task.tags ?? []).map((tag, i) => [String(task.id * 10 + i), tag]));
    }
    case "getAllComments": {
      const task = requireTask(params["task_id"]);
      const role = appRole(caller);
      return (task.comments ?? [])
        .filter((comment) => {
          const visibility = comment.visibility ?? "app-user";
          if (role === "app-manager" && visibility === "app-admin") return false;
          if (role === "app-user" && visibility !== "app-user") return false;
          return true;
        })
        .map((comment) => {
          const author = data.users.find((u) => u.id === comment.userId);
          return {
            id: String(comment.id),
            task_id: String(task.id),
            user_id: String(comment.userId),
            date_creation: "1700000000",
            date_modification: "1700000000",
            comment: comment.text,
            reference: "",
            visibility: comment.visibility ?? "app-user",
            username: author?.username ?? null,
            name: author?.name ?? null,
            email: author === undefined ? null : `${author.username}@kanboard.invalid`,
            avatar_path: null,
          };
        });
    }
    case "getAllSubtasks": {
      const task = requireTask(params["task_id"]);
      return (task.subtasks ?? []).map((subtask, i) => ({
        id: String(subtask.id),
        task_id: String(task.id),
        title: subtask.title,
        status: String(subtask.status ?? 0),
        user_id: String(subtask.userId ?? 0),
        time_estimated: "0",
        time_spent: "0",
        position: String(i + 1),
      }));
    }
    // Writes: only so that a test can prove none of them is ever reached.
    case "createComment":
    case "createTask":
    case "updateTask":
    case "removeTask":
    case "closeTask":
      return 1;
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

function credentialsOf(req: IncomingMessage): { username: string; token: string } | null {
  const header = req.headers.authorization;
  if (header?.startsWith("Basic ") !== true) return null;
  const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  if (colon < 0) return null;
  return { username: decoded.slice(0, colon), token: decoded.slice(colon + 1) };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

interface Message {
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

/** Start a fake Kanboard with ACL on a random loopback port. */
export async function startFakeKanboardAcl(data: AclData): Promise<FakeKanboardAcl> {
  const calls: AclCall[] = [];
  const trips: string[][] = [];
  const failures: { method: string; failure: Failure }[] = [];
  const hanging = new Set<ServerResponse>();

  const fake: FakeKanboardAcl = {
    url: "",
    data,
    calls,
    trips,
    beforeCall: undefined,
    beforeTrip: undefined,
    rewrite: undefined,
    forbiddenInBatch: "http",
    fail: (method, failure) => {
      const entry = { method, failure };
      failures.push(entry);
      return () => {
        const at = failures.indexOf(entry);
        if (at >= 0) failures.splice(at, 1);
      };
    },
    close: () =>
      new Promise((resolve) => {
        for (const res of hanging) res.destroy();
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      }),
  };

  const server: Server = createServer((req, res) => {
    void (async (): Promise<void> => {
      const text = await readBody(req);
      const credentials = credentialsOf(req);
      let body: unknown = {};
      try {
        body = JSON.parse(text);
      } catch {
        /* recorded with an empty method below */
      }
      const isBatch = Array.isArray(body);
      const messages: Message[] = (isBatch ? (body as unknown[]) : [body]).map((m) =>
        typeof m === "object" && m !== null ? (m as Message) : {},
      );
      const trip = trips.length + 1;
      const received: AclCall[] = messages.map((message, index) => ({
        username: credentials?.username ?? null,
        token: credentials?.token ?? null,
        method: typeof message.method === "string" ? message.method : "",
        params:
          typeof message.params === "object" && message.params !== null
            ? (message.params as Record<string, unknown>)
            : {},
        trip,
        index,
        batch: isBatch,
      }));
      trips.push(received.map((call) => call.method));
      calls.push(...received);

      await fake.beforeTrip?.(received);

      const failing = failures.find((f) => received.some((call) => call.method === f.method));
      if (failing?.failure === "hang") {
        hanging.add(res);
        return;
      }
      if (failing !== undefined && typeof failing.failure === "object" && "http" in failing.failure) {
        send(res, failing.failure.http, { error: "failure" });
        return;
      }

      const caller =
        credentials === null
          ? undefined
          : fake.data.users.find(
              (u) => u.username === credentials.username && u.token === credentials.token && u.active !== false,
            );
      if (caller === undefined) {
        send(res, 401, { jsonrpc: "2.0", error: { code: 401, message: "Unauthorized" }, id: null });
        return;
      }

      const envelopes: unknown[] = [];
      for (const [i, message] of messages.entries()) {
        const call = received[i];
        if (call === undefined) continue;
        const id = message.id ?? null;
        fake.beforeCall?.(call);
        if (failing !== undefined && typeof failing.failure === "object" && "rpc" in failing.failure && call.method === failing.method) {
          envelopes.push({ jsonrpc: "2.0", id, error: failing.failure.rpc });
          continue;
        }
        try {
          const executed = execute(fake.data, caller, call.method, call.params);
          const result = executed === undefined || fake.rewrite === undefined ? executed : fake.rewrite(call, executed);
          envelopes.push(
            result === undefined
              ? { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } }
              : { jsonrpc: "2.0", id, result },
          );
        } catch (err) {
          if (!(err instanceof AccessDenied)) throw err;
          const denied = { jsonrpc: "2.0", error: { code: 403, message: "Forbidden" } };
          if (isBatch && fake.forbiddenInBatch === "item") {
            envelopes.push({ ...denied, id });
            continue;
          }
          // The exception leaves the batch: what was executed before it is not answered.
          send(res, 403, { ...denied, id: null });
          return;
        }
      }
      send(res, 200, isBatch ? envelopes : envelopes[0]);
    })();
  });

  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
  fake.url = `http://127.0.0.1:${String(port)}`;
  return fake;
}
