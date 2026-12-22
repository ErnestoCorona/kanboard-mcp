/**
 * The matrix of delegated mode (design section 11, specs S28-S35, S37, S46,
 * S47): for EVERY read tool, what a person gets through a service account and,
 * above all, what the person does not get.
 *
 * End to end: the real HTTP transport in front of the fake Kanboard with ACL.
 * Persons: Anna (P1), Bert (P2, through a group), Carla (no common project).
 * The service account is in P1, P2 and P3; P4 is without it; P5 is closed.
 * See `./fixtures.ts`.
 *
 * The list of read tools is DERIVED from the annotations: a read tool without
 * a row in {@link MATRIX} fails the suite.
 *
 * Besides the results, the wire is checked (`expectDelegatedWire`): no call to
 * Kanboard carries a project id outside the person's visible projects, except
 * the membership lookup itself and the lookups by task id.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { TOOL_ANNOTATIONS } from "../../../src/tools/annotations.js";
import type { AclCall } from "./fake-kanboard-acl.js";
import {
  ADMIN_SERVICE,
  ALPHA_NAME,
  ANNA,
  ANY_PROJECT_DATA,
  BERT,
  BETA_NAME,
  CARLA,
  DELTA_NAME,
  DORA,
  EPSILON_NAME,
  GAMMA_NAME,
  INACTIVE_FLAG_SERVICE,
  MANAGER_SERVICE,
  NOT_FOR_ANNA,
  NOT_FOR_BERT,
  NO_ROLE_SERVICE,
  P1,
  P2,
  P3,
  P4,
  P5,
  PAULA,
  RENAMED_SERVICE,
  SERVICE,
  UNKNOWN_PERSON,
} from "./fixtures.js";
import { expectDelegatedWire, startHarness, type Caller, type Harness, type RunningServer, type ToolAnswer } from "./harness.js";

// ---------------------------------------------------------------------------
// The fixed answers
// ---------------------------------------------------------------------------

const PROJECT_NOT_FOUND = "NOT_FOUND: Project not found.";
const taskNotFound = (id: number): string => `NOT_FOUND: Task ${String(id)} not found.`;
const NO_PROJECT = "FORBIDDEN: the delegated user has no access to any project available to this server.";
const ME_REFUSED =
  'VALIDATION_ERROR: "me" is not available in a delegated search; use assigned_to_me: true or assignee:<username>.';
const SERVICE_ACCOUNT_REFUSED =
  "FORBIDDEN: this account is not accepted for delegated requests: it must be an active Kanboard user with the " +
  'application role "User" (app-user), listed in KANBOARD_MCP_HTTP_DELEGATE_USERS.';

/** A task id nobody has. */
const MISSING_TASK = 424_242;

const FOR_ANNA: Caller = { user: SERVICE, onBehalfOf: ANNA.id };
const FOR_BERT: Caller = { user: SERVICE, onBehalfOf: BERT.id };

// ---------------------------------------------------------------------------
// The matrix
// ---------------------------------------------------------------------------

type Args = Record<string, unknown>;

interface Row {
  /** Calls on behalf of Anna that succeed; `shows` must be in the result. */
  own: { args: Args; shows: string }[];
  /** Attempts on behalf of Anna at something outside P1, with the EXACT result. */
  foreign: { args: Args; answer: string }[];
  /** Kanboard round trips of `own[0]` once the visible projects are cached (a miss costs 2 more). */
  roundTrips: number;
}

/** Projects Anna may not see through this server: other people's, the one without the account, the closed one, none. */
const FOREIGN_PROJECTS: Args[] = [
  { project_id: P2 },
  { project_id: P3 },
  { project_id: P4 },
  { project_id: P5 },
  { project_id: 999 },
  { project_identifier: "BETA" },
  { project_identifier: "GAMMA" },
  { project_identifier: "DELTA" },
  { project_identifier: "EPSILON" },
  { project_identifier: "NOPE" },
];

/** Task ids Anna may not see: P2, her own task in P2, P3, P4, the closed P5, and one nobody has. */
const FOREIGN_TASKS = [201, 202, 301, 401, 501, MISSING_TASK];

/** A tool that takes a project: by id and by identifier, and every foreign project. */
function projectRow(shows: string, roundTrips: number, extra: Args = {}): Row {
  return {
    own: [
      { args: { project_id: P1, ...extra }, shows },
      { args: { project_identifier: "ALPHA", ...extra }, shows },
    ],
    foreign: FOREIGN_PROJECTS.map((project) => ({ args: { ...project, ...extra }, answer: PROJECT_NOT_FOUND })),
    roundTrips,
  };
}

/** A tool that takes a task id. */
function taskRow(shows: string, roundTrips: number, extra: Args = {}): Row {
  return {
    own: [{ args: { task_id: 101, ...extra }, shows }],
    foreign: FOREIGN_TASKS.map((id) => ({ args: { task_id: id, ...extra }, answer: taskNotFound(id) })),
    roundTrips,
  };
}

const MATRIX: Record<string, Row> = {
  get_project: {
    own: [
      { args: { project_id: P1 }, shows: ALPHA_NAME },
      { args: { project_identifier: "ALPHA" }, shows: ALPHA_NAME },
      { args: { project_name: ALPHA_NAME }, shows: ALPHA_NAME },
    ],
    foreign: [
      ...FOREIGN_PROJECTS,
      { project_name: BETA_NAME },
      { project_name: GAMMA_NAME },
      { project_name: DELTA_NAME },
      { project_name: EPSILON_NAME },
      { project_name: "No such project" },
    ].map((args) => ({ args, answer: PROJECT_NOT_FOUND })),
    roundTrips: 1,
  },
  get_task: {
    own: [
      { args: { task_id: 101 }, shows: "task 101 ALPHA-OPEN" },
      { args: { task_id: 101, include: ["comments", "subtasks"] }, shows: "comment on 101 ALPHA-OPEN" },
      { args: { task_id: 104 }, shows: "task 104 ALPHA-OPEN" },
    ],
    foreign: [
      ...FOREIGN_TASKS.map((id) => ({ args: { task_id: id }, answer: taskNotFound(id) })),
      ...FOREIGN_TASKS.map((id) => ({ args: { task_id: id, include: ["comments", "subtasks"] }, answer: taskNotFound(id) })),
    ],
    roundTrips: 2,
  },
  list_categories: projectRow("Category of Alpha ALPHA-OPEN", 2),
  list_columns: projectRow("Backlog of Alpha ALPHA-OPEN", 2),
  list_comments: taskRow("comment on 101 ALPHA-OPEN", 1),
  list_my_tasks: {
    ...projectRow("task 101 ALPHA-OPEN", 3),
    own: [
      ...projectRow("task 101 ALPHA-OPEN", 3).own,
      // 0.4.1: without a project, every visible project (S48).
      { args: {}, shows: "task 101 ALPHA-OPEN" },
    ],
  },
  list_overdue_tasks: {
    own: [
      { args: {}, shows: "task 101 ALPHA-OPEN" },
      { args: { scope: "mine" }, shows: "task 101 ALPHA-OPEN" },
      { args: { scope: "all" }, shows: "task 102 ALPHA-OPEN" },
      { args: { scope: "project", project_id: P1 }, shows: "task 102 ALPHA-OPEN" },
      { args: { scope: "project", project_identifier: "ALPHA" }, shows: "task 101 ALPHA-OPEN" },
    ],
    foreign: FOREIGN_PROJECTS.map((project) => ({ args: { scope: "project", ...project }, answer: PROJECT_NOT_FOUND })),
    roundTrips: 2,
  },
  list_project_users: projectRow("Anna Alpha", 2),
  list_projects: { own: [{ args: {}, shows: ALPHA_NAME }], foreign: [], roundTrips: 1 },
  list_subtasks: taskRow("step of 101 ALPHA-OPEN", 1),
  list_swimlanes: projectRow("Swimlane of Alpha ALPHA-OPEN", 2),
  list_tags: projectRow("Tag of Alpha ALPHA-OPEN", 2),
  list_tasks: {
    ...projectRow("task 101 ALPHA-OPEN", 3),
    own: [
      { args: { project_id: P1 }, shows: "task 103 ALPHA-OPEN" },
      { args: { project_identifier: "ALPHA" }, shows: "task 101 ALPHA-OPEN" },
      { args: { project_id: P1, status_id: 0 }, shows: "task 104 ALPHA-OPEN" },
    ],
  },
  search_tasks: {
    own: [
      { args: { project_id: P1, query: "status:open" }, shows: "task 101 ALPHA-OPEN" },
      { args: { project_identifier: "ALPHA", query: "status:open" }, shows: "task 102 ALPHA-OPEN" },
      { args: { all_projects: true, query: "status:open" }, shows: "task 103 ALPHA-OPEN" },
      { args: { project_id: P1, query: "status:open", assigned_to_me: true }, shows: "task 101 ALPHA-OPEN" },
      { args: { all_projects: true, query: "status:closed", assigned_to_me: true }, shows: "task 104 ALPHA-OPEN" },
    ],
    foreign: FOREIGN_PROJECTS.map((project) => ({ args: { ...project, query: "status:open" }, answer: PROJECT_NOT_FOUND })),
    roundTrips: 3,
  },
};

const READ_TOOLS = Object.entries(TOOL_ANNOTATIONS)
  .filter(([, annotations]) => annotations.readOnlyHint === true)
  .map(([name]) => name)
  .sort();

const rowOf = (tool: string): Row => {
  const row = MATRIX[tool];
  if (row === undefined) throw new Error(`the read tool ${tool} has no row in the matrix of delegated mode`);
  return row;
};

const firstArgs = (tool: string): Args => {
  const [first] = rowOf(tool).own;
  if (first === undefined) throw new Error(`the row of ${tool} has no call of its own`);
  return first.args;
};

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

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

const task = (id: number): { projectId: number } => {
  const found = h.fake.data.tasks.find((t) => t.id === id);
  if (found === undefined) throw new Error(`no task ${String(id)} in the fixtures`);
  return found;
};

const project = (id: number): { users?: Record<number, string>; groups?: Record<number, string> } => {
  const found = h.fake.data.projects.find((p) => p.id === id);
  if (found === undefined) throw new Error(`no project ${String(id)} in the fixtures`);
  return found;
};

const ids = (answer: ToolAnswer, key: string): number[] =>
  ((answer.structured as Record<string, { id: number }[]>)[key] ?? []).map((item) => item.id);

const lookups = (calls: readonly AclCall[]): number => calls.filter((call) => call.method === "getMe").length;

// ---------------------------------------------------------------------------
// Every read tool
// ---------------------------------------------------------------------------

describe("the matrix covers every read tool", () => {
  it("has exactly one row per tool annotated readOnlyHint: true", () => {
    expect(Object.keys(MATRIX).sort()).toEqual(READ_TOOLS);
    for (const tool of READ_TOOLS) expect(rowOf(tool).own.length, tool).toBeGreaterThan(0);
  });
});

describe.each(["http", "item"] as const)("every read tool, on behalf of Anna (a denied batch item answered as %s)", (denied) => {
  beforeEach(() => {
    h.fake.forbiddenInBatch = denied;
  });

  describe.each(READ_TOOLS)("%s", (tool) => {
    it("answers what is Anna's, and nothing of another project", async () => {
      for (const { args, shows } of rowOf(tool).own) {
        const answer = await h.callTool(FOR_ANNA, tool, args);
        const where = `${tool} ${JSON.stringify(args)}: ${answer.text.slice(0, 300)}`;

        expect(answer.isError, where).toBe(false);
        expect(answer.text, where).toContain(shows);
        expect(answer.text, where).not.toMatch(NOT_FOR_ANNA);
        expectDelegatedWire(answer.calls, SERVICE, ANNA.id, [P1]);
      }
    });

    it("answers the one fixed NOT_FOUND for everything else, whatever the cause", async () => {
      for (const { args, answer: expected } of rowOf(tool).foreign) {
        const answer = await h.callTool(FOR_ANNA, tool, args);
        const where = `${tool} ${JSON.stringify(args)}`;

        expect(answer.isError, where).toBe(true);
        expect(answer.text, where).toBe(expected);
        expect(answer.structured, where).toBeUndefined();
        expectDelegatedWire(answer.calls, SERVICE, ANNA.id, [P1]);
      }
    });

    it("answers FORBIDDEN, the same text, for an unknown person and for one without a common project", async () => {
      const unknown = await h.callTool({ user: SERVICE, onBehalfOf: UNKNOWN_PERSON }, tool, firstArgs(tool));
      const carla = await h.callTool({ user: SERVICE, onBehalfOf: CARLA.id }, tool, firstArgs(tool));

      expect(unknown.text).toBe(NO_PROJECT);
      expect(carla.text).toBe(NO_PROJECT);
      expect(unknown.isError && carla.isError).toBe(true);
      expectDelegatedWire(unknown.calls, SERVICE, UNKNOWN_PERSON, []);
      expectDelegatedWire(carla.calls, SERVICE, CARLA.id, []);
      // Nothing but the membership lookup reached Kanboard.
      expect([...new Set(carla.calls.map((call) => call.method))].sort()).toEqual(["getMe", "getMyProjects", "getProjectUserRole"]);
    });

    it("fails when the membership cannot be determined, and never answers with the account's own view (S34)", async () => {
      h.fail("getProjectUserRole", { http: 500 });

      const answer = await h.callTool(FOR_ANNA, tool, firstArgs(tool));

      expect(answer.isError).toBe(true);
      expect(answer.text).toMatch(/^UPSTREAM_ERROR \[getProjectUserRole\]: /);
      expect(answer.text).not.toMatch(ANY_PROJECT_DATA);
      expect(h.store.size).toBe(0);
    });

    it("costs the round trips the design says: 2 for the membership on a miss, none on a hit", async () => {
      const miss = await h.callTool(FOR_ANNA, tool, firstArgs(tool));
      const hit = await h.callTool(FOR_ANNA, tool, firstArgs(tool));

      expect(miss.isError || hit.isError).toBe(false);
      expect(hit.trips.length, JSON.stringify(hit.trips)).toBe(rowOf(tool).roundTrips);
      expect(miss.trips.length, JSON.stringify(miss.trips)).toBe(rowOf(tool).roundTrips + 2);
      expect(miss.trips.slice(0, 2)).toEqual([
        ["getMe", "getMyProjects"],
        ["getProjectUserRole", "getProjectUserRole", "getProjectUserRole"],
      ]);
    });
  });
});

// ---------------------------------------------------------------------------
// Who sees what
// ---------------------------------------------------------------------------

describe("the visible projects (S29)", () => {
  it("Anna: P1 only. Not P4 (the service account is not in it), not P5 (closed), not P2 or P3", async () => {
    const answer = await h.callTool(FOR_ANNA, "list_projects");

    expect(ids(answer, "projects")).toEqual([P1]);
    expect(answer.structured).toMatchObject({ total: 1 });
  });

  it("Bert, a member through a group only: P2, and nothing of P1", async () => {
    const projects = await h.callTool(FOR_BERT, "list_projects");
    const own = await h.callTool(FOR_BERT, "get_task", { task_id: 201, include: ["comments", "subtasks"] });
    const foreign = await h.callTool(FOR_BERT, "get_task", { task_id: 101 });
    const search = await h.callTool(FOR_BERT, "search_tasks", { all_projects: true, query: "status:open" });

    expect(ids(projects, "projects")).toEqual([P2]);
    expect(own.text).toContain("comment on 201 BETA-SECRET");
    expect(foreign.text).toBe(taskNotFound(101));
    expect(ids(search, "tasks")).toEqual([201, 202]);
    for (const answer of [projects, own, foreign, search]) {
      expect(answer.text).not.toMatch(NOT_FOR_BERT);
      expectDelegatedWire(answer.calls, SERVICE, BERT.id, [P2]);
    }
  });

  it("a disabled person keeps its roles in Kanboard: the one documented exception (S45)", async () => {
    const answer = await h.callTool({ user: SERVICE, onBehalfOf: DORA.id }, "list_projects");

    expect(ids(answer, "projects")).toEqual([P1]);
  });

  it("an application administrator gets the member projects only, like anyone (S44)", async () => {
    const anna = h.fake.data.users.find((u) => u.id === ANNA.id);
    if (anna !== undefined) anna.role = "app-admin";

    expect(ids(await h.callTool(FOR_ANNA, "list_projects"), "projects")).toEqual([P1]);
  });

  it("the dates of a project are days, also what earlier versions stored as epoch seconds", async () => {
    const stored = { start_date: "2026-11-30", end_date: "1795996800" };
    h.fake.rewrite = (call, result) => {
      if (call.method === "getMyProjects") return (result as object[]).map((row) => ({ ...row, ...stored }));
      return call.method.startsWith("getProjectBy") ? { ...(result as object), ...stored } : result;
    };
    const project = { id: P1, start_date: "2026-11-30", end_date: "2026-11-30" };

    expect((await h.callTool(FOR_ANNA, "list_projects")).structured).toMatchObject({ projects: [project] });
    for (const by of [{ project_id: P1 }, { project_identifier: "ALPHA" }, { project_name: ALPHA_NAME }]) {
      expect((await h.callTool(FOR_ANNA, "get_project", by)).structured).toMatchObject({ project });
    }
  });
});

// ---------------------------------------------------------------------------
// Lists and searches
// ---------------------------------------------------------------------------

describe("lists and searches stay inside the visible projects (S30)", () => {
  it("search_tasks with all_projects searches P1 only, and counts after the filter", async () => {
    const answer = await h.callTool(FOR_ANNA, "search_tasks", { all_projects: true, query: "task" });

    expect(ids(answer, "tasks")).toEqual([101, 102, 103, 104]);
    expect(answer.structured).toMatchObject({ total: 4, project_id: null });
    expect(answer.calls.filter((call) => call.method === "searchTasks" && call.params["query"] === "task").map((call) => call.params["project_id"])).toEqual([P1]);
  });

  it.each([`project:"${BETA_NAME}"`, "project:2", "project:Beta", `id:201`, `id:201 id:301 id:401`, `title:BETA-SECRET`, "BETA-SECRET"])(
    "a query that names another project or its tasks finds nothing: %s",
    async (query) => {
      const one = await h.callTool(FOR_ANNA, "search_tasks", { project_id: P1, query });
      const all = await h.callTool(FOR_ANNA, "search_tasks", { all_projects: true, query });

      for (const answer of [one, all]) {
        expect(answer.isError).toBe(false);
        expect(answer.structured).toMatchObject({ tasks: [], total: 0 });
        expect(answer.text).not.toMatch(NOT_FOR_ANNA.source.replace("BETA-SECRET|", ""));
        expectDelegatedWire(answer.calls, SERVICE, ANNA.id, [P1]);
      }
    },
  );

  it("all_projects counts its project limit after the filter, not over the account's projects", async () => {
    // The service account is in 28 projects, Anna in one of them.
    for (let id = 100; id < 125; id++) {
      h.fake.data.projects.push({ id, name: `Extra ${String(id)} GAMMA-SECRET`, identifier: `EXTRA${String(id)}`, users: { [SERVICE.id]: "project-viewer" } });
    }
    // 0.4.1: the limit is KANBOARD_MCP_ALL_PROJECTS_MAX (default 50); 20 is the limit of 0.4.0.
    const plain = await h.serve({ allProjectsMax: 20 });

    const forAnna = await h.callTool(FOR_ANNA, "search_tasks", { all_projects: true, query: "status:open" });
    const account = await h.callTool({ user: { ...SERVICE } }, "search_tasks", { all_projects: true, query: "status:open" }, plain.port);

    expect(ids(forAnna, "tasks")).toEqual([101, 102, 103]);
    expect(forAnna.trips[1]).toHaveLength(28);
    expectDelegatedWire(forAnna.calls, SERVICE, ANNA.id, [P1]);
    // The account itself, with its own token on a server without delegation, is over the limit.
    expect(account.text).toMatch(/^VALIDATION_ERROR \[search_tasks\]: all_projects searches at most 20 projects/);
  });

  it("list_tasks pages over the visible project only", async () => {
    const answer = await h.callTool(FOR_ANNA, "list_tasks", { project_id: P1, limit: 2, offset: 1 });

    expect(ids(answer, "tasks")).toEqual([102, 103]);
    expect(answer.structured).toMatchObject({ total: 3, limit: 2, offset: 1 });
  });

  it("list_project_users lists the people of a visible project only", async () => {
    const answer = await h.callTool(FOR_ANNA, "list_project_users", { project_id: P1 });

    expect(answer.text).toContain("Anna Alpha");
    expect(answer.text).not.toContain("Bert Beta");
    expect(answer.text).not.toContain("Carla Delta");
  });

  it("comments above the application role User stay hidden (S47)", async () => {
    const comments = await h.callTool(FOR_ANNA, "list_comments", { task_id: 101 });
    const included = await h.callTool(FOR_ANNA, "get_task", { task_id: 101, include: ["comments"] });

    expect(ids(comments, "comments")).toEqual([1011]);
    expect(comments.structured).toMatchObject({ total: 1 });
    expect(included.text).not.toMatch(/MANAGER-ONLY|ADMIN-ONLY/);
  });
});

// ---------------------------------------------------------------------------
// Me
// ---------------------------------------------------------------------------

describe("me is the person, never the service account (S31, S46)", () => {
  it("list_my_tasks: Anna's open tasks, searched by her id", async () => {
    const answer = await h.callTool(FOR_ANNA, "list_my_tasks", { project_id: P1 });

    // Not 102 (the service account's), not 103 (Bert's), not 104 (closed).
    expect(ids(answer, "tasks")).toEqual([101]);
    expect(answer.calls.filter((call) => call.method === "searchTasks").map((call) => call.params)).toContainEqual({
      project_id: P1,
      query: "status:open assignee:11",
    });
  });

  it("list_my_tasks fails when Kanboard returns a row that is not the person's", async () => {
    // A Kanboard that ignored the assignee filter.
    h.fake.rewrite = (call, value): unknown => {
      if (call.method !== "searchTasks" || !String(call.params["query"]).startsWith("status:open assignee:")) return value;
      return h.fake.data.tasks
        .filter((t) => t.projectId === P1)
        .map((t) => ({ id: String(t.id), project_id: "1", title: t.title, is_active: "1", column_id: "11", swimlane_id: "11", owner_id: String(t.ownerId ?? 0), creator_id: "0", category_id: "0", date_creation: "1", date_modification: "1", date_due: "0", date_started: "0", date_moved: "0", date_completed: "0" }));
    };

    const answer = await h.callTool(FOR_ANNA, "list_my_tasks", { project_id: P1 });

    expect(answer.text).toMatch(/^UPSTREAM_ERROR \[searchTasks\]: /);
    expect(answer.text).not.toMatch(ANY_PROJECT_DATA);
  });

  it("search_tasks with assigned_to_me keeps Anna's tasks by owner id", async () => {
    const open = await h.callTool(FOR_ANNA, "search_tasks", { project_id: P1, query: "status:open", assigned_to_me: true });
    const all = await h.callTool(FOR_ANNA, "search_tasks", { all_projects: true, query: "task", assigned_to_me: true });

    expect(ids(open, "tasks")).toEqual([101]);
    // Her tasks in P2, P3, P4 and P5 are not hers to see through this server.
    expect(ids(all, "tasks")).toEqual([101, 104]);
    expect(all.structured).toMatchObject({ total: 2 });
    // Kanboard is never asked who the caller is for it: the only getMe is the one of the membership lookup.
    expect([...open.calls, ...all.calls].filter((call) => call.method === "getMe").map((call) => call.batch)).toEqual([true]);
  });

  it.each([
    "assignee:me",
    "ASSIGNEE:me",
    'assignee:"me"',
    'assignee:m"e',
    'assignee:"me"x',
    'assignee:me"',
    "creator:me",
    "CREATOR:ME",
    "subtask:assignee:me",
    'SubTask:Assignee:"me"',
    "status:open assignee:me due:<today release notes",
    "release notes creator:me",
    "assignee: me",
  ])("search_tasks refuses %j with the exact VALIDATION_ERROR, and Kanboard is not called", async (query) => {
    const one = await h.callTool(FOR_ANNA, "search_tasks", { project_id: P1, query });
    const all = await h.callTool(FOR_ANNA, "search_tasks", { all_projects: true, query });
    const mine = await h.callTool(FOR_ANNA, "search_tasks", { project_id: P1, query, assigned_to_me: true });

    for (const answer of [one, all, mine]) {
      expect(answer.isError).toBe(true);
      expect(answer.text).toBe(ME_REFUSED);
    }
    expect(h.fake.calls).toEqual([]);
  });

  it.each([
    ["assignee:melanie", []],
    ["assignee:anna", [101, 104]],
    ["assignee:11", [101, 104]],
    ["assignee:90", [102]],
    ["assignee:nobody", []],
    ["assignee:anybody status:open", [101, 102, 103]],
    ["status:open me", []],
    ["title:101", [101]],
    ['assignee:"Anna Alpha"', [101, 104]],
  ] as [string, number[]][])("search_tasks sends %j to Kanboard unchanged", async (query, expected) => {
    const answer = await h.callTool(FOR_ANNA, "search_tasks", { project_id: P1, query });

    expect(answer.isError, answer.text).toBe(false);
    expect(ids(answer, "tasks")).toEqual(expected);
    expect(answer.calls.find((call) => call.method === "searchTasks")?.params).toEqual({ project_id: P1, query });
  });
});

// ---------------------------------------------------------------------------
// Overdue
// ---------------------------------------------------------------------------

describe("list_overdue_tasks (design section 8)", () => {
  it("mine: overdue in the visible projects and assigned to the person", async () => {
    const answer = await h.callTool(FOR_ANNA, "list_overdue_tasks");

    // Not 102 (the service account's own), not 202 / 301 / 401 / 501 (hers, elsewhere).
    expect(ids(answer, "tasks")).toEqual([101]);
    expect(answer.structured).toMatchObject({ total: 1 });
  });

  it("all: overdue in the visible projects, whoever they are assigned to", async () => {
    expect(ids(await h.callTool(FOR_ANNA, "list_overdue_tasks", { scope: "all" }), "tasks")).toEqual([101, 102]);
  });

  it("project: that project if it is visible", async () => {
    expect(ids(await h.callTool(FOR_ANNA, "list_overdue_tasks", { scope: "project", project_id: P1 }), "tasks")).toEqual([101, 102]);
    expect((await h.callTool(FOR_ANNA, "list_overdue_tasks", { scope: "project", project_id: P2 })).text).toBe(PROJECT_NOT_FOUND);
  });

  it("never uses Kanboard's own 'my' or 'all' overdue calls, and reads the visible projects in one batch", async () => {
    const mine = await h.callTool(FOR_BERT, "list_overdue_tasks");
    const all = await h.callTool(FOR_BERT, "list_overdue_tasks", { scope: "all" });

    expect(ids(mine, "tasks")).toEqual([201]);
    expect(ids(all, "tasks")).toEqual([201, 202]);
    const methods = [...mine.calls, ...all.calls].map((call) => call.method);
    expect(methods).not.toContain("getMyOverdueTasks");
    expect(methods).not.toContain("getOverdueTasks");
    expect(all.trips[0]).toEqual(["getOverdueTasksByProject"]);
  });
});

// ---------------------------------------------------------------------------
// Task ids: verify after read
// ---------------------------------------------------------------------------

describe("what is read by task id is verified after the read (design section 6)", () => {
  it("list_comments and list_subtasks: one batch [the list, getTask]", async () => {
    await h.callTool(FOR_ANNA, "list_projects");

    const comments = await h.callTool(FOR_ANNA, "list_comments", { task_id: 101 });
    const subtasks = await h.callTool(FOR_ANNA, "list_subtasks", { task_id: 101 });

    expect(comments.trips).toEqual([["getAllComments", "getTask"]]);
    expect(subtasks.trips).toEqual([["getAllSubtasks", "getTask"]]);
  });

  it("get_task: the task row, then one batch that ends with the id search in that project", async () => {
    await h.callTool(FOR_ANNA, "list_projects");

    const answer = await h.callTool(FOR_ANNA, "get_task", { task_id: 101, include: ["comments", "subtasks"] });

    expect(answer.trips).toEqual([["getTask"], ["getTaskTags", "getAllComments", "getAllSubtasks", "searchTasks"]]);
    expect(answer.calls.at(-1)).toMatchObject({ method: "searchTasks", params: { project_id: P1, query: "id:101" } });
  });

  describe.each(["http", "item"] as const)("a denied batch item answered as %s", (denied) => {
    beforeEach(() => {
      h.fake.forbiddenInBatch = denied;
    });

    it.each(["get_task", "list_comments", "list_subtasks"])(
      "%s: the same bytes for a task that is in another project of the account, in a project without it, or nowhere",
      async (tool) => {
        const args = { task_id: 777, ...(tool === "get_task" ? { include: ["comments", "subtasks"] } : {}) };
        h.fake.data.tasks.push({
          id: 777,
          projectId: P2,
          title: "task 777 BETA-SECRET",
          comments: [{ id: 7771, userId: BERT.id, text: "comment on 777 BETA-SECRET" }],
          subtasks: [{ id: 7775, title: "step of 777 BETA-SECRET" }],
        });
        await h.callTool(FOR_ANNA, "list_projects");
        const answers: ToolAnswer[] = [];

        // 1. In P2: the service account may read it, Anna may not.
        answers.push(await h.callTool(FOR_ANNA, tool, args));
        // 2. In P3: the same, another project.
        task(777).projectId = P3;
        answers.push(await h.callTool(FOR_ANNA, tool, args));
        // 3. In P4: the service account may not read it either (Kanboard answers 403).
        task(777).projectId = P4;
        answers.push(await h.callTool(FOR_ANNA, tool, args));
        // 4. Gone: the id does not exist (Kanboard answers 403 as well).
        h.fake.data.tasks = h.fake.data.tasks.filter((t) => t.id !== 777);
        answers.push(await h.callTool(FOR_ANNA, tool, args));

        expect(answers.map((answer) => answer.text)).toEqual(Array.from({ length: 4 }, () => taskNotFound(777)));
        expect(new Set(answers.map((answer) => JSON.stringify([answer.status, answer.isError, answer.structured]))).size).toBe(1);
        // Each cause costs the same: one round trip to Kanboard.
        expect(answers.map((answer) => answer.trips.length)).toEqual([1, 1, 1, 1]);
      },
    );

    it("a task that moves out is not found from the next call on, with the cache still alive; one that moves in is readable at once", async () => {
      expect((await h.callTool(FOR_ANNA, "get_task", { task_id: 101 })).isError).toBe(false);

      task(101).projectId = P2;
      const out = await h.callTool(FOR_ANNA, "get_task", { task_id: 101 });
      const comments = await h.callTool(FOR_ANNA, "list_comments", { task_id: 101 });

      task(201).projectId = P1;
      const moved = await h.callTool(FOR_ANNA, "get_task", { task_id: 201, include: ["comments"] });

      expect(out.text).toBe(taskNotFound(101));
      expect(comments.text).toBe(taskNotFound(101));
      // No membership lookup in between: the project of a task is not what is cached.
      expect(lookups([...out.calls, ...comments.calls, ...moved.calls])).toBe(0);
      // Readable with its older comments, as in the web interface.
      expect(moved.isError).toBe(false);
      expect(moved.text).toContain("comment on 201 BETA-SECRET");
    });

    it.each([
      ["list_comments", "getTask", "comment on 101"],
      ["list_subtasks", "getTask", "step of 101"],
    ])("%s: a task that moves to another project of the account DURING the call is not released", async (tool, at, secret) => {
      await h.callTool(FOR_ANNA, "list_projects");
      // After the list was read, right before the lookup of the same batch is executed.
      h.fake.beforeCall = (call): void => {
        if (call.method === at && call.batch && call.index > 0) task(101).projectId = P2;
      };

      const answer = await h.callTool(FOR_ANNA, tool, { task_id: 101 });

      expect(answer.text).toBe(taskNotFound(101));
      expect(answer.text).not.toContain(secret);
      // Kanboard did hand the list out: only the check after it kept it back.
      expect(answer.trips).toEqual([[tool === "list_comments" ? "getAllComments" : "getAllSubtasks", "getTask"]]);
    });

    it.each([
      ["another project of the account", P2],
      ["a project without the account", P4],
    ])("get_task: a task that moves to %s between the task row and its enrichment is not released", async (_name, target) => {
      await h.callTool(FOR_ANNA, "list_projects");
      h.fake.beforeCall = (call): void => {
        if (call.method === "getTaskTags") task(101).projectId = target;
      };

      const answer = await h.callTool(FOR_ANNA, "get_task", { task_id: 101, include: ["comments", "subtasks"] });

      expect(answer.text).toBe(taskNotFound(101));
      expect(answer.structured).toBeUndefined();
    });

    it("get_task: a task that moves right before the id search that ends the batch is not released", async () => {
      await h.callTool(FOR_ANNA, "list_projects");
      h.fake.beforeCall = (call): void => {
        if (call.method === "searchTasks" && call.batch && String(call.params["query"]).startsWith("id:")) task(101).projectId = P2;
      };

      const answer = await h.callTool(FOR_ANNA, "get_task", { task_id: 101, include: ["comments", "subtasks"] });

      expect(answer.text).toBe(taskNotFound(101));
      // Tags, comments and subtasks were read; the search after them did not find the task in P1.
      expect(answer.trips.at(-1)).toEqual(["getTaskTags", "getAllComments", "getAllSubtasks", "searchTasks"]);
    });

    it("a list: a task that leaves the project while its tags are read fails the call", async () => {
      await h.callTool(FOR_ANNA, "list_projects");
      h.fake.beforeCall = (call): void => {
        if (call.method === "getTaskTags" && call.params["task_id"] === 102) task(102).projectId = P2;
      };

      const search = await h.callTool(FOR_ANNA, "search_tasks", { project_id: P1, query: "status:open" });

      expect(search.isError).toBe(true);
      // Review finding F4: a result over several tasks does not name the one that left
      // (it was `NOT_FOUND: Task 102 not found.`).
      expect(search.text).toBe("UPSTREAM_ERROR: Kanboard's data changed while this result was read; repeat the call.");
      expect(search.structured).toBeUndefined();
    });
  });

  it("the tags of a search result are looked up again by task id, after they were read", async () => {
    await h.callTool(FOR_ANNA, "list_projects");

    const answer = await h.callTool(FOR_ANNA, "search_tasks", { project_id: P1, query: "status:open" });

    expect(answer.trips.at(-1)).toEqual(["getTaskTags", "getTaskTags", "getTaskTags", "getTask", "getTask", "getTask"]);
  });
});

// ---------------------------------------------------------------------------
// Rows Kanboard should never return
// ---------------------------------------------------------------------------

describe("a row of another project fails the call (design section 5)", () => {
  it.each([
    ["list_tasks", "getAllTasks", { project_id: P1 }],
    ["search_tasks", "searchTasks", { project_id: P1, query: "status:open" }],
    ["list_columns", "getColumns", { project_id: P1 }],
    ["list_categories", "getAllCategories", { project_id: P1 }],
    ["list_tags", "getTagsByProject", { project_id: P1 }],
    ["list_swimlanes", "getActiveSwimlanes", { project_id: P1 }],
    ["list_overdue_tasks", "getOverdueTasksByProject", { scope: "project", project_id: P1 }],
    ["list_overdue_tasks", "getOverdueTasksByProject", { scope: "all" }],
  ] as [string, string, Args][])("%s: %s", async (tool, method, args) => {
    h.fake.rewrite = (call, value): unknown =>
      call.method === method && Array.isArray(value)
        ? [...(value as Record<string, unknown>[]), { ...(value[0] as Record<string, unknown>), id: "9999", project_id: "2", title: "smuggled BETA-SECRET", name: "smuggled BETA-SECRET" }]
        : value;

    const answer = await h.callTool(FOR_ANNA, tool, args);

    expect(answer.isError).toBe(true);
    expect(answer.text).toMatch(new RegExp(`^UPSTREAM_ERROR \\[${method}\\]: `));
    expect(answer.text).not.toMatch(ANY_PROJECT_DATA);
  });
});

// ---------------------------------------------------------------------------
// The service account
// ---------------------------------------------------------------------------

describe("the service account is checked against Kanboard's own answer (design section 3)", () => {
  it.each([
    ["an application manager", MANAGER_SERVICE, "role_not_app_user"],
    ["an application administrator", ADMIN_SERVICE, "role_not_app_user"],
    ["an account whose getMe has no role", NO_ROLE_SERVICE, "role_missing"],
    ["an account Kanboard reports as not active", INACTIVE_FLAG_SERVICE, "inactive"],
    ["an account Kanboard knows under a name that is not listed", RENAMED_SERVICE, "username_not_listed"],
  ])("%s is refused on every tool call, nothing is cached and nothing is read", async (_name, account, reason) => {
    const from = h.logLines().length;

    const first = await h.callTool({ user: account, onBehalfOf: ANNA.id }, "list_projects");
    const second = await h.callTool({ user: account, onBehalfOf: ANNA.id }, "get_task", { task_id: 101 });

    for (const answer of [first, second]) {
      expect(answer.isError).toBe(true);
      expect(answer.text).toBe(SERVICE_ACCOUNT_REFUSED);
      expect(answer.trips).toEqual([["getMe", "getMyProjects"]]);
    }
    expect(h.store.size).toBe(0);
    expect(h.logLines().slice(from).filter((line) => line["reason"] === reason)).toHaveLength(2);
  });

  it("the service account may not ask on behalf of itself: it never gets its own, unfiltered view", async () => {
    const first = await h.callTool({ user: SERVICE, onBehalfOf: SERVICE.id }, "list_projects");
    const second = await h.callTool({ user: SERVICE, onBehalfOf: SERVICE.id }, "search_tasks", { all_projects: true, query: "task" });

    for (const answer of [first, second]) {
      expect(answer.isError).toBe(true);
      expect(answer.text).toBe("FORBIDDEN: a service account cannot send requests on behalf of itself.");
      expect(answer.text).not.toMatch(ANY_PROJECT_DATA);
      expect(answer.trips).toEqual([["getMe", "getMyProjects"]]);
    }
    expect(h.store.size).toBe(0);
  });

  it("a manager account would have shown comments an ordinary user must not see", async () => {
    // What the rule prevents: the same call with the manager's own token, outside delegated mode.
    const answer = await h.callTool({ user: MANAGER_SERVICE }, "list_comments", { task_id: 101 }, (await h.serve()).port);

    expect(answer.text).toContain("MANAGER-ONLY");
  });
});

// ---------------------------------------------------------------------------
// Lookup failures
// ---------------------------------------------------------------------------

describe("when the membership cannot be determined (S34)", () => {
  it.each([
    ["getMe fails", "getMe", { http: 500 } as const, /^UPSTREAM_ERROR \[getMe\]: /],
    ["getMyProjects is answered with an error", "getMyProjects", { rpc: { code: -32603, message: "Internal error" } } as const, /^UPSTREAM_ERROR \[getMyProjects\]: /],
    ["a role call is answered with an error", "getProjectUserRole", { rpc: { code: -32603, message: "Internal error" } } as const, /^UPSTREAM_ERROR \[getProjectUserRole\]: /],
    ["the role batch fails", "getProjectUserRole", { http: 500 } as const, /^UPSTREAM_ERROR \[getProjectUserRole\]: /],
  ])("%s: the call fails, nothing is cached, and the next call looks up again", async (_name, method, failure, expected) => {
    const stop = h.fail(method, failure);

    const failed = await h.callTool(FOR_ANNA, "list_projects");
    stop();
    const retried = await h.callTool(FOR_ANNA, "list_projects");

    expect(failed.isError).toBe(true);
    expect(failed.text).toMatch(expected);
    expect(failed.text).not.toMatch(ANY_PROJECT_DATA);
    expect(lookups(retried.calls)).toBe(1);
    expect(ids(retried, "projects")).toEqual([P1]);
    expect(h.store.size).toBe(1);
  });

  it.each([
    ["null", null],
    ["false", false],
    ["a number", 1],
    ["an object", { role: "project-member" }],
  ])("a role answer that is %s instead of a string: the call fails, nothing is cached", async (_name, role) => {
    h.fake.rewrite = (call, value): unknown =>
      call.method === "getProjectUserRole" && call.params["project_id"] === P3 ? role : value;

    const answer = await h.callTool(FOR_ANNA, "list_projects");

    expect(answer.text).toMatch(/^UPSTREAM_ERROR \[getProjectUserRole\]: /);
    expect(h.store.size).toBe(0);
  });

  describe("a timeout", () => {
    let quick: RunningServer;

    beforeAll(async () => {
      quick = await h.serve({ timeoutMs: 250, delegation: { users: [SERVICE.username], cacheSeconds: 60 } });
    });

    it("fails the call with TIMEOUT, caches nothing, and the next call looks up again", async () => {
      // A person nobody else asks for in this file: the process-wide cache holds nothing for it.
      const forDora: Caller = { user: SERVICE, onBehalfOf: DORA.id };
      const stop = h.fail("getProjectUserRole", "hang");

      const failed = await h.callTool(forDora, "list_projects", {}, quick.port);
      stop();
      const retried = await h.callTool(forDora, "list_projects", {}, quick.port);

      expect(failed.isError).toBe(true);
      expect(failed.text).toMatch(/^TIMEOUT \[getProjectUserRole\]: /);
      expect(failed.text).not.toMatch(ANY_PROJECT_DATA);
      expect(lookups(retried.calls)).toBe(1);
      expect(ids(retried, "projects")).toEqual([P1]);
    });
  });
});

// ---------------------------------------------------------------------------
// The cache
// ---------------------------------------------------------------------------

describe("the membership cache (S35)", () => {
  it("a person removed from a project stays visible until the entry expires, then is gone", async () => {
    const before = await h.callTool(FOR_ANNA, "list_tasks", { project_id: P1 });
    Reflect.deleteProperty(project(P1).users ?? {}, ANNA.id);

    h.clock.advance(59_999);
    const cached = await h.callTool(FOR_ANNA, "list_tasks", { project_id: P1 });
    h.clock.advance(1);
    const expired = await h.callTool(FOR_ANNA, "list_tasks", { project_id: P1 });

    expect(lookups(before.calls)).toBe(1);
    expect(cached.isError).toBe(false);
    expect(lookups(cached.calls)).toBe(0);
    expect(lookups(expired.calls)).toBe(1);
    expect(expired.text).toBe(NO_PROJECT);
  });

  it("a person added to a project sees it once the entry has expired", async () => {
    expect((await h.callTool(FOR_ANNA, "get_task", { task_id: 301 })).text).toBe(taskNotFound(301));
    (project(P3).users ??= {})[ANNA.id] = "project-viewer";

    h.clock.advance(59_999);
    const cached = await h.callTool(FOR_ANNA, "get_task", { task_id: 301 });
    h.clock.advance(1);
    const expired = await h.callTool(FOR_ANNA, "get_task", { task_id: 301 });

    expect(cached.text).toBe(taskNotFound(301));
    expect(expired.isError).toBe(false);
    expect(expired.text).toContain("task 301 GAMMA-SECRET");
  });

  it("is keyed by the person: one person's projects are never another's", async () => {
    const anna = await h.callTool(FOR_ANNA, "list_projects");
    const bert = await h.callTool(FOR_BERT, "list_projects");
    const annaAgain = await h.callTool(FOR_ANNA, "list_projects");

    expect(ids(anna, "projects")).toEqual([P1]);
    expect(ids(bert, "projects")).toEqual([P2]);
    expect(ids(annaAgain, "projects")).toEqual([P1]);
    expect([lookups(anna.calls), lookups(bert.calls), lookups(annaAgain.calls)]).toEqual([1, 1, 0]);
    expect(h.store.size).toBe(2);
  });

  it("is keyed by the token: another token for the same username looks up for itself", async () => {
    await h.callTool(FOR_ANNA, "list_projects");
    // The token is rotated, and Anna leaves P1: the entry of the old token is still alive.
    const service = h.fake.data.users.find((u) => u.id === SERVICE.id);
    if (service !== undefined) service.token = "svc-second-token-never-log-42";
    Reflect.deleteProperty(project(P1).users ?? {}, ANNA.id);

    const rotated = await h.callTool({ user: { username: SERVICE.username, token: "svc-second-token-never-log-42" }, onBehalfOf: ANNA.id }, "list_projects");

    expect(lookups(rotated.calls)).toBe(1);
    expect(rotated.text).toBe(NO_PROJECT);
    expect(h.store.size).toBe(2);
    expect(h.log()).not.toContain("svc-second-token-never-log-42");
  });

  it("holds project ids and two times, nothing else", async () => {
    await h.callTool(FOR_ANNA, "get_task", { task_id: 101, include: ["comments", "subtasks"] });

    const [[key, entry] = []] = [...h.store.entries()];
    expect(key).toMatch(/^[0-9a-f]{64}:11$/);
    expect(entry).toEqual({ projects: new Set([P1]), storedAt: h.clock.now(), expiresAt: h.clock.now() + 60_000 });
  });

  it("with a cache of 0 seconds every call looks up, and nothing is stored", async () => {
    const uncached = await h.serve({ delegation: { users: [SERVICE.username], cacheSeconds: 0 } });

    const first = await h.callTool(FOR_ANNA, "list_projects", {}, uncached.port);
    Reflect.deleteProperty(project(P1).users ?? {}, ANNA.id);
    const second = await h.callTool(FOR_ANNA, "list_projects", {}, uncached.port);

    expect([lookups(first.calls), lookups(second.calls)]).toEqual([1, 1]);
    // The removal takes effect at once.
    expect(second.text).toBe(NO_PROJECT);
  });

  it("identical requests that arrive together share one lookup", async () => {
    let arrived: () => void = () => undefined;
    let release: () => void = () => undefined;
    const lookupArrived = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.fake.beforeTrip = async (calls): Promise<void> => {
      if (calls.some((call) => call.method === "getMe")) {
        arrived();
        await gate;
      }
    };

    const answers = [1, 2, 3, 4].map(() => h.callTool(FOR_ANNA, "list_projects"));
    await lookupArrived;
    // The other three are waiting for the first one's lookup by now.
    await new Promise((resolve) => setTimeout(resolve, 100));
    release();
    const done = await Promise.all(answers);

    expect(done.map((answer) => ids(answer, "projects"))).toEqual([[P1], [P1], [P1], [P1]]);
    expect(h.fake.calls.filter((call) => call.method === "getMe")).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Isolation
// ---------------------------------------------------------------------------

describe("two persons behind ONE service account (S7, S35)", () => {
  it("interleaved and finished in reverse order, never see each other's projects", async () => {
    interface Gate {
      arrive: () => void;
      arrived: Promise<void>;
      release: () => void;
      released: Promise<void>;
    }
    const gates = new Map<number, Gate>();
    for (const person of [ANNA.id, BERT.id]) {
      let arrive: () => void = () => undefined;
      let release: () => void = () => undefined;
      const arrived = new Promise<void>((resolve) => {
        arrive = resolve;
      });
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      gates.set(person, { arrive, arrived, release, released });
    }
    // Each person's membership lookup is held at its role batch.
    h.fake.beforeTrip = async (calls): Promise<void> => {
      const role = calls.find((call) => call.method === "getProjectUserRole");
      const gate = role === undefined ? undefined : gates.get(Number(role.params["user_id"]));
      if (gate === undefined) return;
      gate.arrive();
      await gate.released;
    };
    const anna = gates.get(ANNA.id);
    const bert = gates.get(BERT.id);
    if (anna === undefined || bert === undefined) throw new Error("gates");

    const forAnna = h.callTool(FOR_ANNA, "search_tasks", { all_projects: true, query: "task" });
    await anna.arrived;
    const forBert = h.callTool(FOR_BERT, "search_tasks", { all_projects: true, query: "task" });
    await bert.arrived;
    bert.release();
    const bertsAnswer = await forBert;
    anna.release();
    const annasAnswer = await forAnna;

    expect(ids(bertsAnswer, "tasks")).toEqual([201, 202]);
    expect(bertsAnswer.text).not.toMatch(NOT_FOR_BERT);
    expect(ids(annasAnswer, "tasks")).toEqual([101, 102, 103, 104]);
    expect(annasAnswer.text).not.toMatch(NOT_FOR_ANNA);
    // Both ran with the same credentials: only the person differs.
    expect(new Set(h.fake.calls.map((call) => `${String(call.username)}:${String(call.token)}`))).toEqual(
      new Set([`${SERVICE.username}:${SERVICE.token}`]),
    );
    const searched = (person: number): unknown[] =>
      h.fake.calls.filter((call) => call.method === "getProjectUserRole" && call.params["user_id"] === person).map((call) => call.params["project_id"]);
    expect(searched(ANNA.id)).toEqual([P1, P2, P3]);
    expect(searched(BERT.id)).toEqual([P1, P2, P3]);
    expect(h.fake.calls.filter((call) => call.method === "searchTasks" && call.params["query"] === "task").map((call) => call.params["project_id"]).sort()).toEqual([P1, P2]);
  });
});

// ---------------------------------------------------------------------------
// Modes 1 and 2 are untouched
// ---------------------------------------------------------------------------

describe("without the header, an account that is not a delegate is served as before (S26)", () => {
  let plain: RunningServer;

  beforeAll(async () => {
    plain = await h.serve();
  });

  it.each([
    ["list_projects", {}],
    ["get_project", { project_identifier: "BETA" }],
    ["get_task", { task_id: 201, include: ["comments", "subtasks"] }],
    ["list_tasks", { project_id: P2 }],
    ["list_my_tasks", { project_id: P1 }],
    ["search_tasks", { project_id: P1, query: "assignee:me status:open" }],
    ["search_tasks", { all_projects: true, query: "status:open", assigned_to_me: true }],
    ["list_overdue_tasks", {}],
    ["list_comments", { task_id: 201 }],
    ["get_task", { task_id: 401 }],
    ["get_project", { project_id: P4 }],
    ["get_project", { project_identifier: "NOPE" }],
  ] as [string, Args][])("%s %j: the same answer and the same Kanboard calls with delegation on and off", async (tool, args) => {
    const withDelegation = await h.callTool({ user: PAULA }, tool, args);
    const without = await h.callTool({ user: PAULA }, tool, args, plain.port);

    expect(withDelegation.text).toBe(without.text);
    expect([withDelegation.status, withDelegation.isError]).toEqual([without.status, without.isError]);
    expect(withDelegation.trips).toEqual(without.trips);
    expect(withDelegation.calls.map((call) => [call.method, call.params])).toEqual(without.calls.map((call) => [call.method, call.params]));
    // Kanboard's own ACL decides, with the caller's own credentials: no lookup of anyone's membership.
    expect(withDelegation.calls.map((call) => call.method)).not.toContain("getProjectUserRole");
    expect(h.store.size).toBe(0);
  });

  it("me is Kanboard's me, the write tools exist, and both of Paula's projects are hers", async () => {
    const mine = await h.callTool({ user: PAULA }, "search_tasks", { project_id: P1, query: "assignee:me" });
    const projects = await h.callTool({ user: PAULA }, "list_projects");
    const comment = await h.callTool({ user: PAULA }, "create_comment", { task_id: 101, content: "from paula" });

    expect(mine.calls.find((call) => call.method === "searchTasks")?.params).toEqual({ project_id: P1, query: "assignee:me" });
    expect(ids(projects, "projects")).toEqual([P1, P2]);
    expect(comment.isError).toBe(false);
    expect(comment.calls.map((call) => call.method)).toEqual(["getMe", "createComment"]);
  });
});
