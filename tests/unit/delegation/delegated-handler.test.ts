/**
 * Tests for the handler of delegated mode (`createDelegatedHandler`, design
 * sections 5 to 8): the one place every tool reaches Kanboard through when a
 * request is made on behalf of a person.
 *
 * - Deny by default: every method of `KanboardHandler` is either in the pinned
 *   allow-list below or throws the denied error. There is no third state, also
 *   not for a method added to the class later.
 * - Each allowed method follows its rule of the design table.
 *
 * Kanboard is a stub of the normal handler here (`vi.fn` per method): these
 * tests pin WHAT is asked and what is released. The same rules against a fake
 * Kanboard with real ACL are in `delegation.http.test.ts`.
 */

import { describe, it, expect, vi, type Mock } from "vitest";
import { KanboardHandler, type ReadBatchRequest, type ReadBatchResult } from "../../../src/handler/kanboard.js";
import { DELEGATED_METHODS, createDelegatedHandler } from "../../../src/delegation/delegated-handler.js";
import { noVisibleProject } from "../../../src/delegation/errors.js";
import {
  AuthError,
  EntityUnavailableError,
  KanboardApiError,
  NotFoundError,
  ProjectUnavailableError,
  ResponseSchemaError,
  TimeoutError,
  toToolErrorResult,
} from "../../../src/shared/errors.js";
import type { OverdueTaskRow, Project, Task, TaskRow } from "../../../src/shared/types.js";
import { ApiClient } from "../../../src/handler/api-client.js";
import { createLogger } from "../../../src/shared/logger.js";

const PERSON = 4711;
const VISIBLE = new Set([1, 5]);

const DENIED = "FORBIDDEN: this operation is not available in delegated mode.";
const NO_PROJECT = "FORBIDDEN: the delegated user has no access to any project available to this server.";
const PROJECT_NOT_FOUND = "NOT_FOUND: Project not found.";
const RESULT_CHANGED = "UPSTREAM_ERROR: Kanboard's data changed while this result was read; repeat the call.";
const taskNotFound = (id: number): string => `NOT_FOUND: Task ${String(id)} not found.`;

/** A row Kanboard sent that the schema refused, with what could be read of it. */
const refusedRow = (method: string, entity?: { id?: number; project_id?: number }): ResponseSchemaError =>
  new ResponseSchemaError(method, `${method}: response schema mismatch — Expected string, received null`, entity);
const refusedText = (method: string): string =>
  `UPSTREAM_ERROR [${method}]: ${method}: response schema mismatch — Expected string, received null`;

/** The allow-list, pinned: opening a method to delegated mode must change this test. */
const ALLOWED = [
  "getActiveSwimlanes",
  "getAllCategories",
  "getAllComments",
  "getAllSubtasks",
  "getAllTasks",
  "getColumns",
  "getMeId",
  "getMyOverdueTasks",
  "getMyProjects",
  "getOverdueTasks",
  "getOverdueTasksByProject",
  "getProjectById",
  "getProjectByIdentifier",
  "getProjectByName",
  "getProjectUsers",
  "getTagsByProject",
  "getTask",
  "getTaskTags",
  "readBatch",
  "searchTasks",
];

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function project(id: number): Project {
  return {
    id,
    name: `Project ${String(id)}`,
    identifier: `P${String(id)}`,
    description: "",
    is_active: true,
    is_public: false,
    is_private: false,
    owner_id: null,
    default_swimlane: "Default swimlane",
    show_default_swimlane: true,
    start_date: null,
    end_date: null,
    url: { board: "", list: "" },
  };
}

function task(id: number, projectId: number, ownerId: number | null = null): Task {
  return {
    id,
    project_id: projectId,
    title: `Task ${String(id)}`,
    description: "",
    status: true,
    column_id: 1,
    swimlane_id: 1,
    owner_id: ownerId,
    creator_id: null,
    category_id: null,
    color_id: "blue",
    position: 1,
    priority: 0,
    score: 0,
    reference: "",
    tags: [],
    date_creation: "2024-01-01T00:00:00.000Z",
    date_modification: "2024-01-01T00:00:00.000Z",
    date_due: null,
    date_started: null,
    date_moved: null,
    date_completed: null,
    url: "",
  };
}

function row(id: number, projectId: number, ownerId: number | null = null): TaskRow {
  return {
    ...task(id, projectId, ownerId),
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
  };
}

function overdue(id: number, projectId: number, ownerId: number | null): OverdueTaskRow {
  return { id, project_id: projectId, title: `Task ${String(id)}`, date_due: "2020-01-01T00:00:00.000Z", owner_id: ownerId, creator_id: null };
}

function emptyBatch(extra: Partial<ReadBatchResult> = {}): ReadBatchResult {
  return { searches: [], taskTags: new Map(), projectUsers: new Map(), comments: new Map(), subtasks: new Map(), ...extra };
}

const forbidden = (method: string): AuthError => new AuthError(method, "HTTP 403 Unauthorized/Forbidden", { code: 403 });
const unauthorized = (method: string): AuthError => new AuthError(method, "HTTP 401 Unauthorized/Forbidden", { code: 401 });

type Inner = { [K in keyof KanboardHandler]: Mock };

/** A stub of the normal handler: every method of the class is a `vi.fn` that fails unless a test sets it up. */
function stubInner(): Inner {
  const inner: Record<string, Mock> = {};
  for (const name of Object.getOwnPropertyNames(KanboardHandler.prototype)) {
    if (name === "constructor") continue;
    inner[name] = vi.fn(() => Promise.reject(new Error(`unexpected call of ${name}`)));
  }
  return inner as Inner;
}

function build(visible: ReadonlySet<number> | Error = VISIBLE): { handler: KanboardHandler; inner: Inner; lookups: Mock } {
  const inner = stubInner();
  const lookups = vi.fn(() => (visible instanceof Error ? Promise.reject(visible) : Promise.resolve(visible)));
  const handler = createDelegatedHandler({ inner: inner as unknown as KanboardHandler, personId: PERSON, visible: lookups });
  return { handler, inner, lookups };
}

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    return toToolErrorResult(err).content[0]?.text ?? "";
  }
  throw new Error("expected a rejection");
}

/** Call a method of the handler by name, sync throw or rejection alike. */
async function invoke(handler: KanboardHandler, name: string, ...args: unknown[]): Promise<unknown> {
  const method = (handler as unknown as Record<string, (...a: unknown[]) => unknown>)[name];
  if (typeof method !== "function") throw new Error(`${name} is not a function`);
  return await method(...args);
}

const calledMethods = (inner: Inner): string[] =>
  Object.entries(inner as Record<string, Mock>)
    .filter(([, mock]) => mock.mock.calls.length > 0)
    .map(([name]) => name);

// ---------------------------------------------------------------------------
// Deny by default
// ---------------------------------------------------------------------------

describe("deny by default (design section 5)", () => {
  const methods = Object.getOwnPropertyNames(KanboardHandler.prototype).filter((name) => name !== "constructor");

  it("the allow-list is the pinned one, and every entry is a method of the normal handler", () => {
    expect([...DELEGATED_METHODS].sort()).toEqual(ALLOWED);
    for (const name of ALLOWED) expect(methods).toContain(name);
  });

  it("every method of the normal handler is either allowed or refused: no third state", async () => {
    // The class has methods outside the allow-list: writes, getMe, getMyDashboard, ...
    expect(methods.length).toBeGreaterThan(ALLOWED.length + 25);

    for (const name of methods) {
      const { handler, inner } = build();
      const value: unknown = (handler as unknown as Record<string, unknown>)[name];
      expect(typeof value, name).toBe("function");

      if (ALLOWED.includes(name)) {
        // An allowed method never answers with the denied error ...
        const outcome = await invoke(handler, name, 1).then(
          () => "returned",
          (err: unknown) => toToolErrorResult(err).content[0]?.text ?? "",
        );
        expect(outcome, name).not.toBe(DENIED);
      } else {
        // ... and every other one answers with nothing else, without reaching Kanboard.
        expect(await failure(invoke(handler, name, 1)), name).toBe(DENIED);
        expect(calledMethods(inner), name).toEqual([]);
      }
    }
  });

  it.each([
    "getMe",
    "getMyDashboard",
    "getVersion",
    "getColumn",
    "getSwimlane",
    "getAllSwimlanes",
    "createTask",
    "createComment",
    "createTasksBatch",
    "updateTask",
    "removeTask",
    "removeProject",
    "closeTask",
    "addProjectUser",
    "createTaskFile",
  ])("refuses %s", async (name) => {
    const { handler, inner, lookups } = build();

    expect(await failure(invoke(handler, name, { task_id: 1, project_id: 1 }))).toBe(DENIED);
    expect(calledMethods(inner)).toEqual([]);
    expect(lookups).not.toHaveBeenCalled();
  });

  it("refuses a method that is added to the normal handler later", async () => {
    const prototype = KanboardHandler.prototype as unknown as Record<string, unknown>;
    prototype["exportEverything"] = function exportEverything(): Promise<string> {
      return Promise.resolve("all of it");
    };
    try {
      const { handler } = build();

      expect(await failure(invoke(handler, "exportEverything"))).toBe(DENIED);
    } finally {
      Reflect.deleteProperty(prototype, "exportEverything");
    }
  });

  it("is not a thenable, has no other properties, and cannot be changed", () => {
    const { handler } = build();
    const open = handler as unknown as Record<string | symbol, unknown>;

    expect(open["then"]).toBeUndefined();
    expect(open["inner"]).toBeUndefined();
    expect(open["visible"]).toBeUndefined();
    expect(open[Symbol.iterator]).toBeUndefined();
    expect(open.constructor).not.toBe(KanboardHandler);
    expect(handler instanceof KanboardHandler).toBe(false);
    expect(() => {
      open["getTask"] = (): Promise<never> => Promise.reject(new Error("replaced"));
    }).toThrow(TypeError);
    expect(() => {
      open["createTask"] = (): Promise<number> => Promise.resolve(1);
    }).toThrow(TypeError);
    expect(Reflect.deleteProperty(open, "getTask")).toBe(false);
    expect(typeof open["getTask"]).toBe("function");
  });
});

// ---------------------------------------------------------------------------
// No visible project, lookup failure
// ---------------------------------------------------------------------------

describe("without a visible project, or without knowing them", () => {
  const guarded = ALLOWED.filter((name) => name !== "getMeId");
  /** A well-formed argument for each method: the refusal must not come from a malformed call. */
  const argumentFor = (name: string): unknown => {
    if (name === "readBatch") return { taskTags: [1] };
    if (name === "searchTasks") return { project_id: 1, query: "status:open" };
    if (name === "getAllTasks") return { project_id: 1 };
    if (name === "getProjectByIdentifier" || name === "getProjectByName") return "P1";
    return 1;
  };

  it.each(guarded)("%s answers the one FORBIDDEN text and never reaches Kanboard", async (name) => {
    const { handler, inner } = build(noVisibleProject());

    expect(await failure(invoke(handler, name, argumentFor(name)))).toBe(NO_PROJECT);
    expect(calledMethods(inner)).toEqual([]);
  });

  it.each(guarded)("%s fails when the lookup fails, and never falls back to the account's own view (S34)", async (name) => {
    const { handler, inner } = build(new TimeoutError("getMe", "Request timed out after 5000ms"));

    expect(await failure(invoke(handler, name, argumentFor(name)))).toBe(
      "TIMEOUT [getMe]: Request timed out after 5000ms",
    );
    expect(calledMethods(inner)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Me
// ---------------------------------------------------------------------------

describe("getMeId", () => {
  it("answers the person's id without any call", async () => {
    const { handler, inner, lookups } = build();

    expect(await handler.getMeId()).toBe(PERSON);
    expect(calledMethods(inner)).toEqual([]);
    expect(lookups).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

describe("projects", () => {
  it("getMyProjects: Kanboard's list filtered to the visible projects", async () => {
    const { handler, inner } = build();
    inner.getMyProjects.mockResolvedValue([project(1), project(2), project(3), project(5)]);

    expect((await handler.getMyProjects()).map((p) => p.id)).toEqual([1, 5]);
  });

  it("getProjectById: a project that is not visible is not found, without calling Kanboard", async () => {
    const { handler, inner } = build();

    expect(await failure(handler.getProjectById(2))).toBe(PROJECT_NOT_FOUND);
    expect(await failure(handler.getProjectById(999_999))).toBe(PROJECT_NOT_FOUND);
    expect(calledMethods(inner)).toEqual([]);
  });

  it("getProjectById: returns a visible project", async () => {
    const { handler, inner } = build();
    inner.getProjectById.mockResolvedValue(project(5));

    expect((await handler.getProjectById(5)).id).toBe(5);
    expect(inner.getProjectById).toHaveBeenCalledWith(5);
  });

  it("getProjectById: another project than the one asked for is an upstream failure, not data", async () => {
    const { handler, inner } = build();
    inner.getProjectById.mockResolvedValue(project(1));

    expect(await failure(handler.getProjectById(5))).toMatch(/^UPSTREAM_ERROR \[getProjectById\]: /);
  });

  it.each(["getProjectByIdentifier", "getProjectByName"] as const)(
    "%s: calls Kanboard, then answers the same not found for a project that is not visible",
    async (name) => {
      const { handler, inner } = build();
      inner[name].mockResolvedValueOnce(project(1)).mockResolvedValueOnce(project(2));

      expect((await handler[name]("x")).id).toBe(1);
      expect(await failure(handler[name]("y"))).toBe(PROJECT_NOT_FOUND);
      expect(inner[name]).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["getProjectById", "getProjectByIdentifier", "getProjectByName"] as const)(
    "%s: Kanboard's null, 403 and false give the same not found; a 401 stays AUTH_FAILED",
    async (name) => {
      const { handler, inner } = build();
      inner[name]
        .mockRejectedValueOnce(new NotFoundError(name, `${name}: entity not found`))
        .mockRejectedValueOnce(forbidden(name))
        // Kanboard's `false`: what getProjectByIdentifier / getProjectByName answer for "none for you".
        .mockRejectedValueOnce(new EntityUnavailableError(name, `${name}: response schema mismatch`))
        .mockRejectedValueOnce(unauthorized(name))
        .mockRejectedValueOnce(new KanboardApiError(name, "HTTP 500 error", { code: 500 }));
      const call = (): Promise<unknown> => invoke(handler, name, name === "getProjectById" ? 5 : "x");

      expect(await failure(call())).toBe(PROJECT_NOT_FOUND);
      expect(await failure(call())).toBe(PROJECT_NOT_FOUND);
      expect(await failure(call())).toBe(PROJECT_NOT_FOUND);
      expect(await failure(call())).toBe(`AUTH_FAILED [${name}]: HTTP 401 Unauthorized/Forbidden`);
      expect(await failure(call())).toBe(`UPSTREAM_ERROR [${name}]: HTTP 500 error`);
    },
  );

  it.each(["getProjectByIdentifier", "getProjectByName"] as const)(
    "%s: Kanboard's 'not found or not accessible' keeps the fixed text of delegated mode",
    async (name) => {
      const { handler, inner } = build();
      inner[name].mockRejectedValue(new ProjectUnavailableError(name));

      expect(await failure(handler[name]("x"))).toBe(PROJECT_NOT_FOUND);
    },
  );

  // Review finding F2 (S32): the error for a row the schema refuses must not say that the project exists.
  it.each(["getProjectByIdentifier", "getProjectByName"] as const)(
    "%s: a row the schema refuses is the same not found, unless it names a visible project",
    async (name) => {
      const { handler, inner } = build();
      inner[name]
        .mockRejectedValueOnce(refusedRow(name, { id: 2 }))
        .mockRejectedValueOnce(refusedRow(name))
        .mockRejectedValueOnce(refusedRow(name, { project_id: 5 }))
        .mockRejectedValueOnce(refusedRow(name, { id: 5 }));

      expect(await failure(handler[name]("x"))).toBe(PROJECT_NOT_FOUND);
      expect(await failure(handler[name]("x"))).toBe(PROJECT_NOT_FOUND);
      // For a project its own id counts, never a project_id field.
      expect(await failure(handler[name]("x"))).toBe(PROJECT_NOT_FOUND);
      expect(await failure(handler[name]("x"))).toBe(refusedText(name));
      expect(inner[name]).toHaveBeenCalledTimes(4);
    },
  );

  it("getProjectById: a refused row of the visible project asked for stays the upstream error", async () => {
    const { handler, inner } = build();
    inner.getProjectById.mockRejectedValue(refusedRow("getProjectById", { id: 5 }));

    expect(await failure(handler.getProjectById(5))).toBe(refusedText("getProjectById"));
  });
});

// ---------------------------------------------------------------------------
// Calls that take a project id
// ---------------------------------------------------------------------------

describe("calls that take a project id", () => {
  const scoped: [name: keyof KanboardHandler, call: (h: KanboardHandler, projectId: number) => Promise<unknown>][] = [
    ["getAllTasks", (h, id) => h.getAllTasks({ project_id: id })],
    ["searchTasks", (h, id) => h.searchTasks({ project_id: id, query: "status:open" })],
    ["getColumns", (h, id) => h.getColumns(id)],
    ["getAllCategories", (h, id) => h.getAllCategories(id)],
    ["getTagsByProject", (h, id) => h.getTagsByProject(id)],
    ["getActiveSwimlanes", (h, id) => h.getActiveSwimlanes(id)],
    ["getProjectUsers", (h, id) => h.getProjectUsers(id)],
    ["getOverdueTasksByProject", (h, id) => h.getOverdueTasksByProject(id)],
  ];

  it.each(scoped)("%s: a project that is not visible is not found before the call", async (_name, call) => {
    const { handler, inner } = build();

    expect(await failure(call(handler, 2))).toBe(PROJECT_NOT_FOUND);
    expect(await failure(call(handler, 404))).toBe(PROJECT_NOT_FOUND);
    expect(calledMethods(inner)).toEqual([]);
  });

  it.each(scoped)("%s: returns Kanboard's rows of a visible project", async (name, call) => {
    const { handler, inner } = build();
    const rows = name === "getProjectUsers" ? [{ user_id: 7, username: "Ann" }] : [{ id: 10, project_id: 5 }, { id: 11, project_id: 5 }];
    inner[name].mockResolvedValue(rows);

    expect(await call(handler, 5)).toEqual(rows);
    expect(inner[name]).toHaveBeenCalledOnce();
  });

  it.each(scoped.filter(([name]) => name !== "getProjectUsers"))(
    "%s: one row of another project fails the call, and nothing is returned",
    async (name, call) => {
      const { handler, inner } = build();
      inner[name].mockResolvedValue([{ id: 10, project_id: 5 }, { id: 11, project_id: 1 }]);

      expect(await failure(call(handler, 5))).toMatch(new RegExp(`^UPSTREAM_ERROR \\[${name}\\]: `));
    },
  );

  it.each(scoped)("%s: Kanboard's 403 is the same not found; a 401 stays AUTH_FAILED", async (name, call) => {
    const { handler, inner } = build();
    inner[name].mockRejectedValueOnce(forbidden(name)).mockRejectedValueOnce(unauthorized(name));

    expect(await failure(call(handler, 5))).toBe(PROJECT_NOT_FOUND);
    expect(await failure(call(handler, 5))).toBe(`AUTH_FAILED [${name}]: HTTP 401 Unauthorized/Forbidden`);
  });

  it("getAllTasks passes status_id on", async () => {
    const { handler, inner } = build();
    inner.getAllTasks.mockResolvedValue([]);

    await handler.getAllTasks({ project_id: 5, status_id: 0 });

    expect(inner.getAllTasks).toHaveBeenCalledWith({ project_id: 5, status_id: 0 });
  });

  it("searchTasks refuses me in the query, whatever reaches it, before any call", async () => {
    const { handler, inner, lookups } = build();

    for (const query of ["assignee:me", 'status:open ASSIGNEE:"me"', "creator:me", "subtask:assignee:me", "assignee: me"]) {
      expect(await failure(handler.searchTasks({ project_id: 5, query }))).toBe(
        'VALIDATION_ERROR: "me" is not available in a delegated search; use assigned_to_me: true or assignee:<username>.',
      );
    }
    expect(calledMethods(inner)).toEqual([]);
    expect(lookups).not.toHaveBeenCalled();
  });

  it("searchTasks sends any other query unchanged", async () => {
    const { handler, inner } = build();
    inner.searchTasks.mockResolvedValue([]);

    await handler.searchTasks({ project_id: 5, query: "status:open assignee:4711 project:Other" });

    expect(inner.searchTasks).toHaveBeenCalledWith({ project_id: 5, query: "status:open assignee:4711 project:Other" });
  });
});

// ---------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------

describe("getTask (design sections 6 and 7)", () => {
  it("returns a task of a visible project", async () => {
    const { handler, inner } = build();
    inner.getTask.mockResolvedValue(task(50, 5));

    expect(await handler.getTask(50)).toMatchObject({ id: 50, project_id: 5 });
  });

  it("answers the same bytes for a task that does not exist, one the person may not see and one the account may not see", async () => {
    const { handler, inner } = build();
    inner.getTask
      // Kanboard answers 403 for an id that does not exist ...
      .mockRejectedValueOnce(forbidden("getTask"))
      // ... returns a task of a project the service account is in, but not the person ...
      .mockResolvedValueOnce(task(50, 2))
      // ... answers 403 for a task of a project the service account is not in ...
      .mockRejectedValueOnce(forbidden("getTask"))
      // ... and null is not found either.
      .mockRejectedValueOnce(new NotFoundError("getTask", "getTask: entity not found"));

    const answers = [
      await failure(handler.getTask(50)),
      await failure(handler.getTask(50)),
      await failure(handler.getTask(50)),
      await failure(handler.getTask(50)),
    ];

    expect(new Set(answers)).toEqual(new Set([taskNotFound(50)]));
    // Each cause cost exactly one Kanboard call.
    expect(inner.getTask).toHaveBeenCalledTimes(4);
  });

  it("keeps a 401 as AUTH_FAILED and any other failure as it is", async () => {
    const { handler, inner } = build();
    inner.getTask
      .mockRejectedValueOnce(unauthorized("getTask"))
      .mockRejectedValueOnce(new TimeoutError("getTask", "Request timed out after 5000ms"));

    expect(await failure(handler.getTask(50))).toBe("AUTH_FAILED [getTask]: HTTP 401 Unauthorized/Forbidden");
    expect(await failure(handler.getTask(50))).toBe("TIMEOUT [getTask]: Request timed out after 5000ms");
  });

  it("does not release a task Kanboard returned under another id", async () => {
    const { handler, inner } = build();
    inner.getTask.mockResolvedValue(task(51, 5));

    expect(await failure(handler.getTask(50))).toMatch(/^UPSTREAM_ERROR \[getTask\]: /);
  });

  // Review finding F2 (S32): the error for a row the schema refuses must not say that the task exists.
  it("answers the same not found for a row the schema refuses, unless the row is in a visible project", async () => {
    const { handler, inner } = build();
    inner.getTask
      .mockRejectedValueOnce(refusedRow("getTask", { id: 50, project_id: 2 }))
      .mockRejectedValueOnce(refusedRow("getTask", { id: 50 }))
      .mockRejectedValueOnce(refusedRow("getTask"))
      .mockRejectedValueOnce(new EntityUnavailableError("getTask", "getTask: response schema mismatch"))
      .mockRejectedValueOnce(refusedRow("getTask", { id: 50, project_id: 5 }));

    expect(await failure(handler.getTask(50))).toBe(taskNotFound(50));
    expect(await failure(handler.getTask(50))).toBe(taskNotFound(50));
    expect(await failure(handler.getTask(50))).toBe(taskNotFound(50));
    expect(await failure(handler.getTask(50))).toBe(taskNotFound(50));
    expect(await failure(handler.getTask(50))).toBe(refusedText("getTask"));
    // One Kanboard call each, as for a task that does not exist.
    expect(inner.getTask).toHaveBeenCalledTimes(5);
  });

  it("keeps a refused answer of another method as it is", async () => {
    const { handler, inner } = build();
    inner.getTask.mockRejectedValue(refusedRow("getColumn", { id: 50, project_id: 2 }));

    expect(await failure(handler.getTask(50))).toBe(refusedText("getColumn"));
  });
});

describe("what is read by task id: verified after the read, in the same batch", () => {
  const byTask: [
    name: "getAllComments" | "getAllSubtasks" | "getTaskTags",
    list: "comments" | "subtasks" | "taskTags",
    value: unknown[],
  ][] = [
    ["getAllComments", "comments", [{ id: 1, task_id: 50, comment: "secret plan" }]],
    ["getAllSubtasks", "subtasks", [{ id: 1, task_id: 50, title: "secret step" }]],
    ["getTaskTags", "taskTags", ["secret-tag"]],
  ];

  it.each(byTask)("%s: one batch [the list, getTask], released when the task is in a visible project", async (name, list, value) => {
    const { handler, inner } = build();
    inner.readBatch.mockResolvedValue(emptyBatch({ [list]: new Map([[50, value]]), tasks: new Map([[50, task(50, 5)]]) }));

    expect(await handler[name](50)).toEqual(value);
    expect(inner.readBatch).toHaveBeenCalledOnce();
    expect(inner.readBatch).toHaveBeenCalledWith({ [list]: [50], tasks: [50] });
    expect(calledMethods(inner)).toEqual(["readBatch"]);
  });

  it.each(byTask)("%s: nothing is released when the lookup after the read places the task elsewhere", async (name, list, value) => {
    const { handler, inner } = build();
    // The list was readable (the service account is in project 2), the task is not the person's.
    inner.readBatch.mockResolvedValue(emptyBatch({ [list]: new Map([[50, value]]), tasks: new Map([[50, task(50, 2)]]) }));

    const answer = await failure(handler[name](50));

    expect(answer).toBe(taskNotFound(50));
    expect(answer).not.toContain("secret");
  });

  it.each(byTask)("%s: Kanboard's 403 and a missing task are the same not found; a 401 stays AUTH_FAILED", async (name) => {
    const { handler, inner } = build();
    inner.readBatch
      .mockRejectedValueOnce(forbidden(name))
      .mockRejectedValueOnce(new NotFoundError("getTask", "getTask: entity not found"))
      .mockRejectedValueOnce(unauthorized(name));

    expect(await failure(handler[name](50))).toBe(taskNotFound(50));
    expect(await failure(handler[name](50))).toBe(taskNotFound(50));
    expect(await failure(handler[name](50))).toBe(`AUTH_FAILED [${name}]: HTTP 401 Unauthorized/Forbidden`);
  });

  it.each(byTask)("%s: fails when the batch carries no lookup answer for the task, or one for another task", async (name, list, value) => {
    const { handler, inner } = build();
    inner.readBatch
      .mockResolvedValueOnce(emptyBatch({ [list]: new Map([[50, value]]) }))
      .mockResolvedValueOnce(emptyBatch({ [list]: new Map([[50, value]]), tasks: new Map([[50, task(51, 5)]]) }));

    expect(await failure(handler[name](50))).toMatch(/^UPSTREAM_ERROR \[getTask\]: /);
    expect(await failure(handler[name](50))).toMatch(/^UPSTREAM_ERROR \[getTask\]: /);
  });

  // Review finding F2 (S32).
  it.each(byTask)(
    "%s: a task row the schema refuses is the same not found, unless the row is in a visible project",
    async (name) => {
      const { handler, inner } = build();
      inner.readBatch
        .mockRejectedValueOnce(refusedRow("getTask", { id: 50, project_id: 2 }))
        .mockRejectedValueOnce(refusedRow("getTask"))
        .mockRejectedValueOnce(refusedRow("getTask", { id: 50, project_id: 5 }));

      expect(await failure(handler[name](50))).toBe(taskNotFound(50));
      expect(await failure(handler[name](50))).toBe(taskNotFound(50));
      expect(await failure(handler[name](50))).toBe(refusedText("getTask"));
    },
  );

  it.each(byTask.filter(([name]) => name !== "getTaskTags"))(
    "%s: a row of another task fails the call",
    async (name, list, value) => {
      const { handler, inner } = build();
      const foreign = [...value, { id: 2, task_id: 51 }];
      inner.readBatch.mockResolvedValue(emptyBatch({ [list]: new Map([[50, foreign]]), tasks: new Map([[50, task(50, 5)]]) }));

      expect(await failure(handler[name](50))).toMatch(new RegExp(`^UPSTREAM_ERROR \\[${name}\\]: `));
    },
  );
});

// ---------------------------------------------------------------------------
// readBatch
// ---------------------------------------------------------------------------

describe("readBatch: each item by the rule of its method", () => {
  it("sends the searches last, and adds a getTask for every task id no id search names", async () => {
    const { handler, inner } = build();
    inner.readBatch.mockResolvedValue(
      emptyBatch({
        searches: [[row(50, 5), row(51, 5)]],
        taskTags: new Map([
          [50, ["a"]],
          [51, []],
          [60, ["b"]],
        ]),
        projectUsers: new Map([[5, []]]),
        comments: new Map([[61, []]]),
        subtasks: new Map([[50, []]]),
        tasks: new Map([
          [60, task(60, 1)],
          [61, task(61, 5)],
        ]),
      }),
    );
    const request: ReadBatchRequest = {
      searches: [{ project_id: 5, query: "id:50 id:51" }],
      taskTags: [50, 51, 60],
      projectUsers: [5],
      comments: [61],
      subtasks: [50],
    };

    const result = await handler.readBatch(request);

    expect(inner.readBatch).toHaveBeenCalledWith({ ...request, searchesLast: true, tasks: [60, 61] });
    expect(result.taskTags.get(60)).toEqual(["b"]);
    expect(result.searches[0]?.map((r) => r.id)).toEqual([50, 51]);
    // The lookups are the server's own: they are not part of the answer.
    expect(result).not.toHaveProperty("tasks");
    expect(Object.keys(result).sort()).toEqual(["comments", "projectUsers", "searches", "subtasks", "taskTags"]);
  });

  it("adds no getTask when every task id is named by an id search of the batch", async () => {
    const { handler, inner } = build();
    // T18 (4c): every list asked for needs its answer, so the stub answers the comments too.
    inner.readBatch.mockResolvedValue(
      emptyBatch({ searches: [[row(50, 5)]], taskTags: new Map([[50, []]]), comments: new Map([[50, []]]) }),
    );

    await handler.readBatch({ searches: [{ project_id: 5, query: "id:50" }], taskTags: [50], comments: [50] });

    expect(inner.readBatch).toHaveBeenCalledWith({
      searches: [{ project_id: 5, query: "id:50" }],
      taskTags: [50],
      comments: [50],
      searchesLast: true,
    });
  });

  it("releases nothing when the id search that ran last no longer returns the task", async () => {
    const { handler, inner } = build();
    inner.readBatch.mockResolvedValue(
      emptyBatch({ searches: [[]], taskTags: new Map([[50, ["secret-tag"]]]), subtasks: new Map([[50, []]]) }),
    );

    const answer = await failure(
      handler.readBatch({ searches: [{ project_id: 5, query: "id:50" }], taskTags: [50], comments: [50] }),
    );

    expect(answer).toBe(taskNotFound(50));
  });

  it("releases nothing when the getTask that ran last places a task outside the visible projects", async () => {
    const { handler, inner } = build();
    inner.readBatch.mockResolvedValue(
      emptyBatch({
        taskTags: new Map([
          [50, ["mine"]],
          [51, ["secret-tag"]],
        ]),
        tasks: new Map([
          [50, task(50, 5)],
          [51, task(51, 2)],
        ]),
      }),
    );

    // Review finding F4: with several tasks the answer does not name the one that left
    // (it was `NOT_FOUND: Task 51 not found.`), and is the one of Kanboard's 403.
    expect(await failure(handler.readBatch({ taskTags: [50, 51] }))).toBe(RESULT_CHANGED);
  });

  it("several tasks: one answer whether a task left to a project of the account, is refused by Kanboard, or is gone from its id search (F4)", async () => {
    const { handler, inner } = build();
    const tags = new Map([
      [50, ["mine"]],
      [51, ["secret-tag"]],
    ]);
    inner.readBatch
      // getTask places 51 in a project of the account the person is not in ...
      .mockResolvedValueOnce(emptyBatch({ taskTags: tags, tasks: new Map([[50, task(50, 5)], [51, task(51, 2)]]) }))
      // ... Kanboard refuses the batch: 51 is in a project without the account, or removed ...
      .mockRejectedValueOnce(forbidden("getTaskTags"))
      // ... the id search that ran last no longer returns 51 ...
      .mockResolvedValueOnce(emptyBatch({ searches: [[row(50, 5)]], taskTags: tags }))
      // ... the getTask answer is for another task.
      .mockResolvedValueOnce(emptyBatch({ taskTags: tags, tasks: new Map([[50, task(50, 5)], [51, task(52, 5)]]) }));

    const answers = [
      await failure(handler.readBatch({ taskTags: [50, 51] })),
      await failure(handler.readBatch({ taskTags: [50, 51] })),
      await failure(handler.readBatch({ searches: [{ project_id: 5, query: "id:50 id:51" }], taskTags: [50, 51] })),
      await failure(handler.readBatch({ taskTags: [50, 51] })),
    ];

    expect(answers).toEqual([RESULT_CHANGED, RESULT_CHANGED, RESULT_CHANGED, RESULT_CHANGED]);
  });

  it("a single task keeps its not found when the lookup places it elsewhere (F4)", async () => {
    const { handler, inner } = build();
    inner.readBatch.mockResolvedValue(
      emptyBatch({ taskTags: new Map([[51, ["secret-tag"]]]), comments: new Map([[51, []]]), tasks: new Map([[51, task(51, 2)]]) }),
    );

    expect(await failure(handler.readBatch({ taskTags: [51], comments: [51] }))).toBe(taskNotFound(51));
  });

  // Review finding F3: as getAllComments / getAllSubtasks require.
  it.each([
    ["comments", "getAllComments"],
    ["subtasks", "getAllSubtasks"],
  ] as const)("fails when %s of a task carry a row of another task", async (list, method) => {
    const { handler, inner } = build();
    const rows = [
      { id: 1, task_id: 50, comment: "mine", title: "mine" },
      { id: 2, task_id: 70, comment: "secret plan", title: "secret step" },
    ];
    inner.readBatch.mockResolvedValue(
      emptyBatch({ searches: [[row(50, 5)]], [list]: new Map([[50, rows]]) }),
    );

    const answer = await failure(handler.readBatch({ searches: [{ project_id: 5, query: "id:50" }], [list]: [50] }));

    expect(answer).toMatch(new RegExp(`^UPSTREAM_ERROR \\[${method}\\]: `));
    expect(answer).not.toContain("secret");
  });

  it.each(["comments", "subtasks"] as const)("releases %s whose rows all belong to their task", async (list) => {
    const { handler, inner } = build();
    const of50 = [{ id: 1, task_id: 50 }];
    const of51 = [{ id: 2, task_id: 51 }, { id: 3, task_id: 51 }];
    inner.readBatch.mockResolvedValue(
      emptyBatch({ searches: [[row(50, 5), row(51, 5)]], [list]: new Map([[50, of50], [51, of51]]) }),
    );

    const result = await handler.readBatch({ searches: [{ project_id: 5, query: "id:50 id:51" }], [list]: [50, 51] });

    expect(result[list].get(50)).toEqual(of50);
    expect(result[list].get(51)).toEqual(of51);
  });

  // Review finding F2 (S32).
  it("a task row the schema refuses: one task → that task is not found; several → the result changed; in a visible project → the error itself", async () => {
    const { handler, inner } = build();
    inner.readBatch
      .mockRejectedValueOnce(refusedRow("getTask", { id: 50, project_id: 2 }))
      .mockRejectedValueOnce(refusedRow("getTask", { id: 51, project_id: 2 }))
      .mockRejectedValueOnce(refusedRow("getTask"))
      .mockRejectedValueOnce(refusedRow("getTask", { id: 51, project_id: 5 }));

    expect(await failure(handler.readBatch({ taskTags: [50], comments: [50] }))).toBe(taskNotFound(50));
    expect(await failure(handler.readBatch({ taskTags: [50, 51] }))).toBe(RESULT_CHANGED);
    expect(await failure(handler.readBatch({ taskTags: [50, 51] }))).toBe(RESULT_CHANGED);
    expect(await failure(handler.readBatch({ taskTags: [50, 51] }))).toBe(refusedText("getTask"));
  });

  it("refuses a search or a user list of a project that is not visible, before anything is sent", async () => {
    const { handler, inner } = build();

    expect(
      await failure(
        handler.readBatch({
          searches: [
            { project_id: 5, query: "status:open" },
            { project_id: 2, query: "status:open" },
          ],
        }),
      ),
    ).toBe(PROJECT_NOT_FOUND);
    expect(await failure(handler.readBatch({ projectUsers: [1, 3] }))).toBe(PROJECT_NOT_FOUND);
    expect(calledMethods(inner)).toEqual([]);
  });

  it("refuses me in any search of the batch", async () => {
    const { handler, inner } = build();

    expect(
      await failure(
        handler.readBatch({
          searches: [
            { project_id: 5, query: "status:open" },
            { project_id: 1, query: "assignee:me" },
          ],
        }),
      ),
    ).toMatch(/^VALIDATION_ERROR: "me" is not available in a delegated search/);
    expect(calledMethods(inner)).toEqual([]);
  });

  it("fails when a search returns a row of another project than the one it searched", async () => {
    const { handler, inner } = build();
    inner.readBatch.mockResolvedValue(emptyBatch({ searches: [[row(50, 5), row(70, 2)]] }));

    expect(await failure(handler.readBatch({ searches: [{ project_id: 5, query: "status:open" }] }))).toMatch(
      /^UPSTREAM_ERROR \[searchTasks\]: /,
    );
  });

  it("does not take a row of another project as proof of where a task is", async () => {
    const { handler, inner } = build();
    // The search in visible project 5 returns task 70 with project 2: the call fails, tags of 70 are not released.
    inner.readBatch.mockResolvedValue(emptyBatch({ searches: [[row(70, 2)]], taskTags: new Map([[70, ["secret-tag"]]]) }));

    const answer = await failure(handler.readBatch({ searches: [{ project_id: 5, query: "id:70" }], taskTags: [70] }));

    expect(answer).toMatch(/^UPSTREAM_ERROR \[searchTasks\]: /);
  });

  it.each(["tasks", "overdue", "searchesLast", "anythingElse"])(
    "refuses a request that carries %s: only what the read tools use is open",
    async (key) => {
      const { handler, inner } = build();

      expect(await failure(handler.readBatch({ taskTags: [50], [key]: [1] }))).toBe(DENIED);
      expect(calledMethods(inner)).toEqual([]);
    },
  );

  it("maps Kanboard's 403: one task → that task is not found; only projects → project not found; several tasks → the result changed", async () => {
    const { handler, inner } = build();
    inner.readBatch.mockRejectedValue(forbidden("getTaskTags"));

    expect(await failure(handler.readBatch({ taskTags: [50], comments: [50] }))).toBe(taskNotFound(50));
    expect(await failure(handler.readBatch({ projectUsers: [5] }))).toBe(PROJECT_NOT_FOUND);
    expect(await failure(handler.readBatch({ searches: [{ project_id: 5, query: "x" }] }))).toBe(PROJECT_NOT_FOUND);
    expect(await failure(handler.readBatch({ taskTags: [50, 51] }))).toBe(
      "UPSTREAM_ERROR: Kanboard's data changed while this result was read; repeat the call.",
    );
  });

  it("keeps a 401 as AUTH_FAILED", async () => {
    const { handler, inner } = build();
    inner.readBatch.mockRejectedValue(unauthorized("getTaskTags"));

    expect(await failure(handler.readBatch({ taskTags: [50] }))).toBe("AUTH_FAILED [getTaskTags]: HTTP 401 Unauthorized/Forbidden");
  });
});

// ---------------------------------------------------------------------------
// Overdue
// ---------------------------------------------------------------------------

describe("overdue tasks: rebuilt from the visible projects", () => {
  function overdueInner(): ReturnType<typeof build> {
    const built = build();
    built.inner.readBatch.mockResolvedValue(
      emptyBatch({
        overdue: new Map([
          [1, [overdue(10, 1, PERSON), overdue(11, 1, 9)]],
          [5, [overdue(50, 5, null), overdue(51, 5, PERSON)]],
        ]),
      }),
    );
    return built;
  }

  it("getOverdueTasks: the overdue rows of the visible projects, in one batch, never Kanboard's admin call", async () => {
    const { handler, inner } = overdueInner();

    expect((await handler.getOverdueTasks()).map((r) => r.id)).toEqual([10, 11, 50, 51]);
    expect(inner.readBatch).toHaveBeenCalledOnce();
    expect(inner.readBatch).toHaveBeenCalledWith({ overdue: [1, 5] });
    expect(calledMethods(inner)).toEqual(["readBatch"]);
  });

  it("getMyOverdueTasks: of those, the rows assigned to the person; never Kanboard's own 'my' call", async () => {
    const { handler, inner } = overdueInner();

    expect((await handler.getMyOverdueTasks()).map((r) => r.id)).toEqual([10, 51]);
    expect(calledMethods(inner)).toEqual(["readBatch"]);
  });

  it.each(["getOverdueTasks", "getMyOverdueTasks"] as const)("%s: a row of another project fails the call", async (name) => {
    const { handler, inner } = build();
    inner.readBatch.mockResolvedValue(emptyBatch({ overdue: new Map([[1, [overdue(10, 2, PERSON)]], [5, []]]) }));

    expect(await failure(handler[name]())).toMatch(/^UPSTREAM_ERROR \[getOverdueTasksByProject\]: /);
  });

  it.each(["getOverdueTasks", "getMyOverdueTasks"] as const)("%s: a project without an answer fails the call", async (name) => {
    const { handler, inner } = build();
    inner.readBatch.mockResolvedValue(emptyBatch({ overdue: new Map([[1, []]]) }));

    expect(await failure(handler[name]())).toMatch(/^UPSTREAM_ERROR \[getOverdueTasksByProject\]: /);
  });

  it("a project Kanboard refuses meanwhile fails the call without naming it", async () => {
    const { handler, inner } = build();
    inner.readBatch.mockRejectedValue(forbidden("getOverdueTasksByProject"));

    expect(await failure(handler.getOverdueTasks())).toBe(
      "UPSTREAM_ERROR: Kanboard's data changed while this result was read; repeat the call.",
    );
  });

  it("asks for at most 500 projects per batch", async () => {
    const many = new Set(Array.from({ length: 1001 }, (_, i) => i + 1));
    const { handler, inner } = build(many);
    inner.readBatch.mockImplementation((request: ReadBatchRequest) =>
      Promise.resolve(emptyBatch({ overdue: new Map((request.overdue ?? []).map((id) => [id, [overdue(id * 10, id, PERSON)]])) })),
    );

    const rows = await handler.getOverdueTasks();

    expect(inner.readBatch.mock.calls.map(([request]) => (request as ReadBatchRequest).overdue?.length)).toEqual([500, 500, 1]);
    expect(rows).toHaveLength(1001);
  });
});

// ---------------------------------------------------------------------------
// The project of a task is never remembered
// ---------------------------------------------------------------------------

describe("a task that moved (design section 6)", () => {
  it("is not found from the next call on, and readable at once when it moves in", async () => {
    const { handler, inner } = build();
    inner.getTask
      .mockResolvedValueOnce(task(50, 5))
      .mockResolvedValueOnce(task(50, 2))
      .mockResolvedValueOnce(task(50, 1));

    expect((await handler.getTask(50)).project_id).toBe(5);
    expect(await failure(handler.getTask(50))).toBe(taskNotFound(50));
    expect((await handler.getTask(50)).project_id).toBe(1);
    expect(inner.getTask).toHaveBeenCalledTimes(3);
  });
});

describe("visibility is asked for once per handler", () => {
  it("every guarded call of a request uses the same answer", async () => {
    const { handler, inner, lookups } = build();
    inner.getMyProjects.mockResolvedValue([project(1)]);
    inner.getTask.mockResolvedValue(task(50, 5));

    await Promise.all([handler.getMyProjects(), handler.getTask(50), handler.getMyProjects()]);

    expect(lookups).toHaveBeenCalledOnce();
  });
});

// ---------------------------------------------------------------------------
// T18: answers dropped for size, and batch answers that are missing
// ---------------------------------------------------------------------------

/** The error of an answer larger than the cap, as the API client raises it for `method`. */
async function tooLarge(method: string): Promise<KanboardApiError> {
  const api = new ApiClient({
    config: { url: "http://kanboard.test", apiToken: "t", mode: "personal", username: "svc" },
    logger: createLogger({ level: "silent" }),
    fetchImpl: () => Promise.resolve(new Response("x".repeat(100), { headers: { "Content-Length": "100" } })),
    answerLimit: { maxBytes: 10, reserve: () => true },
  });
  const err: unknown = await api.call(method, {}).catch((reason: unknown) => reason);
  if (!(err instanceof KanboardApiError)) throw new Error("expected a KanboardApiError");
  return err;
}

const TOO_LARGE = /^UPSTREAM_ERROR \[\w+\]: Kanboard's answer is larger than this server reads/;

describe("an answer dropped because it is larger than this server reads (T18, finding B, S32)", () => {
  it("getTask: answers like a task that does not exist", async () => {
    const { handler, inner } = build();
    inner.getTask.mockRejectedValue(await tooLarge("getTask"));

    expect(await failure(handler.getTask(50))).toBe(taskNotFound(50));
  });

  it.each(["getAllComments", "getAllSubtasks", "getTaskTags"] as const)(
    "%s: the batch with the lookup does not fit: the task is not found",
    async (name) => {
      const { handler, inner } = build();
      inner.readBatch.mockRejectedValue(await tooLarge(name));

      expect(await failure(handler[name](50))).toBe(taskNotFound(50));
    },
  );

  it("readBatch with one task: the task is not found", async () => {
    const { handler, inner } = build();
    inner.readBatch.mockRejectedValue(await tooLarge("getTaskTags"));

    expect(await failure(handler.readBatch({ taskTags: [50], comments: [50] }))).toBe(taskNotFound(50));
  });

  it("readBatch with several tasks, or with projects only: the error that says it is too large stays", async () => {
    const { handler, inner } = build();
    inner.readBatch.mockRejectedValue(await tooLarge("getTaskTags"));

    expect(await failure(handler.readBatch({ taskTags: [50, 51] }))).toMatch(TOO_LARGE);
    expect(await failure(handler.readBatch({ searches: [{ project_id: 5, query: "status:open" }] }))).toMatch(TOO_LARGE);
  });

  it.each(["getProjectByIdentifier", "getProjectByName"] as const)(
    "%s: a project row that does not fit is the same not found",
    async (name) => {
      const { handler, inner } = build();
      inner[name].mockRejectedValue(await tooLarge(name));

      expect(await failure(handler[name]("x"))).toBe(PROJECT_NOT_FOUND);
    },
  );

  it("a call about a visible project keeps the error that says it is too large", async () => {
    const { handler, inner } = build();
    inner.searchTasks.mockRejectedValue(await tooLarge("searchTasks"));

    expect(await failure(handler.searchTasks({ project_id: 5, query: "status:open" }))).toMatch(TOO_LARGE);
  });
});

describe("readBatch: a requested item without an answer fails the call (T18, item 4c)", () => {
  it("a search without an answer is never taken for an empty result", async () => {
    const { handler, inner } = build();
    inner.readBatch.mockResolvedValue(emptyBatch({ searches: [] }));

    expect(await failure(handler.readBatch({ searches: [{ project_id: 5, query: "status:open" }] }))).toBe(
      "UPSTREAM_ERROR [searchTasks]: searchTasks: no answer in the batch response",
    );
  });

  it("the second of two searches without an answer", async () => {
    const { handler, inner } = build();
    inner.readBatch.mockResolvedValue(emptyBatch({ searches: [[row(50, 5)]] }));

    expect(
      await failure(
        handler.readBatch({
          searches: [
            { project_id: 5, query: "status:open" },
            { project_id: 1, query: "status:open" },
          ],
        }),
      ),
    ).toBe("UPSTREAM_ERROR [searchTasks]: searchTasks: no answer in the batch response");
  });

  it.each([
    ["taskTags", "getTaskTags"],
    ["comments", "getAllComments"],
    ["subtasks", "getAllSubtasks"],
  ] as const)("%s of a task placed by the batch, without an answer: never an empty list", async (list, method) => {
    const { handler, inner } = build();
    // The id search places task 50 in visible project 5; the list asked for has no answer.
    inner.readBatch.mockResolvedValue(emptyBatch({ searches: [[row(50, 5)]] }));

    expect(await failure(handler.readBatch({ searches: [{ project_id: 5, query: "id:50" }], [list]: [50] }))).toBe(
      `UPSTREAM_ERROR [${method}]: ${method}: no answer in the batch response`,
    );
  });

  it("the users of a project without an answer", async () => {
    const { handler, inner } = build();
    inner.readBatch.mockResolvedValue(emptyBatch());

    expect(await failure(handler.readBatch({ projectUsers: [5] }))).toBe(
      "UPSTREAM_ERROR [getProjectUsers]: getProjectUsers: no answer in the batch response",
    );
  });

  it("a task that is not placed still answers not found first: no error about its lists", async () => {
    const { handler, inner } = build();
    inner.readBatch.mockResolvedValue(emptyBatch({ searches: [[]] }));

    expect(await failure(handler.readBatch({ searches: [{ project_id: 5, query: "id:50" }], comments: [50] }))).toBe(
      taskNotFound(50),
    );
  });
});
