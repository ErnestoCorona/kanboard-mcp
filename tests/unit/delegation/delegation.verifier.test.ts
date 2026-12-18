/**
 * Regression tests from the independent security review of delegated mode
 * (HTTP "on behalf of", specs S27, S32; design sections 2, 5, 6, 7).
 *
 * Each block names the finding it pins. They run against the fake Kanboard
 * with ACL and the real HTTP transport (`./harness.ts`).
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { IncomingMessage } from "node:http";
import { admit, ON_BEHALF_OF_HEADER, type AdmissionPolicy, type RequestIdentity } from "../../../src/transports/http-shared.js";
import { ANNA, NOT_FOR_ANNA, P2, P4, SERVICE } from "./fixtures.js";
import { startHarness, type Caller, type Harness } from "./harness.js";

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

// ---------------------------------------------------------------------------
// F1 (design section 2, Q1): a listed account never gets its own view without the header
// ---------------------------------------------------------------------------

describe("a delegate account written with another spelling (MySQL compares usernames without case and trailing spaces)", () => {
  const ON: AdmissionPolicy = { allowedOrigins: [], allowAppMode: false, delegation: { users: ["lotse-svc"] } };
  const basic = (username: string): string => `Basic ${Buffer.from(`${username}:token-0123456789`).toString("base64")}`;
  const run = (headers: Record<string, string>): { result: ReturnType<typeof admit>; identity: RequestIdentity } => {
    const identity: RequestIdentity = {};
    return { result: admit({ headers } as unknown as IncomingMessage, ON, identity, "kanboard-mcp"), identity };
  };

  it.each(["Lotse-Svc", "LOTSE-SVC", "lotse-svc ", "lotse-svc   ", "Lotse-Svc "])(
    "%j WITHOUT the header is refused with 403: Kanboard may authenticate it as the delegate",
    (username) => {
      const { result, identity } = run({ authorization: basic(username) });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.refusal.status).toBe(403);
      expect(identity.refused).toBeDefined();
    },
  );

  it.each(["Lotse-Svc", "lotse-svc "])("%j WITH the header stays refused with 403", (username) => {
    const { result } = run({ authorization: basic(username), [ON_BEHALF_OF_HEADER]: "11" });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.refusal.status).toBe(403);
  });

  it.each(["paula", "lotse", "lotse-svc2", " lotse-svc"])("%j, another account, is served without the header as before", (username) => {
    expect(run({ authorization: basic(username) }).result.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// F2 (S32): not visible = does not exist, also when Kanboard's row does not pass the strict schema
// ---------------------------------------------------------------------------

describe("a task of another project whose row the schema refuses answers like a task that does not exist (S32)", () => {
  // `description: null` is what Kanboard stores for a task created without a description.
  it.each([
    ["description", null],
    ["color_id", null],
    ["reference", null],
  ])("getTask with %s: %j", async (field, value) => {
    h.fake.rewrite = (call, result) =>
      call.method === "getTask" && call.params["task_id"] === 201 ? { ...(result as object), [field]: value } : result;
    await h.callTool(FOR_ANNA, "list_projects");

    for (const [tool, extra] of [
      ["get_task", {}],
      ["get_task", { include: ["comments", "subtasks"] }],
      ["list_comments", {}],
      ["list_subtasks", {}],
    ] as const) {
      const hidden = await h.callTool(FOR_ANNA, tool, { task_id: 201, ...extra });
      const missing = await h.callTool(FOR_ANNA, tool, { task_id: MISSING_TASK, ...extra });

      expect(hidden.text, tool).toBe(taskNotFound(201));
      expect(missing.text, tool).toBe(taskNotFound(MISSING_TASK));
      expect(hidden.trips, tool).toEqual(missing.trips);
    }
  });

  it.each(["getProjectByIdentifier", "getProjectByName"])("%s with a row the schema refuses", async (method) => {
    h.fake.rewrite = (call, result) =>
      call.method === method && result !== false && (result as { id: string }).id === String(P2)
        ? { ...(result as object), name: null }
        : result;
    await h.callTool(FOR_ANNA, "list_projects");

    const args = method === "getProjectByIdentifier" ? { project_identifier: "BETA" } : { project_name: "Beta BETA-SECRET" };
    const hidden = await h.callTool(FOR_ANNA, "get_project", args);

    expect(hidden.text).toBe(PROJECT_NOT_FOUND);
  });
});

// ---------------------------------------------------------------------------
// F3 (design section 5): readBatch checks each item by the rule of its method
// ---------------------------------------------------------------------------

describe("get_task with include: a comment or subtask row of ANOTHER task fails the call, as list_comments does", () => {
  it("comments", async () => {
    h.fake.rewrite = (call, result) =>
      call.method === "getAllComments" && call.params["task_id"] === 101
        ? [...(result as object[]), { id: "9", task_id: "201", user_id: "22", date_creation: "1", date_modification: "1", comment: "foreign BETA-SECRET", username: "bert", name: "Bert" }]
        : result;

    const list = await h.callTool(FOR_ANNA, "list_comments", { task_id: 101 });
    const get = await h.callTool(FOR_ANNA, "get_task", { task_id: 101, include: ["comments"] });

    expect(list.isError).toBe(true);
    expect(get.isError).toBe(true);
    expect(get.text).not.toMatch(NOT_FOR_ANNA);
  });

  it("subtasks", async () => {
    h.fake.rewrite = (call, result) =>
      call.method === "getAllSubtasks" && call.params["task_id"] === 101
        ? [...(result as object[]), { id: "8", task_id: "201", title: "foreign step BETA-SECRET", status: "0", user_id: "22", time_estimated: "0", time_spent: "0", position: "9" }]
        : result;

    const get = await h.callTool(FOR_ANNA, "get_task", { task_id: 101, include: ["subtasks"] });

    expect(get.isError).toBe(true);
    expect(get.text).not.toMatch(NOT_FOR_ANNA);
  });
});

// ---------------------------------------------------------------------------
// F4 (S32): where a task went does not show
// ---------------------------------------------------------------------------

describe("a task that leaves a visible project while a list is enriched", () => {
  it.each([
    ["list_tasks", { project_id: 1 }],
    ["list_overdue_tasks", { scope: "all" }],
    ["search_tasks", { project_id: 1, query: "status:open" }],
    ["list_my_tasks", { project_id: 1 }],
  ] as const)("%s: the same answer whether it went to a project of the account, to one without it, or was removed", async (tool, args) => {
    const answers: string[] = [];
    for (const where of ["other project of the account", "project without the account", "removed"]) {
      h.reset();
      await h.callTool(FOR_ANNA, "list_projects");
      h.fake.beforeCall = (call) => {
        if (!(call.batch && call.method === "getTaskTags" && call.index === 0)) return;
        const task = h.fake.data.tasks.find((t) => t.id === 101);
        if (where === "removed") h.fake.data.tasks = h.fake.data.tasks.filter((t) => t.id !== 101);
        else if (task !== undefined) task.projectId = where === "project without the account" ? P4 : P2;
      };

      const answer = await h.callTool(FOR_ANNA, tool, args);

      expect(answer.isError, where).toBe(true);
      answers.push(answer.text);
    }
    expect(new Set(answers).size, answers.join(" | ")).toBe(1);
  });
});
