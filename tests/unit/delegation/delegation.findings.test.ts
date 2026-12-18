/**
 * End-to-end tests for the fixes that followed the independent security review
 * of delegated mode (findings F2 to F4 of log entry L21), next to the
 * reviewer's own file (`delegation.verifier.test.ts`), and for what modes 1 and
 * 2 answer when Kanboard says `false` for a project.
 *
 * The real HTTP transport in front of the fake Kanboard with ACL (`./harness.ts`).
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { ALPHA_NAME, ANNA, BETA_NAME, DELTA_NAME, NOT_FOR_ANNA, P1, P2, P4, PAULA, SERVICE } from "./fixtures.js";
import { startHarness, type Caller, type Harness } from "./harness.js";

const FOR_ANNA: Caller = { user: SERVICE, onBehalfOf: ANNA.id };
const AS_PAULA: Caller = { user: PAULA };
const PROJECT_NOT_FOUND = "NOT_FOUND: Project not found.";
const RESULT_CHANGED = "UPSTREAM_ERROR: Kanboard's data changed while this result was read; repeat the call.";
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

/** Make Kanboard's row of `taskId` one the schema refuses: a task without a title. */
function breakTaskRow(taskId: number, extra: Record<string, unknown> = {}): void {
  h.fake.rewrite = (call, result) =>
    call.method === "getTask" && call.params["task_id"] === taskId ? { ...(result as object), title: null, ...extra } : result;
}

// ---------------------------------------------------------------------------
// F2 (S32): a task row the schema still refuses
// ---------------------------------------------------------------------------

describe("a task row the schema refuses (F2, S32)", () => {
  const TOOLS = [
    ["get_task", {}],
    ["get_task", { include: ["comments", "subtasks"] }],
    ["list_comments", {}],
    ["list_subtasks", {}],
  ] as const;

  it.each([
    ["a project of the account the person is not in", 201, {}],
    ["a project it does not name", 201, { project_id: null }],
    ["a project named by something that is not an id", 201, { project_id: "2 OR 1" }],
  ])("in %s: every tool answers like for a task that does not exist, with the same Kanboard calls", async (_name, taskId, extra) => {
    breakTaskRow(taskId, extra);
    await h.callTool(FOR_ANNA, "list_projects");

    for (const [tool, args] of TOOLS) {
      const hidden = await h.callTool(FOR_ANNA, tool, { task_id: taskId, ...args });
      const missing = await h.callTool(FOR_ANNA, tool, { task_id: MISSING_TASK, ...args });

      expect(hidden.text, tool).toBe(taskNotFound(taskId));
      expect(missing.text, tool).toBe(taskNotFound(MISSING_TASK));
      expect(hidden.structured, tool).toBeUndefined();
      expect(hidden.trips, tool).toEqual(missing.trips);
    }
  });

  it("in a visible project: the upstream error stays, and nothing of the row is in it", async () => {
    breakTaskRow(101);

    for (const [tool, args] of TOOLS) {
      const answer = await h.callTool(FOR_ANNA, tool, { task_id: 101, ...args });

      expect(answer.text, tool).toMatch(/^UPSTREAM_ERROR \[getTask\]: getTask: response schema mismatch — /);
      expect(answer.text, tool).not.toMatch(/ALPHA-OPEN/);
      expect(answer.structured, tool).toBeUndefined();
    }
  });

  it("modes 1 and 2 keep their text: a personal token gets the upstream error for its own project", async () => {
    breakTaskRow(201);

    const answer = await h.callTool(AS_PAULA, "get_task", { task_id: 201 });

    expect(answer.text).toBe("UPSTREAM_ERROR [getTask]: getTask: response schema mismatch — Expected string, received null");
  });

  it("a task with null in description, color_id and reference is read as usual", async () => {
    // What Kanboard stores for a task created without them, in the task row and in the search row.
    const nulls = { description: null, color_id: null, reference: null };
    h.fake.rewrite = (call, result) => {
      if (call.method === "getTask" && call.params["task_id"] === 101) return { ...(result as object), ...nulls };
      if (call.method === "searchTasks") return (result as object[]).map((row) => ({ ...row, ...nulls }));
      return result;
    };

    const answer = await h.callTool(FOR_ANNA, "get_task", { task_id: 101 });
    const list = await h.callTool(FOR_ANNA, "search_tasks", { project_id: P1, query: "status:open" });

    expect(list.isError).toBe(false);
    expect(answer.isError).toBe(false);
    expect(answer.structured).toMatchObject({ id: 101, project_id: P1, description: "", color_id: "", reference: "" });
  });
});

// ---------------------------------------------------------------------------
// F2 (S32): a project row the schema refuses, by identifier and by name
// ---------------------------------------------------------------------------

describe("a project row the schema refuses (F2, S32)", () => {
  const breakProjects = (): void => {
    h.fake.rewrite = (call, result) =>
      (call.method === "getProjectByIdentifier" || call.method === "getProjectByName") && result !== false
        ? { ...(result as object), name: null }
        : result;
  };

  it.each([
    ["project_identifier", "BETA", "NOSUCH"],
    ["project_name", BETA_NAME, "No such project"],
  ])("get_project by %s: a project that is not visible answers like one that does not exist", async (argument, hidden, missing) => {
    breakProjects();
    await h.callTool(FOR_ANNA, "list_projects");

    const a = await h.callTool(FOR_ANNA, "get_project", { [argument]: hidden });
    const b = await h.callTool(FOR_ANNA, "get_project", { [argument]: missing });

    expect(a.text).toBe(PROJECT_NOT_FOUND);
    expect(b.text).toBe(PROJECT_NOT_FOUND);
    expect(a.trips).toEqual(b.trips);
  });

  it.each([
    ["project_identifier", "ALPHA", "getProjectByIdentifier"],
    ["project_name", ALPHA_NAME, "getProjectByName"],
  ])("get_project by %s: for a visible project the upstream error stays", async (argument, value, method) => {
    breakProjects();

    const answer = await h.callTool(FOR_ANNA, "get_project", { [argument]: value });

    expect(answer.text).toMatch(new RegExp(`^UPSTREAM_ERROR \\[${method}\\]: ${method}: response schema mismatch — `));
  });

  it("a tool that takes project_identifier answers the same not found for a refused row of a hidden project", async () => {
    breakProjects();
    await h.callTool(FOR_ANNA, "list_projects");

    const hidden = await h.callTool(FOR_ANNA, "list_tasks", { project_identifier: "BETA" });
    const missing = await h.callTool(FOR_ANNA, "list_tasks", { project_identifier: "NOSUCH" });

    expect(hidden.text).toBe(PROJECT_NOT_FOUND);
    expect(missing.text).toBe(PROJECT_NOT_FOUND);
    expect(hidden.trips).toEqual(missing.trips);
  });
});

// ---------------------------------------------------------------------------
// Kanboard's `false` for a project by identifier or name: NOT_FOUND in every mode
// ---------------------------------------------------------------------------

describe("a project Kanboard answers false for (does not exist, or not accessible)", () => {
  it.each([
    ["project_identifier", "NOSUCH", "getProjectByIdentifier"],
    ["project_identifier", "DELTA", "getProjectByIdentifier"],
    ["project_name", "No such project", "getProjectByName"],
    ["project_name", DELTA_NAME, "getProjectByName"],
  ])("mode 2, get_project by %s %j: NOT_FOUND, not found or not accessible", async (argument, value, method) => {
    const answer = await h.callTool(AS_PAULA, "get_project", { [argument]: value });

    expect(answer.isError).toBe(true);
    expect(answer.text).toBe(`NOT_FOUND [${method}]: Project not found or not accessible.`);
    expect(answer.structured).toBeUndefined();
  });

  it("mode 2, a tool that takes project_identifier: the same NOT_FOUND, and no further Kanboard call", async () => {
    const answer = await h.callTool(AS_PAULA, "list_tasks", { project_identifier: "NOSUCH" });

    expect(answer.text).toBe("NOT_FOUND [getProjectByIdentifier]: Project not found or not accessible.");
    expect(answer.calls.map((call) => call.method)).toEqual(["getProjectByIdentifier"]);
  });

  it("mode 2, a project that exists and is accessible is returned as before", async () => {
    const byIdentifier = await h.callTool(AS_PAULA, "get_project", { project_identifier: "BETA" });
    const byName = await h.callTool(AS_PAULA, "get_project", { project_name: BETA_NAME });

    expect(byIdentifier.structured).toMatchObject({ project: { id: P2, identifier: "BETA" } });
    expect(byName.structured).toMatchObject({ project: { id: P2, name: BETA_NAME } });
  });

  it.each([
    ["project_identifier", "NOSUCH"],
    ["project_identifier", "BETA"],
    ["project_identifier", "DELTA"],
    ["project_name", "No such project"],
    ["project_name", BETA_NAME],
    ["project_name", DELTA_NAME],
  ])("mode 3 keeps its own fixed text: get_project by %s %j", async (argument, value) => {
    const answer = await h.callTool(FOR_ANNA, "get_project", { [argument]: value });

    expect(answer.text).toBe(PROJECT_NOT_FOUND);
  });
});

// ---------------------------------------------------------------------------
// F3: rows of another task in a batch
// ---------------------------------------------------------------------------

describe("get_task with include: only rows of the task asked for (F3)", () => {
  it("returns comments and subtasks whose rows all belong to the task, as before", async () => {
    const answer = await h.callTool(FOR_ANNA, "get_task", { task_id: 101, include: ["comments", "subtasks"] });

    expect(answer.isError).toBe(false);
    expect(answer.text).toContain("comment on 101 ALPHA-OPEN");
    expect(answer.text).toContain("step of 101 ALPHA-OPEN");
    expect(answer.text).not.toMatch(NOT_FOR_ANNA);
  });
});

// ---------------------------------------------------------------------------
// F4: where a task went does not show
// ---------------------------------------------------------------------------

describe("a task that is not in a visible project at the check after the read (F4)", () => {
  const leave = (taskId: number, where: "account" | "elsewhere" | "removed"): void => {
    h.fake.beforeCall = (call) => {
      if (!(call.batch && call.method === "getTaskTags" && call.index === 0)) return;
      const task = h.fake.data.tasks.find((t) => t.id === taskId);
      if (where === "removed") h.fake.data.tasks = h.fake.data.tasks.filter((t) => t.id !== taskId);
      else if (task !== undefined) task.projectId = where === "account" ? P2 : P4;
    };
  };

  it.each(["account", "elsewhere", "removed"] as const)(
    "a list of several tasks answers the one text of a changed result (task went: %s)",
    async (where) => {
      await h.callTool(FOR_ANNA, "list_projects");
      leave(101, where);

      const answer = await h.callTool(FOR_ANNA, "list_tasks", { project_id: P1 });

      expect(answer.text).toBe(RESULT_CHANGED);
      expect(answer.structured).toBeUndefined();
    },
  );

  it.each(["account", "elsewhere", "removed"] as const)(
    "a single task keeps its not found (task went: %s)",
    async (where) => {
      await h.callTool(FOR_ANNA, "list_projects");
      leave(101, where);

      const answer = await h.callTool(FOR_ANNA, "get_task", { task_id: 101, include: ["comments"] });

      expect(answer.text).toBe(taskNotFound(101));
    },
  );

  it("a list whose tasks all stay is answered as before", async () => {
    const answer = await h.callTool(FOR_ANNA, "list_tasks", { project_id: P1 });

    expect(answer.isError).toBe(false);
    expect(answer.text).not.toMatch(NOT_FOR_ANNA);
  });
});
