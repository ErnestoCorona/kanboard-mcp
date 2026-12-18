/**
 * A fake Kanboard JSON-RPC endpoint for the HTTP transport tests.
 *
 * A real `node:http` server on a loopback port: it records every call with the
 * Basic credentials it carried, answers from the data set of the user those
 * credentials belong to, and can hold a call until the test releases it (to
 * interleave two callers). Unknown credentials are answered with HTTP 401, as
 * Kanboard does. A JSON-RPC batch (array body) is answered item by item, each
 * item recorded as its own call; every answer comes only from the data of the
 * user the credentials belong to.
 *
 * Not a test file itself (no `.test.ts`): the HTTP transport tests import it.
 */

import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

/** A Kanboard user of the fake, with the projects and tasks only they can see. */
export interface FakeUser {
  id: number;
  username: string;
  token: string;
  name: string;
  /** Project ids this user is a member of. */
  projectIds: number[];
}

export interface FakeProject {
  id: number;
  name: string;
  identifier: string;
  /** Task titles of the project. */
  tasks: string[];
  /**
   * User id of the assignee of each task, in the order of `tasks`; 0 or no
   * entry: nobody. Only a project with this list honours `assignee:<user id>`
   * and `assignee:me` in `searchTasks` (every task is open); in any other
   * project a search matches every task whatever its query says, except `id:`.
   */
  owners?: readonly number[];
}

/** One JSON-RPC call as the fake received it. */
export interface FakeCall {
  /** Username of the Basic credentials, or `null` when there were none. */
  username: string | null;
  /** API token of the Basic credentials, or `null` when there were none. */
  token: string | null;
  method: string;
  params: Record<string, unknown>;
  /** Request path (with query string) the server called. */
  path: string;
  /** `Host` header the server sent. */
  host: string | undefined;
}

/** A call held back until the test releases it. */
export interface Hold {
  /** Resolves with the call once it has arrived (and is being held). */
  arrived: Promise<FakeCall>;
  /** Let the held call be answered. */
  release: () => void;
}

export interface FakeKanboard {
  /** Base URL to configure as `KANBOARD_URL`. */
  url: string;
  /** Every call received so far, in arrival order. */
  calls: FakeCall[];
  /** Hold the next call that matches until `release()` is called. */
  hold: (match: (call: FakeCall) => boolean) => Hold;
  /** Users known to this fake, by username. */
  users: ReadonlyMap<string, FakeUser>;
  /**
   * How many requests lost their connection before the fake had answered them:
   * the caller cancelled the call (or went away) while it was pending.
   */
  abandoned: () => number;
  close: () => Promise<void>;
}

// ---------------------------------------------------------------------------
// Raw Kanboard shapes (strings, as Kanboard's JSON-RPC sends them)
// ---------------------------------------------------------------------------

function rawUser(user: FakeUser): Record<string, unknown> {
  return {
    id: String(user.id),
    username: user.username,
    name: user.name,
    email: "",
    role: "app-user",
    is_active: "1",
    is_admin: "0",
    avatar_path: null,
  };
}

function rawProject(project: FakeProject): Record<string, unknown> {
  return {
    id: String(project.id),
    name: project.name,
    identifier: project.identifier,
    description: "",
    is_active: "1",
    is_public: "0",
    is_private: "0",
    token: "",
    owner_id: "0",
    default_swimlane: "Default swimlane",
    show_default_swimlane: "1",
    start_date: "0",
    end_date: "0",
    url: `http://kanboard.invalid/project/${String(project.id)}`,
  };
}

function rawTask(project: FakeProject, title: string, index: number): Record<string, unknown> {
  const id = project.id * 100 + index + 1;
  return {
    id: String(id),
    project_id: String(project.id),
    title,
    description: "",
    is_active: "1",
    column_id: "1",
    swimlane_id: "1",
    owner_id: String(project.owners?.[index] ?? 0),
    creator_id: "0",
    category_id: "0",
    color_id: "blue",
    position: String(index + 1),
    priority: "0",
    score: "0",
    reference: "",
    tags: [],
    date_creation: "1700000000",
    date_modification: "1700000000",
    date_due: "0",
    date_started: "0",
    date_moved: "0",
    date_completed: "0",
    url: `http://kanboard.invalid/task/${String(id)}`,
  };
}

/** A `searchTasks` row: the task columns plus the names Kanboard's extended query joins. */
function rawSearchRow(project: FakeProject, title: string, index: number): Record<string, unknown> {
  const { url: _url, tags: _tags, ...columns } = rawTask(project, title, index);
  return {
    nb_comments: "0",
    nb_files: "0",
    nb_subtasks: "0",
    nb_completed_subtasks: "0",
    nb_links: "0",
    nb_external_links: "0",
    is_milestone: null,
    ...columns,
    time_estimated: "0",
    time_spent: "0",
    assignee_username: null,
    assignee_name: null,
    assignee_email: null,
    assignee_avatar_path: null,
    category_name: null,
    category_description: null,
    category_color_id: null,
    column_name: "Backlog",
    column_position: "1",
    swimlane_name: "Default swimlane",
    project_name: project.name,
  };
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

/**
 * Start a fake Kanboard on a random loopback port.
 *
 * @param users - Who may call it; any other credentials get HTTP 401.
 * @param projects - All projects; a user sees only those in `projectIds`.
 */
export async function startFakeKanboard(
  users: readonly FakeUser[],
  projects: readonly FakeProject[],
): Promise<FakeKanboard> {
  const byName = new Map(users.map((u) => [u.username, u]));
  const projectById = new Map(projects.map((p) => [p.id, p]));
  const calls: FakeCall[] = [];
  let abandoned = 0;
  const holds: { match: (call: FakeCall) => boolean; arrived: (call: FakeCall) => void; released: Promise<void> }[] = [];

  function answer(user: FakeUser, method: string, params: Record<string, unknown>): unknown {
    const visible = (id: unknown): FakeProject | undefined => {
      const project = projectById.get(Number(id));
      return project !== undefined && user.projectIds.includes(project.id) ? project : undefined;
    };
    switch (method) {
      case "getMe":
        return rawUser(user);
      case "getMyProjects":
        return user.projectIds.flatMap((id) => {
          const project = projectById.get(id);
          return project === undefined ? [] : [rawProject(project)];
        });
      case "getProjectById": {
        const project = visible(params["project_id"]);
        return project === undefined ? null : rawProject(project);
      }
      case "getAllTasks": {
        const project = visible(params["project_id"]);
        return project === undefined ? [] : project.tasks.map((t, i) => rawTask(project, t, i));
      }
      case "searchTasks": {
        const project = visible(params["project_id"]);
        if (project === undefined) return [];
        const query = typeof params["query"] === "string" ? params["query"] : "";
        const ids = [...query.matchAll(/\bid:(\d+)/g)].map((m) => Number(m[1]));
        // Only where the owners are known: `me` is the caller, as Kanboard resolves it.
        const assignees =
          project.owners === undefined
            ? []
            : [...query.matchAll(/\bassignee:(me|\d+)\b/g)].map((m) => (m[1] === "me" ? user.id : Number(m[1])));
        return project.tasks
          .map((t, i) => rawSearchRow(project, t, i))
          .filter((row) => ids.length === 0 || ids.includes(Number(row["id"])))
          .filter((row) => assignees.length === 0 || assignees.includes(Number(row["owner_id"])));
      }
      case "getTaskTags": {
        // Task ids are project.id * 100 + index + 1 (rawTask).
        const project = visible(Math.floor((Number(params["task_id"]) - 1) / 100));
        return project === undefined ? null : {};
      }
      case "getProjectUsers": {
        const project = visible(params["project_id"]);
        if (project === undefined) return null;
        const members: Record<string, string> = {};
        for (const member of users) {
          if (member.projectIds.includes(project.id)) members[String(member.id)] = member.name || member.username;
        }
        return members;
      }
      case "createComment":
        return 1000 + user.id;
      default:
        return undefined;
    }
  }

  interface Message {
    id?: unknown;
    method?: unknown;
    params?: unknown;
  }

  const server: Server = createServer((req, res) => {
    res.on("close", () => {
      if (!res.writableEnded) abandoned++;
    });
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
      const received: FakeCall[] = messages.map((message) => ({
        username: credentials?.username ?? null,
        token: credentials?.token ?? null,
        method: typeof message.method === "string" ? message.method : "",
        params:
          typeof message.params === "object" && message.params !== null
            ? (message.params as Record<string, unknown>)
            : {},
        path: req.url ?? "",
        host: req.headers.host,
      }));
      calls.push(...received);

      const held = holds.findIndex((h) => received.some((call) => h.match(call)));
      if (held >= 0) {
        const [hold] = holds.splice(held, 1);
        const call = received.find((c) => hold?.match(c) === true);
        if (hold !== undefined && call !== undefined) {
          hold.arrived(call);
          await hold.released;
        }
      }

      const user = credentials === null ? undefined : byName.get(credentials.username);
      if (user === undefined || credentials?.token !== user.token) {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("Unauthorized");
        return;
      }

      const envelopes = messages.map((message, i) => {
        const call = received[i];
        const result = call === undefined ? undefined : answer(user, call.method, call.params);
        return result === undefined
          ? { jsonrpc: "2.0", id: message.id ?? null, error: { code: -32601, message: "Method not found" } }
          : { jsonrpc: "2.0", id: message.id ?? null, result };
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(isBatch ? envelopes : envelopes[0]));
    })();
  });

  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve((server.address() as AddressInfo).port);
    });
  });

  return {
    url: `http://127.0.0.1:${String(port)}`,
    calls,
    users: byName,
    abandoned: () => abandoned,
    hold: (match) => {
      let arrived: (call: FakeCall) => void = () => undefined;
      let release: () => void = () => undefined;
      const arrivedPromise = new Promise<FakeCall>((resolve) => {
        arrived = resolve;
      });
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      holds.push({ match, arrived, released });
      return { arrived: arrivedPromise, release };
    },
    close: () =>
      new Promise((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      }),
  };
}

/** A server that only counts the requests it receives: a host the transport must never call. */
export async function startTrap(): Promise<{ url: string; hits: () => number; close: () => Promise<void> }> {
  let hits = 0;
  const server = createServer((req, res) => {
    hits++;
    req.resume();
    res.writeHead(500);
    res.end();
  });
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
  return {
    url: `http://127.0.0.1:${String(port)}`,
    hits: () => hits,
    close: () =>
      new Promise((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      }),
  };
}
