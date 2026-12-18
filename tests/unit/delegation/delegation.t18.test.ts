/**
 * End-to-end tests of T18 for delegated mode (log entries L33 and L34): the
 * real HTTP transport in front of the fake Kanboard with ACL (`./harness.ts`).
 *
 * - (a) A task (or project) lookup whose answer was dropped because it is
 *   larger than this server reads answers like one that does not exist (S32).
 * - (b) Whatever a read addressed by a task id brings back, data or an error,
 *   is released only once the lookup after it places the task in a visible
 *   project; otherwise the one not-found text.
 * - (d) A 403 that Kanboard reports for one item of a batch is mapped by the
 *   item: a project-scoped one is the project not found.
 * - The access line says whether Kanboard accepted the credentials (S36).
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { VisibilityCache } from "../../../src/delegation/visibility.js";
import type { HttpLimits } from "../../../src/transports/http.js";
import { ANNA, DELEGATES, NOT_FOR_ANNA, P1, P2, PAULA, SERVICE } from "./fixtures.js";
import { INITIALIZE, headersOf, post, startHarness, type Caller, type Harness, type RunningServer } from "./harness.js";

const FOR_ANNA: Caller = { user: SERVICE, onBehalfOf: ANNA.id };
const PROJECT_NOT_FOUND = "NOT_FOUND: Project not found.";
const taskNotFound = (id: number): string => `NOT_FOUND: Task ${String(id)} not found.`;
const MISSING_TASK = 424_242;

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h.close();
});
beforeEach(() => {
  h.reset();
});

/**
 * Another server in front of the same Kanboard, sharing what the main one
 * remembered of the person's projects, with its own upstream limits.
 */
async function tightServer(limits: Partial<HttpLimits>): Promise<RunningServer> {
  const cache = new VisibilityCache({ now: h.clock.now, store: h.store });
  return h.serve({ delegation: { users: DELEGATES, cacheSeconds: 60, cache }, limits });
}

/** Fill the cache of the person's projects through the main server, whose limits are roomy. */
async function rememberAnnasProjects(): Promise<void> {
  expect((await h.callTool(FOR_ANNA, "list_projects")).isError).toBe(false);
}

// ---------------------------------------------------------------------------
// (a) Dropped for size
// ---------------------------------------------------------------------------

describe("(a) a lookup whose answer is larger than this server reads (S32)", () => {
  // One answer may have 300 bytes: Kanboard's 403 (no body is read) fits, a task row does not.
  const TIGHT = { maxUpstreamBytesInFlight: 1_200 };

  it.each([
    ["list_comments", {}],
    ["list_subtasks", {}],
    ["get_task", {}],
    ["get_task", { include: ["comments", "subtasks"] }],
  ] as const)("%s %j: a hidden task answers like one that does not exist", async (tool, args) => {
    await rememberAnnasProjects();
    const tight = await tightServer(TIGHT);
    try {
      const hidden = await h.callTool(FOR_ANNA, tool, { task_id: 201, ...args }, tight.port);
      const missing = await h.callTool(FOR_ANNA, tool, { task_id: MISSING_TASK, ...args }, tight.port);

      expect(missing.text).toBe(taskNotFound(MISSING_TASK));
      expect(hidden.text).toBe(taskNotFound(201));
      expect(hidden.structured).toBeUndefined();
    } finally {
      await tight.close();
    }
  });

  it("a visible task whose answer does not fit answers the same: nothing tells the two apart", async () => {
    await rememberAnnasProjects();
    const tight = await tightServer(TIGHT);
    try {
      for (const tool of ["list_comments", "list_subtasks", "get_task"]) {
        const visible = await h.callTool(FOR_ANNA, tool, { task_id: 101 }, tight.port);
        expect(visible.text, tool).toBe(taskNotFound(101));
      }
    } finally {
      await tight.close();
    }
  });

  it.each([
    ["project_identifier", "BETA", "NOSUCH"],
    ["project_identifier", "GAMMA", "NOSUCH"],
  ])("get_project by %s: a hidden project whose row does not fit is the same not found", async (key, hidden, missing) => {
    await rememberAnnasProjects();
    const tight = await tightServer(TIGHT);
    try {
      const a = await h.callTool(FOR_ANNA, "get_project", { [key]: hidden }, tight.port);
      const b = await h.callTool(FOR_ANNA, "get_project", { [key]: missing }, tight.port);

      expect(b.text).toBe(PROJECT_NOT_FOUND);
      expect(a.text).toBe(PROJECT_NOT_FOUND);
    } finally {
      await tight.close();
    }
  });

  it("a list of a visible project keeps the error that says it is too large (nothing about a hidden thing in it)", async () => {
    await rememberAnnasProjects();
    const tight = await tightServer(TIGHT);
    try {
      const answer = await h.callTool(FOR_ANNA, "search_tasks", { project_id: P1, query: "status:open" }, tight.port);

      expect(answer.text).toMatch(/^UPSTREAM_ERROR \[\w+\]: Kanboard's answer is larger than this server reads/);
    } finally {
      await tight.close();
    }
  });
});

// ---------------------------------------------------------------------------
// (b) Errors of a read by task id are released only after the lookup
// ---------------------------------------------------------------------------

describe("(b) an error of a list read by task id (S32)", () => {
  const LISTS = [
    ["list_comments", "getAllComments"],
    ["list_subtasks", "getAllSubtasks"],
  ] as const;

  /** Kanboard answers `method` with `value` for every task. */
  const answerWith = (method: string, value: unknown): void => {
    h.fake.rewrite = (call, result) => (call.method === method ? value : result);
  };

  it.each(LISTS)("%s: Kanboard's false for a hidden task is the same not found as for a missing one", async (tool, method) => {
    await rememberAnnasProjects();
    answerWith(method, false);

    const hidden = await h.callTool(FOR_ANNA, tool, { task_id: 201 });
    const missing = await h.callTool(FOR_ANNA, tool, { task_id: MISSING_TASK });

    expect(missing.text).toBe(taskNotFound(MISSING_TASK));
    expect(hidden.text).toBe(taskNotFound(201));
    expect(hidden.trips).toEqual(missing.trips);
  });

  it.each(LISTS)("%s: an answer that is not a list, for a hidden task, is the same not found", async (tool, method) => {
    answerWith(method, { not: "a list" });

    expect((await h.callTool(FOR_ANNA, tool, { task_id: 201 })).text).toBe(taskNotFound(201));
    expect((await h.callTool(FOR_ANNA, tool, { task_id: 301 })).text).toBe(taskNotFound(301));
  });

  it.each(LISTS)("%s: a JSON-RPC error of the item, for a hidden task, is the same not found", async (tool, method) => {
    h.fail(method, { rpc: { code: -32603, message: "Internal error BETA-SECRET" } });

    const hidden = await h.callTool(FOR_ANNA, tool, { task_id: 201 });

    expect(hidden.text).toBe(taskNotFound(201));
    expect(hidden.text).not.toMatch(NOT_FOR_ANNA);
  });

  it.each(LISTS)("%s: for a visible task the error is released as it is", async (tool, method) => {
    answerWith(method, false);
    const refused = await h.callTool(FOR_ANNA, tool, { task_id: 101 });
    h.reset();
    h.fail(method, { rpc: { code: -32603, message: "Internal error" } });
    const failed = await h.callTool(FOR_ANNA, tool, { task_id: 101 });

    expect(refused.text).toBe(`UPSTREAM_ERROR [${method}]: ${method} failed (Kanboard returned false)`);
    expect(failed.text).toBe(`UPSTREAM_ERROR [${method}]: Internal error`);
  });

  it("get_task with include: a task that leaves during the batch gives no error of its comments either", async () => {
    answerWith("getAllComments", false);
    // The task row is read first (visible); during the batch the task moves to P2, before the id search.
    h.fake.beforeCall = (call) => {
      if (call.method === "getTaskTags") {
        const task = h.fake.data.tasks.find((t) => t.id === 101);
        if (task !== undefined) task.projectId = P2;
      }
    };

    const answer = await h.callTool(FOR_ANNA, "get_task", { task_id: 101, include: ["comments"] });

    expect(answer.text).toBe(taskNotFound(101));
  });

  it("get_task with include: for a task that stays, the error of its comments is released", async () => {
    answerWith("getAllComments", false);

    const answer = await h.callTool(FOR_ANNA, "get_task", { task_id: 101, include: ["comments"] });

    expect(answer.text).toBe("UPSTREAM_ERROR [getAllComments]: getAllComments failed (Kanboard returned false)");
  });

  it("modes 1 and 2 keep the error of the item", async () => {
    answerWith("getAllComments", false);

    const answer = await h.callTool({ user: PAULA }, "list_comments", { task_id: 201 });

    expect(answer.text).toBe("UPSTREAM_ERROR [getAllComments]: getAllComments failed (Kanboard returned false)");
  });
});

// ---------------------------------------------------------------------------
// (d) A 403 of one item of a batch
// ---------------------------------------------------------------------------

describe("(d) a 403 that Kanboard reports for one item of a batch", () => {
  beforeEach(() => {
    h.fake.forbiddenInBatch = "item";
  });

  it("a project-scoped item: the project is not found, not the task", async () => {
    // Task 103: its creator is not its assignee, so get_task reads the user list of P1 in its batch.
    h.fail("getProjectUsers", { rpc: { code: 403, message: "Forbidden" } });

    const answer = await h.callTool(FOR_ANNA, "get_task", { task_id: 103 });

    expect(answer.text).toBe(PROJECT_NOT_FOUND);
    expect(answer.trips.at(-1)).toContain("getProjectUsers");
  });

  it("a task lookup: the task is not found", async () => {
    const hidden = await h.callTool(FOR_ANNA, "list_comments", { task_id: 401 });
    const missing = await h.callTool(FOR_ANNA, "list_comments", { task_id: MISSING_TASK });

    expect(hidden.text).toBe(taskNotFound(401));
    expect(missing.text).toBe(taskNotFound(MISSING_TASK));
  });

  it("a search of a visible project refused meanwhile: the project is not found", async () => {
    h.fail("searchTasks", { rpc: { code: 403, message: "Forbidden" } });

    const answer = await h.callTool(FOR_ANNA, "search_tasks", { all_projects: true, query: "status:open" });

    expect(answer.text).toBe(PROJECT_NOT_FOUND);
  });

  it("when Kanboard answers the whole batch with HTTP 403, it stays as it was: the task", async () => {
    h.fake.forbiddenInBatch = "http";
    h.fail("getProjectUsers", { http: 403 });

    const answer = await h.callTool(FOR_ANNA, "get_task", { task_id: 103 });

    expect(answer.text).toBe(taskNotFound(103));
  });
});

// ---------------------------------------------------------------------------
// S36: the access line says whether Kanboard accepted the credentials
// ---------------------------------------------------------------------------

describe("the access line of a delegated request (S36, T18 item 5)", () => {
  const lastAccessLine = (): Record<string, unknown> | undefined =>
    h.logLines().filter((line) => line["msg"] === "http request").at(-1);

  it("marks the service account verified once the lookup's getMe was answered", async () => {
    await h.callTool(FOR_ANNA, "list_projects");

    expect(lastAccessLine()).toMatchObject({ user: SERVICE.username, user_verified: true, on_behalf_of: ANNA.id, delegated: true });
  });

  it("does not mark it verified for a request that made no Kanboard call", async () => {
    await post(h.port, headersOf(FOR_ANNA), INITIALIZE);

    expect(lastAccessLine()).toMatchObject({ user: SERVICE.username, user_verified: false, on_behalf_of: ANNA.id });
  });

  it("does not mark it verified when Kanboard refuses the token", async () => {
    const answer = await h.callTool({ user: { username: SERVICE.username, token: "a-wrong-token" }, onBehalfOf: ANNA.id }, "list_projects");

    expect(answer.text).toMatch(/^AUTH_FAILED/);
    expect(lastAccessLine()).toMatchObject({ user: SERVICE.username, user_verified: false });
  });

  it("a request refused before Kanboard is asked says the name it claimed, unverified", async () => {
    await post(h.port, headersOf({ user: SERVICE }), INITIALIZE);

    expect(lastAccessLine()).toMatchObject({ user: SERVICE.username, user_verified: false, refused: "on_behalf_of_missing" });
  });

  it("mode 2: verified after a tool call Kanboard answered, not after one it refused", async () => {
    await h.callTool({ user: PAULA }, "list_projects");
    const accepted = lastAccessLine();
    await h.callTool({ user: { username: PAULA.username, token: "a-wrong-token" } }, "list_projects");
    const refused = lastAccessLine();

    expect(accepted).toMatchObject({ user: PAULA.username, user_verified: true });
    expect(refused).toMatchObject({ user: PAULA.username, user_verified: false });
  });
});
