/**
 * Tests for the fake Kanboard with ACL itself (`./fake-kanboard-acl.ts`).
 *
 * Every test of delegated mode stands on this fake, so its access rules are
 * pinned here against the facts read in Kanboard's source (tag v1.2.59; design
 * section 1). The same facts are checked against a real Kanboard by
 * `tests/integration/delegation.int.test.ts`.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { startFakeKanboardAcl, projectRole, type AclUser, type FakeKanboardAcl } from "./fake-kanboard-acl.js";
import { ADMIN_SERVICE, ANNA, BERT, CARLA, DORA, MANAGER_SERVICE, P1, P2, P3, P4, P5, SERVICE, UNKNOWN_PERSON, dataset } from "./fixtures.js";

let fake: FakeKanboardAcl;

beforeAll(async () => {
  fake = await startFakeKanboardAcl(dataset());
});

afterAll(async () => {
  await fake.close();
});

beforeEach(() => {
  fake.data = dataset();
  fake.forbiddenInBatch = "http";
  fake.beforeCall = undefined;
  fake.calls.length = 0;
  fake.trips.length = 0;
});

interface Answer {
  status: number;
  body: unknown;
}

async function rpc(user: Pick<AclUser, "username" | "token">, body: unknown): Promise<Answer> {
  const res = await fetch(`${fake.url}/jsonrpc.php`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Basic ${Buffer.from(`${user.username}:${user.token}`).toString("base64")}`,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

const one = (method: string, params: Record<string, unknown> = {}): unknown => ({ jsonrpc: "2.0", id: 1, method, params });

async function result(user: Pick<AclUser, "username" | "token">, method: string, params: Record<string, unknown> = {}): Promise<unknown> {
  const answer = await rpc(user, one(method, params));
  expect(answer.status, method).toBe(200);
  return (answer.body as { result: unknown }).result;
}

describe("authentication", () => {
  it("answers 401 to a wrong token, an unknown user and a user that is not active", async () => {
    expect((await rpc({ username: SERVICE.username, token: "wrong" }, one("getMe"))).status).toBe(401);
    expect((await rpc({ username: "nobody", token: "x" }, one("getMe"))).status).toBe(401);
    expect((await rpc(DORA, one("getMe"))).status).toBe(401);
  });

  it("getMe answers the caller with its application role and is_active", async () => {
    expect(await result(SERVICE, "getMe")).toMatchObject({ id: 90, username: "lotse-svc", role: "app-user", is_active: "1" });
    expect(await result(MANAGER_SERVICE, "getMe")).toMatchObject({ role: "app-manager" });
  });
});

describe("project access", () => {
  it("getMyProjects: the active projects the caller has a role in, directly or through a group", async () => {
    const ids = async (user: AclUser): Promise<number[]> =>
      ((await result(user, "getMyProjects")) as { id: string }[]).map((p) => Number(p.id));

    expect(await ids(SERVICE)).toEqual([P1, P2, P3]);
    expect(await ids(ANNA)).toEqual([P1, P4]);
    expect(await ids(BERT)).toEqual([P2]);
    expect(await ids(CARLA)).toEqual([P4]);
  });

  it("answers 403 for a project without a role and for a project that does not exist", async () => {
    expect((await rpc(SERVICE, one("getProjectById", { project_id: P4 }))).status).toBe(403);
    expect((await rpc(SERVICE, one("getProjectById", { project_id: 999 }))).status).toBe(403);
    expect((await rpc(SERVICE, one("getColumns", { project_id: P4 }))).status).toBe(403);
    expect((await rpc(SERVICE, one("searchTasks", { project_id: P4, query: "status:open" }))).status).toBe(403);
    expect((await rpc(SERVICE, one("getProjectById", { project_id: P1 }))).status).toBe(200);
  });

  it("getTagsByProject: the project's tags for any role in it (a Project Viewer too), 403 without one", async () => {
    expect(await result(SERVICE, "getTagsByProject", { project_id: P1 })).toEqual([
      { id: 11, name: "Tag of Alpha ALPHA-OPEN", project_id: P1, color_id: null },
    ]);
    expect((await rpc(SERVICE, one("getTagsByProject", { project_id: P4 }))).status).toBe(403);
    expect((await rpc(ANNA, one("getTagsByProject", { project_id: P2 }))).status).toBe(403);
  });

  it("has no administrator shortcut: an application administrator needs a role like anyone", async () => {
    expect((await rpc(ADMIN_SERVICE, one("getProjectById", { project_id: P2 }))).status).toBe(403);
  });

  it("a closed project is not in getMyProjects, and still readable by id", async () => {
    expect((await rpc(SERVICE, one("getProjectById", { project_id: P5 }))).status).toBe(200);
  });

  it("getProjectByIdentifier / getProjectByName answer false for a missing project AND for one without access", async () => {
    expect(await result(SERVICE, "getProjectByIdentifier", { identifier: "NOPE" })).toBe(false);
    expect(await result(SERVICE, "getProjectByIdentifier", { identifier: "DELTA" })).toBe(false);
    expect(await result(SERVICE, "getProjectByName", { name: "No such project" })).toBe(false);
    expect(await result(SERVICE, "getProjectByName", { name: "Delta DELTA-SECRET" })).toBe(false);
    expect(await result(SERVICE, "getProjectByIdentifier", { identifier: "BETA" })).toMatchObject({ id: "2" });
  });
});

describe("getProjectUserRole", () => {
  it("checks the caller's access to the project, then answers for ANY user id", async () => {
    expect(await result(SERVICE, "getProjectUserRole", { project_id: P1, user_id: ANNA.id })).toBe("project-member");
    expect(await result(SERVICE, "getProjectUserRole", { project_id: P1, user_id: SERVICE.id })).toBe("project-viewer");
    expect((await rpc(SERVICE, one("getProjectUserRole", { project_id: P4, user_id: ANNA.id }))).status).toBe(403);
  });

  it('answers "" for a user without a role and for an id that does not exist', async () => {
    expect(await result(SERVICE, "getProjectUserRole", { project_id: P2, user_id: ANNA.id })).toBe("");
    expect(await result(SERVICE, "getProjectUserRole", { project_id: P1, user_id: UNKNOWN_PERSON })).toBe("");
  });

  it("answers the role a user has through a group, and the highest of several", async () => {
    expect(await result(SERVICE, "getProjectUserRole", { project_id: P2, user_id: BERT.id })).toBe("project-member");

    fake.data.groups.push({ id: 8, members: [BERT.id] });
    const beta = fake.data.projects.find((p) => p.id === P2);
    if (beta !== undefined) beta.groups = { 7: "project-viewer", 8: "project-manager" };

    expect(projectRole(fake.data, P2, BERT.id)).toBe("project-manager");
  });

  it("does not look at is_active: a disabled user keeps its role", async () => {
    expect(await result(SERVICE, "getProjectUserRole", { project_id: P1, user_id: DORA.id })).toBe("project-member");
  });
});

describe("task access", () => {
  it("answers 403 for a task of a project without a role AND for a task id that does not exist", async () => {
    for (const method of ["getTask", "getTaskTags", "getAllComments", "getAllSubtasks"]) {
      expect((await rpc(SERVICE, one(method, { task_id: 401 }))).status, method).toBe(403);
      expect((await rpc(SERVICE, one(method, { task_id: 424_242 }))).status, method).toBe(403);
      expect((await rpc(SERVICE, one(method, { task_id: 201 }))).status, method).toBe(200);
    }
  });

  it("decides by the project the task is in NOW", async () => {
    const task = fake.data.tasks.find((t) => t.id === 201);
    if (task !== undefined) task.projectId = P4;

    expect((await rpc(SERVICE, one("getTask", { task_id: 201 }))).status).toBe(403);
  });

  it("getAllComments hides what is above the caller's application role", async () => {
    const texts = async (user: AclUser): Promise<string[]> =>
      ((await result(user, "getAllComments", { task_id: 101 })) as { comment: string }[]).map((c) => c.comment);

    expect(await texts(SERVICE)).toEqual(["comment on 101 ALPHA-OPEN"]);
    expect(await texts(MANAGER_SERVICE)).toEqual(["comment on 101 ALPHA-OPEN", "note for managers MANAGER-ONLY"]);
    expect(await texts(ADMIN_SERVICE)).toHaveLength(3);
  });

  it("getOverdueTasks is for application administrators; getMyOverdueTasks is the caller's", async () => {
    expect((await rpc(SERVICE, one("getOverdueTasks"))).status).toBe(403);
    expect(((await result(ADMIN_SERVICE, "getOverdueTasks")) as unknown[]).length).toBeGreaterThan(4);
    expect(((await result(SERVICE, "getMyOverdueTasks")) as { id: string }[]).map((t) => t.id)).toEqual(["102"]);
  });
});

describe("searchTasks", () => {
  const ids = async (query: string, projectId = P1): Promise<number[]> =>
    ((await result(SERVICE, "searchTasks", { project_id: projectId, query })) as { id: string }[]).map((t) => Number(t.id));

  it("resolves me to the CALLER, in every spelling of Kanboard's lexer", async () => {
    for (const query of ["assignee:me", 'assignee:"me"', 'assignee:m"e', 'ASSIGNEE:me"', "creator:me", "status:open assignee:me"]) {
      expect(await ids(query), query).toEqual([102]);
    }
  });

  it("compares a numeric value with the user id, and anything else with the names", async () => {
    expect(await ids(`assignee:${String(ANNA.id)}`)).toEqual([101, 104]);
    expect(await ids(`status:open assignee:${String(ANNA.id)}`)).toEqual([101]);
    expect(await ids("assignee:anna status:open")).toEqual([101]);
    expect(await ids("assignee:melanie")).toEqual([]);
  });

  it("reads `assignee: me` as free text: the title is searched for me", async () => {
    expect(await ids("assignee: me")).toEqual([]);
    expect(await ids("assignee: 101")).toEqual([101]);
  });

  it("forces the project after the query: project: can narrow, never widen", async () => {
    expect(await ids(`project:"Beta BETA-SECRET"`)).toEqual([]);
    expect(await ids("project:2")).toEqual([]);
    expect(await ids("id:201")).toEqual([]);
    expect(await ids("id:201", P2)).toEqual([201]);
  });
});

describe("batches", () => {
  const batch = (calls: [string, Record<string, unknown>][]): unknown =>
    calls.map(([method, params], i) => ({ jsonrpc: "2.0", id: i + 1, method, params }));

  it("are executed item by item, in order, each recorded with its position", async () => {
    const order: string[] = [];
    fake.beforeCall = (call): void => {
      order.push(`${call.method}#${String(call.index)}`);
    };

    const answer = await rpc(SERVICE, batch([["getAllComments", { task_id: 101 }], ["getTask", { task_id: 101 }]]));

    expect(answer.status).toBe(200);
    expect((answer.body as { id: number }[]).map((item) => item.id)).toEqual([1, 2]);
    expect(order).toEqual(["getAllComments#0", "getTask#1"]);
    expect(fake.trips).toEqual([["getAllComments", "getTask"]]);
  });

  it("a task can move between two items of one batch", async () => {
    fake.beforeCall = (call): void => {
      const task = fake.data.tasks.find((t) => t.id === 101);
      if (call.method === "getTask" && task !== undefined) task.projectId = P2;
    };

    const answer = await rpc(SERVICE, batch([["getAllComments", { task_id: 101 }], ["getTask", { task_id: 101 }]]));

    const [comments, task] = answer.body as { result: unknown }[];
    expect((comments?.result as unknown[]).length).toBe(1);
    expect(task?.result).toMatchObject({ id: "101", project_id: "2" });
  });

  it("a denied item ends the whole response with HTTP 403 and a single error", async () => {
    const answer = await rpc(SERVICE, batch([["getTask", { task_id: 101 }], ["getTask", { task_id: 401 }], ["getTask", { task_id: 102 }]]));

    expect(answer.status).toBe(403);
    expect(answer.body).toEqual({ jsonrpc: "2.0", error: { code: 403, message: "Forbidden" }, id: null });
  });

  it('with forbiddenInBatch "item" the denied item is an error and the others are answered', async () => {
    fake.forbiddenInBatch = "item";

    const answer = await rpc(SERVICE, batch([["getTask", { task_id: 101 }], ["getTask", { task_id: 401 }]]));

    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject([{ id: 1, result: { id: "101" } }, { id: 2, error: { code: 403 } }]);
  });
});

describe("switches for the tests", () => {
  it("fail: an HTTP status, a JSON-RPC error for the item, and back to normal", async () => {
    const stopHttp = fake.fail("getMe", { http: 500 });
    expect((await rpc(SERVICE, one("getMe"))).status).toBe(500);
    stopHttp();

    const stopRpc = fake.fail("getMe", { rpc: { code: -32603, message: "Internal error" } });
    expect((await rpc(SERVICE, one("getMe"))).body).toMatchObject({ error: { code: -32603 } });
    stopRpc();

    expect((await rpc(SERVICE, one("getMe"))).status).toBe(200);
  });

  it("rewrite: replaces the result of a call", async () => {
    fake.rewrite = (call, value): unknown => (call.method === "getProjectUserRole" ? null : value);
    try {
      expect(await result(SERVICE, "getProjectUserRole", { project_id: P3, user_id: ANNA.id })).toBeNull();
    } finally {
      fake.rewrite = undefined;
    }
  });
});
