/**
 * `list_my_tasks` without a project over HTTP (0.4.1, specs S48 and S49),
 * end to end: the real HTTP transport in front of the fake Kanboard with ACL
 * (`./fake-kanboard-acl.ts`).
 *
 * - Mode 3 (delegated): the open tasks assigned to the PERSON, in every
 *   project the person shares with the service account, searched by the
 *   person's id; nothing of another project, nothing of anyone else.
 * - Mode 2 (a personal token): the open tasks assigned to the caller, in
 *   every project of the caller (`getMe` gives the id; `me` is never sent).
 * - One project limit for this and for `search_tasks` with `all_projects`:
 *   `KANBOARD_MCP_ALL_PROJECTS_MAX` (default 50).
 * - One batch of searches: a failed search, a row of another owner or of
 *   another project fails the call, without any task.
 * - With a project given, the behaviour of 0.4.0.
 * - What it costs for 36 projects (round trips and Kanboard calls), cache
 *   miss and hit: the numbers the docs state.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { startFakeKanboardAcl, type AclCall, type AclUser } from "./fake-kanboard-acl.js";
import {
  ANNA,
  BERT,
  CARLA,
  DELEGATES,
  NOT_FOR_ANNA,
  P1,
  P2,
  P3,
  P4,
  PAULA,
  SERVICE,
  dataset,
} from "./fixtures.js";
import { expectDelegatedWire, post, rpcBody, startHarness, type Caller, type Harness, type RunningServer, type ToolAnswer } from "./harness.js";
import { kanboardReadsMe } from "./kanboard-lexer.js";
import { startHttpChild } from "../transports/http-child.js";

const FOR_ANNA: Caller = { user: SERVICE, onBehalfOf: ANNA.id };
/** Anna with her own token: mode 2. */
const ANNA_HERSELF: Caller = { user: ANNA };

const VIEWER = "project-viewer";
const MEMBER = "project-member";
/** First id of the projects a test adds. */
const EXTRA = 1000;

const ids = (answer: ToolAnswer): number[] =>
  ((answer.structured as { tasks?: { id: number }[] } | undefined)?.tasks ?? []).map((task) => task.id);

const searches = (calls: readonly AclCall[]): AclCall[] => calls.filter((call) => call.method === "searchTasks");

const tooMany = (tool: "list_my_tasks" | "search_tasks", max: number, count: number): string =>
  `VALIDATION_ERROR [${tool}]: ${tool === "list_my_tasks" ? "without project_id or project_identifier, list_my_tasks" : "all_projects"} ` +
  `searches at most ${String(max)} project${max === 1 ? "" : "s"} (KANBOARD_MCP_ALL_PROJECTS_MAX); ` +
  `you are a member of ${String(count)}. Pass project_id or project_identifier instead.`;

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
 * Add `count` more projects (ids from {@link EXTRA} on, after those added
 * before) with the given members. Each has an open task of Anna (`<id>1`),
 * one of the service account (`<id>2`), one of Bert (`<id>3`), one of nobody
 * (`<id>4`) and a closed one of Anna (`<id>5`).
 */
function addProjects(count: number, users: Record<number, string>): number[] {
  const first = EXTRA + h.fake.data.projects.filter((p) => p.id >= EXTRA && p.id < 2 * EXTRA).length;
  const added: number[] = [];
  for (let i = 0; i < count; i++) {
    const id = first + i;
    h.fake.data.projects.push({ id, name: `Shared ${String(id)}`, identifier: `SHARED${String(id)}`, users: { ...users } });
    h.fake.data.tasks.push(
      { id: id * 10 + 1, projectId: id, title: `anna open ${String(id)}`, ownerId: ANNA.id },
      { id: id * 10 + 2, projectId: id, title: `service open ${String(id)} NOT-ANNAS`, ownerId: SERVICE.id },
      { id: id * 10 + 3, projectId: id, title: `bert open ${String(id)} NOT-ANNAS`, ownerId: BERT.id },
      { id: id * 10 + 4, projectId: id, title: `nobody open ${String(id)} NOT-ANNAS` },
      { id: id * 10 + 5, projectId: id, title: `anna closed ${String(id)} NOT-ANNAS`, ownerId: ANNA.id, closed: true },
    );
    added.push(id);
  }
  return added;
}

/** Anna's open task of each project of {@link addProjects}. */
const annasTasks = (projects: readonly number[]): number[] => projects.map((id) => id * 10 + 1);

const SHARED_WITH_ANNA = { [SERVICE.id]: VIEWER, [ANNA.id]: MEMBER };

/** Every search of the call is `status:open assignee:<user>`, in exactly `projects`, and Kanboard never reads `me`. */
function expectSearchesFor(answer: ToolAnswer, user: number, projects: readonly number[]): void {
  const sent = searches(answer.calls);
  expect(sent.map((call) => call.params["query"])).toEqual(projects.map(() => `status:open assignee:${String(user)}`));
  expect(sent.map((call) => call.params["project_id"]).sort((a, b) => Number(a) - Number(b))).toEqual(
    [...projects].sort((a, b) => a - b),
  );
  for (const call of sent) {
    const query = String(call.params["query"]);
    expect(kanboardReadsMe(query, "ascii") || kanboardReadsMe(query, "unicode"), query).toBe(false);
  }
  // All searches of the call travel in one JSON-RPC batch.
  expect(new Set(sent.map((call) => call.trip)).size).toBe(sent.length === 0 ? 0 : 1);
}

// ---------------------------------------------------------------------------
// Mode 3
// ---------------------------------------------------------------------------

describe("mode 3: list_my_tasks without a project, on behalf of Anna", () => {
  it("returns Anna's open tasks of every project she shares with the service account, and nothing else", async () => {
    const shared = addProjects(3, SHARED_WITH_ANNA);
    // A project of the service account alone: not searched, although Anna has a task there.
    h.fake.data.projects.push({ id: 2000, name: "Service only", identifier: "SVC", users: { [SERVICE.id]: VIEWER } });
    h.fake.data.tasks.push({ id: 20001, projectId: 2000, title: "anna in a project she is not in NOT-ANNAS", ownerId: ANNA.id });

    const answer = await h.callTool(FOR_ANNA, "list_my_tasks");

    expect(answer.isError, answer.text).toBe(false);
    expect(ids(answer)).toEqual([101, ...annasTasks(shared)]);
    expect(answer.structured).toMatchObject({ total: 4, limit: 25, offset: 0 });
    expect(Object.keys(answer.structured as object).sort()).toEqual(["limit", "offset", "tasks", "total"]);
    expect(answer.text).not.toMatch(NOT_FOR_ANNA);
    expect(answer.text).not.toContain("NOT-ANNAS");
    expect(answer.text).toContain("anna open 1002");
    // Names, tags and an absolute url, as for a project.
    expect((answer.structured as { tasks: Record<string, unknown>[] }).tasks[0]).toMatchObject({
      id: 101,
      project_name: "Alpha ALPHA-OPEN",
      owner_username: "anna",
      tags: ["tag-101-ALPHA-OPEN"],
    });
    expectSearchesFor(answer, ANNA.id, [P1, ...shared]);
    expectDelegatedWire(answer.calls, SERVICE, ANNA.id, [P1, ...shared]);
  });

  it("pages across projects: sorted by task id, total over every project", async () => {
    const shared = addProjects(3, SHARED_WITH_ANNA);

    const second = await h.callTool(FOR_ANNA, "list_my_tasks", { limit: 2, offset: 1 });
    const past = await h.callTool(FOR_ANNA, "list_my_tasks", { limit: 2, offset: 4 });

    expect(ids(second)).toEqual(annasTasks(shared).slice(0, 2));
    expect(second.structured).toMatchObject({ total: 4, limit: 2, offset: 1 });
    expect(ids(past)).toEqual([]);
    expect(past.structured).toMatchObject({ total: 4, limit: 2, offset: 4 });
  });

  it("without limit: the first 25 (the HTTP default page), and the rest with offset", async () => {
    const shared = addProjects(30, SHARED_WITH_ANNA);
    const all = [101, ...annasTasks(shared)];

    const first = await h.callTool(FOR_ANNA, "list_my_tasks");
    const rest = await h.callTool(FOR_ANNA, "list_my_tasks", { offset: 25 });

    expect(ids(first)).toEqual(all.slice(0, 25));
    expect(first.structured).toMatchObject({ total: 31, limit: 25, offset: 0 });
    expect(ids(rest)).toEqual(all.slice(25));
  });

  it("the default limit of 50 projects: exactly 50 are searched, 51 are refused before any search", async () => {
    const shared = addProjects(49, SHARED_WITH_ANNA);

    const at = await h.callTool(FOR_ANNA, "list_my_tasks");
    const searchAt = await h.callTool(FOR_ANNA, "search_tasks", { all_projects: true, query: "anna open" });
    addProjects(1, SHARED_WITH_ANNA);
    // The visible projects are remembered for 60 s: the 51st counts from the next lookup on.
    h.store.clear();
    const over = await h.callTool(FOR_ANNA, "list_my_tasks");
    const searchOver = await h.callTool(FOR_ANNA, "search_tasks", { all_projects: true, query: "anna open" });

    expect(at.isError, at.text).toBe(false);
    expect(at.structured).toMatchObject({ total: 50 });
    expectSearchesFor(at, ANNA.id, [P1, ...shared]);
    expect(searchAt.isError, searchAt.text).toBe(false);
    expect(searches(searchAt.calls)).toHaveLength(50);

    expect(over.text).toBe(tooMany("list_my_tasks", 50, 51));
    expect(over.structured).toBeUndefined();
    expect(searches(over.calls)).toEqual([]);
    expect(searchOver.text).toBe(tooMany("search_tasks", 50, 51));
    expect(searches(searchOver.calls)).toEqual([]);
  });

  describe("with allProjectsMax: 3", () => {
    let three: RunningServer;

    beforeAll(async () => {
      three = await h.serve({ allProjectsMax: 3, delegation: { users: DELEGATES, cacheSeconds: 0 } });
    });

    it("exactly 3 projects are searched; one more is refused, for list_my_tasks and for search_tasks", async () => {
      addProjects(2, SHARED_WITH_ANNA);

      const at = await h.callTool(FOR_ANNA, "list_my_tasks", {}, three.port);
      const searchAt = await h.callTool(FOR_ANNA, "search_tasks", { all_projects: true, query: "open" }, three.port);
      addProjects(1, SHARED_WITH_ANNA);
      const over = await h.callTool(FOR_ANNA, "list_my_tasks", {}, three.port);
      const searchOver = await h.callTool(FOR_ANNA, "search_tasks", { all_projects: true, query: "open" }, three.port);

      expect(at.structured).toMatchObject({ total: 3 });
      expect(searchAt.isError, searchAt.text).toBe(false);
      expect(over.text).toBe(tooMany("list_my_tasks", 3, 4));
      expect(searchOver.text).toBe(tooMany("search_tasks", 3, 4));
      expect(searches([...over.calls, ...searchOver.calls])).toEqual([]);
    });

    it("counts the visible projects, not the service account's", async () => {
      // The service account is in 3 + 5 projects; Anna shares P1 and 2 of them.
      addProjects(2, SHARED_WITH_ANNA);
      for (let id = 3000; id < 3005; id++) h.fake.data.projects.push({ id, name: `Svc ${String(id)}`, identifier: `S${String(id)}`, users: { [SERVICE.id]: VIEWER } });

      const answer = await h.callTool(FOR_ANNA, "list_my_tasks", {}, three.port);

      expect(answer.isError, answer.text).toBe(false);
      expect(answer.structured).toMatchObject({ total: 3 });
    });
  });

  it("a search that fails fails the call: no partial list", async () => {
    const shared = addProjects(3, SHARED_WITH_ANNA);
    const failing = shared[1];
    h.fake.rewrite = (call, value): unknown => (call.method === "searchTasks" && call.params["project_id"] === failing ? "not a list" : value);

    const malformed = await h.callTool(FOR_ANNA, "list_my_tasks");
    h.reset();
    addProjects(3, SHARED_WITH_ANNA);
    h.fail("searchTasks", { rpc: { code: -32603, message: "Internal error" } });
    const refused = await h.callTool(FOR_ANNA, "list_my_tasks");

    for (const answer of [malformed, refused]) {
      expect(answer.isError).toBe(true);
      expect(answer.text).toMatch(/^UPSTREAM_ERROR \[searchTasks\]: /);
      expect(answer.structured).toBeUndefined();
      expect(answer.text).not.toMatch(/anna open|ALPHA-OPEN/);
    }
  });

  it.each(["http", "item"] as const)(
    "a project the service account loses between the lookup and the search fails the call (denied item answered as %s)",
    async (denied) => {
      h.fake.forbiddenInBatch = denied;
      const shared = addProjects(3, SHARED_WITH_ANNA);
      const lost = h.fake.data.projects.find((p) => p.id === shared[2]);
      h.fake.beforeCall = (call): void => {
        if (call.method === "searchTasks" && lost?.users !== undefined) Reflect.deleteProperty(lost.users, SERVICE.id);
      };

      const answer = await h.callTool(FOR_ANNA, "list_my_tasks");

      expect(answer.isError).toBe(true);
      expect(answer.text).toBe("NOT_FOUND: Project not found.");
      expect(answer.structured).toBeUndefined();
    },
  );

  it("a row assigned to anyone else fails the call, without any task", async () => {
    const shared = addProjects(3, SHARED_WITH_ANNA);
    // A Kanboard that ignored the assignee in one project.
    h.fake.rewrite = (call, value): unknown =>
      call.method === "searchTasks" && call.params["project_id"] === shared[1]
        ? (value as Record<string, unknown>[]).map((row) => ({ ...row, owner_id: String(SERVICE.id) }))
        : value;

    const answer = await h.callTool(FOR_ANNA, "list_my_tasks");

    expect(answer.text).toBe(
      "UPSTREAM_ERROR [searchTasks]: searchTasks returned a task that is not assigned to the user the request is made for",
    );
    expect(answer.structured).toBeUndefined();
    expect(answer.text).not.toContain("anna open");
  });

  it("a row of another project fails the call, without any task", async () => {
    const shared = addProjects(3, SHARED_WITH_ANNA);
    h.fake.rewrite = (call, value): unknown =>
      call.method === "searchTasks" && call.params["project_id"] === shared[1]
        ? (value as Record<string, unknown>[]).map((row) => ({ ...row, project_id: String(shared[0]) }))
        : value;

    const answer = await h.callTool(FOR_ANNA, "list_my_tasks");

    expect(answer.isError).toBe(true);
    expect(answer.text).toMatch(/^UPSTREAM_ERROR \[searchTasks\]: /);
    expect(answer.structured).toBeUndefined();
  });

  it("with a project given, the behaviour of 0.4.0: that project only, no list of projects", async () => {
    addProjects(3, SHARED_WITH_ANNA);
    await h.callTool(FOR_ANNA, "list_projects");

    const answer = await h.callTool(FOR_ANNA, "list_my_tasks", { project_id: P1 });

    expect(ids(answer)).toEqual([101]);
    expect(answer.structured).toMatchObject({ total: 1, limit: 25, offset: 0 });
    expect(answer.calls.map((call) => call.method)).not.toContain("getMyProjects");
    expectSearchesFor(answer, ANNA.id, [P1]);
    expect(answer.trips).toHaveLength(3);
  });

  it("an unknown person and one without a common project get FORBIDDEN, and nothing is searched", async () => {
    addProjects(2, SHARED_WITH_ANNA);

    const carla = await h.callTool({ user: SERVICE, onBehalfOf: CARLA.id }, "list_my_tasks");

    expect(carla.text).toBe("FORBIDDEN: the delegated user has no access to any project available to this server.");
    expect(searches(carla.calls)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// What it costs (the numbers of the docs)
// ---------------------------------------------------------------------------

describe("the cost for 36 projects (mode 3), cache miss and hit", () => {
  it("5 round trips on a miss, 3 on a hit; the Kanboard calls of each", async () => {
    // The service account is in 36 active projects (P1, P2, P3 and 33 more), Anna in all of them.
    for (const id of [P2, P3]) {
      const project = h.fake.data.projects.find((p) => p.id === id);
      if (project?.users !== undefined) project.users[ANNA.id] = MEMBER;
    }
    const shared = addProjects(33, SHARED_WITH_ANNA);
    const visible = [P1, P2, P3, ...shared];

    const miss = await h.callTool(FOR_ANNA, "list_my_tasks");
    const hit = await h.callTool(FOR_ANNA, "list_my_tasks");

    for (const answer of [miss, hit]) {
      expect(answer.isError, answer.text).toBe(false);
      // 101, 202, 301 and one per added project.
      expect(answer.structured).toMatchObject({ total: 36, limit: 25 });
      expectSearchesFor(answer, ANNA.id, visible);
      expectDelegatedWire(answer.calls, SERVICE, ANNA.id, visible);
    }
    const shape = (answer: ToolAnswer): [string, number][] =>
      answer.trips.map((trip) => [[...new Set(trip)].sort().join("+"), trip.length]);
    // Enrichment of the page of 25: their tags, each with the lookup of its task (design section 6), and the
    // people of P2 for the creator of 202, who is no assignee in the result.
    const enrichment: [string, number] = ["getProjectUsers+getTask+getTaskTags", 51];
    expect(shape(miss)).toEqual([
      ["getMe+getMyProjects", 2],
      ["getProjectUserRole", 36],
      ["getMyProjects", 1],
      ["searchTasks", 36],
      enrichment,
    ]);
    expect(shape(hit)).toEqual([["getMyProjects", 1], ["searchTasks", 36], enrichment]);
    expect([miss.calls.length, hit.calls.length]).toEqual([126, 88]);
  });

  it("mode 2, 36 projects: getMe and getMyProjects at the same time, then 2 round trips", async () => {
    const plain = await h.serve();
    const shared = addProjects(34, SHARED_WITH_ANNA);

    const answer = await h.callTool(ANNA_HERSELF, "list_my_tasks", {}, plain.port);

    expect(answer.isError, answer.text).toBe(false);
    expect(answer.structured).toMatchObject({ total: 36, limit: 25 });
    expectSearchesFor(answer, ANNA.id, [P1, P4, ...shared]);
    const shape = answer.trips.map((trip): [string, number] => [[...new Set(trip)].sort().join("+"), trip.length]);
    // The first two are sent together; Kanboard may receive either first.
    expect(shape.slice(0, 2).sort()).toEqual([["getMe", 1], ["getMyProjects", 1]]);
    // No creator to name: every task's creator is the caller or nobody.
    expect(shape.slice(2)).toEqual([["searchTasks", 36], ["getTaskTags", 25]]);
    expect(answer.calls).toHaveLength(63);
  });
});

// ---------------------------------------------------------------------------
// Mode 2
// ---------------------------------------------------------------------------

describe("mode 2: list_my_tasks without a project, with the caller's own token", () => {
  let plain: RunningServer;

  beforeAll(async () => {
    plain = await h.serve();
  });

  it("returns the caller's open tasks of every project of the caller; getMe gives the id, me is never sent", async () => {
    const answer = await h.callTool(ANNA_HERSELF, "list_my_tasks", {}, plain.port);

    // P1 and P4 are Anna's (P5 is closed, P2 and P3 are not hers): 101 and 401 are open and hers;
    // 102 and 103 are others', 104 is closed.
    expect(answer.isError, answer.text).toBe(false);
    expect(ids(answer)).toEqual([101, 401]);
    expect(answer.structured).toMatchObject({ total: 2, limit: 25, offset: 0 });
    expectSearchesFor(answer, ANNA.id, [P1, P4]);
    expect(answer.calls.filter((call) => call.method === "getMe")).toHaveLength(1);
    expect(answer.calls.filter((call) => call.method === "getMyProjects")).toHaveLength(1);
    for (const call of answer.calls) expect([call.username, call.token]).toEqual([ANNA.username, ANNA.token]);
    // getMe and getMyProjects, the batch of searches, the enrichment.
    expect(answer.trips).toHaveLength(4);
  });

  it("a caller with no task assigned gets an empty list, and no enrichment", async () => {
    const answer = await h.callTool({ user: PAULA }, "list_my_tasks", {}, plain.port);

    expect(ids(answer)).toEqual([]);
    expect(answer.structured).toMatchObject({ total: 0, limit: 25, offset: 0 });
    expectSearchesFor(answer, PAULA.id, [P1, P2]);
    expect(answer.trips).toHaveLength(3);
  });

  it("the default limit of 50 projects: 50 are searched, 51 are refused before any search", async () => {
    const shared = addProjects(48, SHARED_WITH_ANNA);

    const at = await h.callTool(ANNA_HERSELF, "list_my_tasks", {}, plain.port);
    addProjects(1, SHARED_WITH_ANNA);
    const over = await h.callTool(ANNA_HERSELF, "list_my_tasks", {}, plain.port);
    const searchOver = await h.callTool(ANNA_HERSELF, "search_tasks", { all_projects: true, query: "open" }, plain.port);

    expectSearchesFor(at, ANNA.id, [P1, P4, ...shared]);
    expect(at.structured).toMatchObject({ total: 50 });
    expect(over.text).toBe(tooMany("list_my_tasks", 50, 51));
    expect(searchOver.text).toBe(tooMany("search_tasks", 50, 51));
    expect(searches([...over.calls, ...searchOver.calls])).toEqual([]);
  });

  it("with allProjectsMax: 2 and 1: exactly at the limit, and one over", async () => {
    const two = await h.serve({ allProjectsMax: 2 });
    const one = await h.serve({ allProjectsMax: 1 });

    const at = await h.callTool(ANNA_HERSELF, "list_my_tasks", {}, two.port);
    const over = await h.callTool(ANNA_HERSELF, "list_my_tasks", {}, one.port);
    const searchAt = await h.callTool(ANNA_HERSELF, "search_tasks", { all_projects: true, query: "task" }, two.port);
    const searchOver = await h.callTool(ANNA_HERSELF, "search_tasks", { all_projects: true, query: "task" }, one.port);

    expect(ids(at)).toEqual([101, 401]);
    expect(over.text).toBe(tooMany("list_my_tasks", 1, 2));
    expect(searchAt.isError, searchAt.text).toBe(false);
    expect(searchOver.text).toBe(tooMany("search_tasks", 1, 2));
    expect(searches([...over.calls, ...searchOver.calls])).toEqual([]);
  });

  it("a row assigned to anyone else fails the call, without any task", async () => {
    h.fake.rewrite = (call, value): unknown =>
      call.method === "searchTasks" && call.params["project_id"] === P4
        ? (value as Record<string, unknown>[]).map((row) => ({ ...row, owner_id: String(CARLA.id) }))
        : value;

    const answer = await h.callTool(ANNA_HERSELF, "list_my_tasks", {}, plain.port);

    expect(answer.text).toBe(
      "UPSTREAM_ERROR [searchTasks]: searchTasks returned a task that is not assigned to the user the request is made for",
    );
    expect(answer.structured).toBeUndefined();
  });

  it("a row of another project fails the call, without any task", async () => {
    h.fake.rewrite = (call, value): unknown =>
      call.method === "searchTasks" && call.params["project_id"] === P4
        ? (value as Record<string, unknown>[]).map((row) => ({ ...row, project_id: String(P1) }))
        : value;

    const answer = await h.callTool(ANNA_HERSELF, "list_my_tasks", {}, plain.port);

    expect(answer.text).toBe("UPSTREAM_ERROR [searchTasks]: searchTasks returned a task of another project");
    expect(answer.structured).toBeUndefined();
  });

  it("a search that fails fails the call: no partial list", async () => {
    h.fake.rewrite = (call, value): unknown => (call.method === "searchTasks" && call.params["project_id"] === P4 ? false : value);

    const answer = await h.callTool(ANNA_HERSELF, "list_my_tasks", {}, plain.port);

    expect(answer.isError).toBe(true);
    expect(answer.text).toMatch(/^UPSTREAM_ERROR \[searchTasks\]: /);
    expect(answer.structured).toBeUndefined();
  });

  it("with a project given, the behaviour of 0.4.0: Kanboard's me, that project only, no getMe", async () => {
    const answer = await h.callTool(ANNA_HERSELF, "list_my_tasks", { project_id: P1 }, plain.port);

    expect(ids(answer)).toEqual([101]);
    expect(searches(answer.calls).map((call) => call.params)).toEqual([{ project_id: P1, query: "assignee:me status:open" }]);
    expect(answer.calls.map((call) => call.method)).not.toContain("getMe");
    expect(answer.calls.map((call) => call.method)).not.toContain("getMyProjects");
  });
});

// ---------------------------------------------------------------------------
// The operator's setting
// ---------------------------------------------------------------------------

describe("KANBOARD_MCP_ALL_PROJECTS_MAX on a server started from the environment", () => {
  it("is the limit of both tools, and the listening line names it", async () => {
    const fake = await startFakeKanboardAcl(dataset());
    const started = await startHttpChild({ KANBOARD_URL: fake.url, KANBOARD_MCP_ALL_PROJECTS_MAX: "1" });
    const call = async (user: AclUser, name: string, args: Record<string, unknown>): Promise<string> => {
      const answer = await post(started.port, { Authorization: `Basic ${Buffer.from(`${user.username}:${user.token}`).toString("base64")}` }, rpcBody("tools/call", { name, arguments: args }));
      const rpc = JSON.parse(answer.text) as { result: { content: { text: string }[] } };
      return rpc.result.content.map((c) => c.text).join("\n");
    };
    try {
      // Carla is in P4 only: exactly at the limit. Anna is in P1 and P4: one over.
      const carla = JSON.parse(await call(CARLA, "list_my_tasks", {})) as { total: number };
      const anna = await call(ANNA, "list_my_tasks", {});
      const annaSearch = await call(ANNA, "search_tasks", { all_projects: true, query: "task" });

      expect(carla.total).toBe(0);
      expect(anna).toBe(tooMany("list_my_tasks", 1, 2));
      expect(annaSearch).toBe(tooMany("search_tasks", 1, 2));
      const listening = started.stderr().split("\n").find((line) => line.includes("listening (http transport)")) ?? "{}";
      expect(JSON.parse(listening)).toMatchObject({ all_projects_max: 1 });
    } finally {
      started.child.kill("SIGKILL");
      await fake.close();
    }
  }, 60_000);
});
