/**
 * Unit tests for src/tools/search-tasks.ts (spec S16, S17, S19, S20, S21, S23, S46 assigned_to_me).
 *
 * Strategy: the REAL KanboardHandler over an in-memory Kanboard API
 * (fake-api-client.ts) answering in v1.2.59 shapes, so decoding, the
 * enrichment batch and URL building are exercised end to end.
 *
 * Cases covered:
 * - result shape { tasks, total, limit, offset, project_id, query }; query sent verbatim
 * - names next to ids, display-name rule, creator resolution (assignee rows, getProjectUsers)
 * - url absolute (built from KANBOARD_URL: searchTasks rows carry none)
 * - tags filled from getTaskTags; no e-mail in the result
 * - limit/offset/total and their boundaries (0, 101, past the end)
 * - query required, non-empty, at most 500 characters
 * - assigned_to_me filters on owner_id === getMe().id, query unchanged
 * - all_projects: one batch over getMyProjects, capped at 20, exclusive with project args
 * - Kanboard calls per tool call; no batch for an empty page
 * - UPSTREAM_ERROR on a malformed response or a failed batch item; FORBIDDEN on a 403 item
 */

import { describe, it, expect } from "vitest";
import { searchTasksTool } from "../../../src/tools/search-tasks.js";
import { toToolErrorResult } from "../../../src/shared/errors.js";
import type { Resolvers } from "../../../src/handler/resolvers.js";
import {
  ALICE,
  BASE_URL,
  createFakeApi,
  defaultData,
  manyTasks,
  type FakeApi,
  type FakeData,
} from "./fake-api-client.js";

function setup(data: FakeData = defaultData()): { api: FakeApi; deps: Parameters<typeof searchTasksTool.handler>[1] } {
  const api = createFakeApi(data);
  // HTTP deps: the default page applies (S19).
  return {
    api,
    deps: { handler: api.handler, resolvers: {} as unknown as Resolvers, localConfig: false, pageByDefault: true },
  };
}

async function errorText(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    return toToolErrorResult(err).content[0]?.text ?? "";
  }
  throw new Error("expected the tool call to fail");
}

describe("search_tasks — result", () => {
  it("returns { tasks, total, limit, offset, project_id, query } and sends the query verbatim", async () => {
    const { api, deps } = setup();

    const result = await searchTasksTool.handler({ project_id: 12, query: "status:open" }, deps);

    expect(result.structuredContent).toMatchObject({
      total: 2,
      limit: 25,
      offset: 0,
      project_id: 12,
      query: "status:open",
    });
    expect(result.structuredContent.tasks.map((t) => t.id)).toEqual([101, 102]);
    const searches = api.trips.filter((t) => t.kind === "call" && t.methods[0] === "searchTasks");
    expect(searches.map((t) => t.params[0])).toEqual([{ project_id: 12, query: "status:open" }]);
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual(result.structuredContent);
  });

  it("puts names next to ids (S17) with the display-name rule", async () => {
    const { deps } = setup();

    const { structuredContent } = await searchTasksTool.handler({ project_id: 12, query: "status:open" }, deps);
    const [fix, docs] = structuredContent.tasks;

    expect(fix).toMatchObject({
      id: 101,
      project_name: "Website",
      column_name: "Doing",
      swimlane_name: "Default swimlane",
      category_name: "Bug",
      owner_username: "alice",
      owner_name: "Alice Doe",
      // carol created it but is nobody's assignee here: her display name comes from getProjectUsers
      creator_username: null,
      creator_name: "Carol Roe",
      nb_comments: 2,
      nb_subtasks: 3,
      nb_completed_subtasks: 1,
      time_estimated: 4,
      time_spent: 1.5,
    });
    // bob has no full name: *_name falls back to the username, as Kanboard shows it
    expect(docs).toMatchObject({
      id: 102,
      category_name: null,
      owner_username: "bob",
      owner_name: "bob",
      creator_username: "bob",
      creator_name: "bob",
    });
  });

  it("builds an absolute url from KANBOARD_URL (searchTasks returns none) (S20)", async () => {
    const { deps } = setup();

    const { structuredContent } = await searchTasksTool.handler({ project_id: 12, query: "status:open" }, deps);

    expect(structuredContent.tasks[0]?.url).toBe(
      `${BASE_URL}/?controller=TaskViewController&action=show&task_id=101&project_id=12`,
    );
  });

  it("fills tags from getTaskTags (S23) and never returns an e-mail address (S21)", async () => {
    const { deps } = setup();

    const result = await searchTasksTool.handler({ project_id: 12, query: "status:open" }, deps);

    expect(result.structuredContent.tasks.map((t) => t.tags)).toEqual([["auth", "urgent"], []]);
    expect(result.content[0]?.text).not.toContain("@example.com");
    expect(result.content[0]?.text).not.toContain("assignee_");
  });

  it("makes 3 round trips: project check, searchTasks, one enrichment batch", async () => {
    const { api, deps } = setup();

    await searchTasksTool.handler({ project_id: 12, query: "status:open" }, deps);

    expect(api.trips.map((t) => t.kind)).toEqual(["call", "call", "batch"]);
    expect(api.trips[2]?.methods.sort()).toEqual(["getProjectUsers", "getTaskTags", "getTaskTags"]);
  });

  it("an empty result makes no enrichment batch", async () => {
    const { api, deps } = setup();
    api.override("searchTasks", () => []);

    const { structuredContent } = await searchTasksTool.handler({ project_id: 12, query: "nothing" }, deps);

    expect(structuredContent).toMatchObject({ tasks: [], total: 0 });
    expect(api.trips.map((t) => t.kind)).toEqual(["call", "call"]);
  });
});

describe("search_tasks — limit / offset / total (S19)", () => {
  const data = (): FakeData => defaultData({ tasks: manyTasks(30) });

  it("default limit 25: first page and the full total", async () => {
    const { deps } = setup(data());

    const { structuredContent } = await searchTasksTool.handler({ project_id: 12, query: "x" }, deps);

    expect(structuredContent.tasks).toHaveLength(25);
    expect(structuredContent).toMatchObject({ total: 30, limit: 25, offset: 0 });
    expect(structuredContent.tasks[0]?.id).toBe(1001);
  });

  it("offset 25 returns the remaining 5, sorted by task id", async () => {
    const { deps } = setup(data());

    const { structuredContent } = await searchTasksTool.handler({ project_id: 12, query: "x", offset: 25 }, deps);

    expect(structuredContent.tasks.map((t) => t.id)).toEqual([1026, 1027, 1028, 1029, 1030]);
    expect(structuredContent.total).toBe(30);
  });

  it("an offset past the end returns no tasks and the total, without a batch", async () => {
    const { api, deps } = setup(data());

    const { structuredContent } = await searchTasksTool.handler({ project_id: 12, query: "x", offset: 30 }, deps);

    expect(structuredContent).toMatchObject({ tasks: [], total: 30, offset: 30 });
    expect(api.trips.some((t) => t.kind === "batch")).toBe(false);
  });

  it("limit 100 is accepted; limit 0 and 101 and offset -1 are rejected before any call", async () => {
    const { api, deps } = setup(data());

    const all = await searchTasksTool.handler({ project_id: 12, query: "x", limit: 100 }, deps);
    expect(all.structuredContent.tasks).toHaveLength(30);

    const before = api.trips.length;
    for (const bad of [{ limit: 0 }, { limit: 101 }, { offset: -1 }, { limit: 2.5 }]) {
      const text = await errorText(searchTasksTool.handler({ project_id: 12, query: "x", ...bad }, deps));
      expect(text).toMatch(/^VALIDATION_ERROR/);
    }
    expect(api.trips.length).toBe(before);
  });
});

describe("search_tasks — query", () => {
  it("is required, non-empty, and at most 500 characters", async () => {
    const { api, deps } = setup();

    for (const bad of [{}, { query: "" }, { query: "   " }, { query: "a".repeat(501) }]) {
      const text = await errorText(searchTasksTool.handler({ project_id: 12, ...bad }, deps));
      expect(text).toMatch(/^VALIDATION_ERROR/);
    }
    expect(api.trips).toHaveLength(0);

    const ok = await searchTasksTool.handler({ project_id: 12, query: "a".repeat(500) }, deps);
    expect(ok.structuredContent.query).toHaveLength(500);
  });

  it("requires a project in HTTP mode (no all_projects, no project args)", async () => {
    const { deps } = setup();

    const text = await errorText(searchTasksTool.handler({ query: "x" }, deps));

    expect(text).toBe(
      "VALIDATION_ERROR: Cannot resolve project context: project_id or project_identifier is required.",
    );
  });

  it("accepts project_identifier", async () => {
    const { deps } = setup();

    const { structuredContent } = await searchTasksTool.handler({ project_identifier: "OPS", query: "x" }, deps);

    expect(structuredContent.project_id).toBe(13);
    expect(structuredContent.tasks.map((t) => t.id)).toEqual([201]);
  });
});

describe("search_tasks — assigned_to_me (S46)", () => {
  it("keeps only tasks whose owner_id is the caller's id, and does not rewrite the query", async () => {
    const { api, deps } = setup();

    const { structuredContent } = await searchTasksTool.handler(
      { project_id: 12, query: "status:open", assigned_to_me: true },
      deps,
    );

    expect(structuredContent.tasks.map((t) => t.owner_id)).toEqual([ALICE.id]);
    expect(structuredContent.total).toBe(1);
    const search = api.trips.find((t) => t.methods[0] === "searchTasks");
    expect(search?.params[0]).toEqual({ project_id: 12, query: "status:open" });
    expect(api.methods()).toContain("getMe");
  });

  it("assigned_to_me: false (or absent) does not call getMe", async () => {
    const { api, deps } = setup();

    await searchTasksTool.handler({ project_id: 12, query: "status:open", assigned_to_me: false }, deps);

    expect(api.methods()).not.toContain("getMe");
  });
});

describe("search_tasks — all_projects", () => {
  it("searches every project of the caller in one batch and merges the results", async () => {
    const { api, deps } = setup();

    const { structuredContent } = await searchTasksTool.handler({ all_projects: true, query: "status:open" }, deps);

    expect(structuredContent.tasks.map((t) => t.id)).toEqual([101, 102, 201]);
    expect(structuredContent).toMatchObject({ total: 3, project_id: null, query: "status:open" });
    expect(structuredContent.tasks.map((t) => t.project_name)).toEqual(["Website", "Website", "Ops"]);
    expect(api.trips.map((t) => t.kind)).toEqual(["call", "batch", "batch"]);
    expect(api.trips[0]?.methods).toEqual(["getMyProjects"]);
    expect(api.trips[1]?.methods).toEqual(["searchTasks", "searchTasks"]);
    expect(api.trips[1]?.params).toEqual([
      { project_id: 12, query: "status:open" },
      { project_id: 13, query: "status:open" },
    ]);
  });

  const projectsOfAlice = (count: number): FakeData["projects"] =>
    Array.from({ length: count }, (_, i) => ({
      id: 300 + i,
      name: `P${String(i)}`,
      identifier: `P${String(i)}`,
      token: "",
      members: [ALICE.id],
    }));

  it("refuses more than 20 projects, naming the cap (stdio: no deps.allProjectsMax, the text of 0.4.0)", async () => {
    const { api, deps } = setup(defaultData({ projects: projectsOfAlice(21) }));

    const text = await errorText(searchTasksTool.handler({ all_projects: true, query: "x" }, deps));

    expect(text).toBe(
      "VALIDATION_ERROR [search_tasks]: all_projects searches at most 20 projects; you are a member of 21. " +
        "Pass project_id or project_identifier instead.",
    );
    expect(api.methods()).toEqual(["getMyProjects"]);
  });

  it("searches exactly 20 projects without deps.allProjectsMax", async () => {
    const { api, deps } = setup(defaultData({ projects: projectsOfAlice(20) }));

    const { structuredContent } = await searchTasksTool.handler({ all_projects: true, query: "x" }, deps);

    expect(structuredContent.total).toBe(0);
    expect(api.trips[1]?.methods).toHaveLength(20);
  });

  it("with deps.allProjectsMax (HTTP): exactly that many are searched, one more is refused naming the variable", async () => {
    const at = setup(defaultData({ projects: projectsOfAlice(3) }));
    const over = setup(defaultData({ projects: projectsOfAlice(4) }));

    const ok = await searchTasksTool.handler({ all_projects: true, query: "x" }, { ...at.deps, allProjectsMax: 3 });
    const text = await errorText(searchTasksTool.handler({ all_projects: true, query: "x" }, { ...over.deps, allProjectsMax: 3 }));

    expect(ok.structuredContent.total).toBe(0);
    expect(at.api.trips[1]?.methods).toEqual(["searchTasks", "searchTasks", "searchTasks"]);
    expect(text).toBe(
      "VALIDATION_ERROR [search_tasks]: all_projects searches at most 3 projects (KANBOARD_MCP_ALL_PROJECTS_MAX); " +
        "you are a member of 4. Pass project_id or project_identifier instead.",
    );
    expect(over.api.methods()).toEqual(["getMyProjects"]);
  });

  it("with deps.allProjectsMax above 20: more than 20 projects are searched in one batch", async () => {
    const { api, deps } = setup(defaultData({ projects: projectsOfAlice(36) }));

    const { structuredContent } = await searchTasksTool.handler({ all_projects: true, query: "x" }, { ...deps, allProjectsMax: 50 });

    expect(structuredContent.total).toBe(0);
    expect(api.trips.map((t) => t.kind)).toEqual(["call", "batch"]);
    expect(api.trips[1]?.methods).toHaveLength(36);
  });

  it("cannot be combined with project_id or project_identifier", async () => {
    const { api, deps } = setup();

    for (const project of [{ project_id: 12 }, { project_identifier: "WEB" }]) {
      const text = await errorText(searchTasksTool.handler({ all_projects: true, query: "x", ...project }, deps));
      expect(text).toBe(
        "VALIDATION_ERROR [search_tasks]: all_projects cannot be combined with project_id or project_identifier.",
      );
    }
    expect(api.trips).toHaveLength(0);
  });
});

describe("search_tasks — upstream errors", () => {
  it("a searchTasks response that is not a list → UPSTREAM_ERROR", async () => {
    const { deps, api } = setup();
    api.override("searchTasks", () => "not a list");

    const text = await errorText(searchTasksTool.handler({ project_id: 12, query: "x" }, deps));

    expect(text).toMatch(/^UPSTREAM_ERROR \[searchTasks\]: /);
  });

  it("a failed item of the enrichment batch → UPSTREAM_ERROR, never a silent degrade", async () => {
    const { deps, api } = setup();
    api.failInBatch("getTaskTags", { code: -32603, message: "Internal error" });

    const text = await errorText(searchTasksTool.handler({ project_id: 12, query: "x" }, deps));

    expect(text).toMatch(/^UPSTREAM_ERROR \[getTaskTags\]: /);
  });

  it("a 403 item of the enrichment batch → FORBIDDEN", async () => {
    const { deps, api } = setup();
    api.failInBatch("getProjectUsers", { code: 403, message: "Forbidden" });

    const text = await errorText(searchTasksTool.handler({ project_id: 12, query: "x" }, deps));

    expect(text).toMatch(/^FORBIDDEN \[getProjectUsers\]: /);
  });

  it("a malformed getTaskTags answer → UPSTREAM_ERROR", async () => {
    const { deps, api } = setup();
    api.override("getTaskTags", () => "bug");

    const text = await errorText(searchTasksTool.handler({ project_id: 12, query: "x" }, deps));

    expect(text).toMatch(/^UPSTREAM_ERROR \[getTaskTags\]: /);
  });
});
