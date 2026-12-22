/**
 * Project results and the non-task list tools (spec S19, S20, S21).
 *
 * - list_projects / get_project run the REAL KanboardHandler over the in-memory
 *   Kanboard API (fake-api-client.ts): no `token` anywhere (also not inside the
 *   `url.public_board` / feed URLs Kanboard adds for public projects), absolute
 *   board/list URLs, limit/offset/total on list_projects.
 * - list_columns, list_categories, list_tags, list_swimlanes, list_project_users
 *   and list_subtasks keep their previous result key and add total/limit/offset
 *   (default 100 with HTTP deps, `pageByDefault: true`; max 100); the text
 *   content is the JSON of the structured result. Stdio defaults: default-paging.test.ts.
 */

import { describe, it, expect, vi } from "vitest";
import { listProjectsTool } from "../../../src/tools/list-projects.js";
import { getProjectTool } from "../../../src/tools/get-project.js";
import { listColumnsTool } from "../../../src/tools/list-columns.js";
import { listCategoriesTool } from "../../../src/tools/list-categories.js";
import { listTagsTool } from "../../../src/tools/list-tags.js";
import { listSwimlanesTool } from "../../../src/tools/list-swimlanes.js";
import { listProjectUsersTool } from "../../../src/tools/list-project-users.js";
import { listSubtasksTool } from "../../../src/tools/list-subtasks.js";
import { toToolErrorResult } from "../../../src/shared/errors.js";
import type { KanboardHandler } from "../../../src/handler/kanboard.js";
import type { Resolvers } from "../../../src/handler/resolvers.js";
import { BASE_URL, PUBLIC_URL, createFakeApi, defaultData } from "./fake-api-client.js";

const resolvers = {} as unknown as Resolvers;

async function errorText(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    return toToolErrorResult(err).content[0]?.text ?? "";
  }
  throw new Error("expected the tool call to fail");
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

const PROJECT_12 = {
  id: 12,
  name: "Website",
  identifier: "WEB",
  description: "",
  is_active: true,
  is_public: true,
  is_private: false,
  owner_id: null,
  default_swimlane: "Default swimlane",
  show_default_swimlane: true,
  start_date: null,
  end_date: null,
  url: {
    board: `${PUBLIC_URL}/?controller=BoardViewController&action=show&project_id=12`,
    list: `${PUBLIC_URL}/?controller=TaskListController&action=show&project_id=12`,
  },
};

describe("list_projects", () => {
  it("keeps { projects } with every previous field except token; adds total/limit/offset", async () => {
    const api = createFakeApi(defaultData());

    const result = await listProjectsTool.handler({}, { handler: api.handler, resolvers, pageByDefault: true });

    expect(result.structuredContent).toMatchObject({ total: 2, limit: 100, offset: 0 });
    expect(result.structuredContent.projects[0]).toEqual(PROJECT_12);
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual(result.structuredContent);
  });

  it("never returns the project token, also not inside public board / feed URLs (S21)", async () => {
    const api = createFakeApi(defaultData());

    const result = await listProjectsTool.handler({}, { handler: api.handler, resolvers });

    expect(result.content[0]?.text).not.toContain("pub-token");
    expect(result.content[0]?.text).not.toContain('"token"');
    for (const project of result.structuredContent.projects) {
      expect(project).not.toHaveProperty("token");
      expect(Object.keys(project.url).sort()).toEqual(["board", "list"]);
    }
  });

  it("rebuilds relative or missing board/list URLs from KANBOARD_URL (S20)", async () => {
    const api = createFakeApi(
      defaultData({
        projects: [
          { id: 12, name: "A", identifier: "A", token: "t12", members: [3], url: { board: "/kanboard/?x", list: "" } },
          { id: 13, name: "B", identifier: "B", token: "t13", members: [3], url: null },
          // older Kanboard: a plain string; an absolute one is kept as the board URL
          { id: 14, name: "C", identifier: "C", token: "t14", members: [3], url: "http://old.example.com/board/14" },
        ],
      }),
    );

    const { structuredContent } = await listProjectsTool.handler({}, { handler: api.handler, resolvers });

    expect(structuredContent.projects.map((p) => p.url)).toEqual([
      {
        board: `${BASE_URL}/?controller=BoardViewController&action=show&project_id=12`,
        list: `${BASE_URL}/?controller=TaskListController&action=show&project_id=12`,
      },
      {
        board: `${BASE_URL}/?controller=BoardViewController&action=show&project_id=13`,
        list: `${BASE_URL}/?controller=TaskListController&action=show&project_id=13`,
      },
      {
        board: "http://old.example.com/board/14",
        list: `${BASE_URL}/?controller=TaskListController&action=show&project_id=14`,
      },
    ]);
  });

  it("limit / offset page the list; bounds rejected", async () => {
    const api = createFakeApi(defaultData());
    const deps = { handler: api.handler, resolvers };

    const second = await listProjectsTool.handler({ limit: 1, offset: 1 }, deps);
    const past = await listProjectsTool.handler({ offset: 5 }, deps);

    expect(second.structuredContent.projects.map((p) => p.id)).toEqual([13]);
    expect(second.structuredContent).toMatchObject({ total: 2, limit: 1, offset: 1 });
    expect(past.structuredContent).toMatchObject({ projects: [], total: 2 });
    for (const bad of [{ limit: 0 }, { limit: 101 }, { offset: -1 }]) {
      expect(await errorText(listProjectsTool.handler(bad, deps))).toMatch(/^VALIDATION_ERROR/);
    }
  });
});

describe("get_project", () => {
  it("returns { project } with every previous field, absolute URLs, and no token", async () => {
    const api = createFakeApi(defaultData());

    const result = await getProjectTool.handler({ project_id: 12 }, { handler: api.handler, resolvers });

    expect(result.structuredContent).toEqual({ project: PROJECT_12 });
    expect(result.content[0]?.text).not.toContain("pub-token");
  });
});

// ---------------------------------------------------------------------------
// Non-task lists — table-driven
// ---------------------------------------------------------------------------

interface ListCase {
  name: string;
  tool: { handler: (raw: unknown, deps: never) => Promise<{ content: { text: string }[]; structuredContent: Record<string, unknown> }> };
  method: keyof KanboardHandler;
  key: string;
  input: Record<string, unknown>;
  extra: Record<string, unknown>;
  item: (i: number) => Record<string, unknown>;
}

const CASES: ListCase[] = [
  {
    name: "list_columns",
    tool: listColumnsTool,
    method: "getColumns",
    key: "columns",
    input: { project_id: 12 },
    extra: {},
    item: (i) => ({ id: i + 1, project_id: 12, title: `C${String(i)}`, position: i + 1, task_limit: 0, description: "", hide_in_dashboard: false }),
  },
  {
    name: "list_categories",
    tool: listCategoriesTool,
    method: "getAllCategories",
    key: "categories",
    input: { project_id: 12 },
    extra: {},
    item: (i) => ({ id: i + 1, project_id: 12, name: `Cat${String(i)}`, color_id: "" }),
  },
  {
    name: "list_tags",
    tool: listTagsTool,
    method: "getTagsByProject",
    key: "tags",
    input: { project_id: 12 },
    extra: {},
    item: (i) => ({ id: i + 1, project_id: 12, name: `Tag${String(i)}`, color_id: null }),
  },
  {
    name: "list_swimlanes",
    tool: listSwimlanesTool,
    method: "getActiveSwimlanes",
    key: "swimlanes",
    input: { project_id: 12 },
    extra: {},
    item: (i) => ({ id: i + 1, project_id: 12, name: `S${String(i)}`, description: "", position: i + 1, is_active: true }),
  },
  {
    name: "list_project_users",
    tool: listProjectUsersTool,
    method: "getProjectUsers",
    key: "users",
    input: { project_id: 12 },
    extra: {},
    item: (i) => ({ user_id: i + 1, username: `u${String(i)}` }),
  },
  {
    name: "list_subtasks",
    tool: listSubtasksTool,
    method: "getAllSubtasks",
    key: "subtasks",
    input: { task_id: 101 },
    extra: { task_id: 101 },
    item: (i) => ({ id: i + 1, task_id: 101, title: `St${String(i)}`, status: 0, time_estimated: 0, time_spent: 0, user_id: null }),
  },
];

function depsFor(c: ListCase, count: number): { deps: never; list: ReturnType<typeof vi.fn> } {
  const items = Array.from({ length: count }, (_, i) => c.item(i));
  const list = vi.fn().mockResolvedValue(items);
  const getProjectById = vi.fn().mockResolvedValue({ id: 12 });
  const handler = { [c.method]: list, getProjectById } as unknown as KanboardHandler;
  // HTTP deps: the default page applies (S19).
  return { deps: { handler, resolvers, localConfig: false, pageByDefault: true } as never, list };
}

describe.each(CASES)("$name — limit / offset / total (S19)", (c) => {
  it("keeps its previous result key and returns the first 100 by default, with the total", async () => {
    const { deps } = depsFor(c, 150);

    const result = await c.tool.handler(c.input, deps);

    const items = result.structuredContent[c.key] as unknown[];
    expect(items).toHaveLength(100);
    expect(items[0]).toEqual(c.item(0));
    expect(result.structuredContent).toMatchObject({ ...c.extra, total: 150, limit: 100, offset: 0 });
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual(result.structuredContent);
  });

  it("limit and offset slice after Kanboard answers; past the end → empty with the total", async () => {
    const { deps, list } = depsFor(c, 150);

    const page = await c.tool.handler({ ...c.input, limit: 2, offset: 148 }, deps);
    const past = await c.tool.handler({ ...c.input, offset: 150 }, deps);

    expect(page.structuredContent[c.key]).toEqual([c.item(148), c.item(149)]);
    expect(page.structuredContent).toMatchObject({ total: 150, limit: 2, offset: 148 });
    expect(past.structuredContent).toMatchObject({ [c.key]: [], total: 150, offset: 150 });
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("limit 0 and 101 are rejected before any Kanboard call", async () => {
    const { deps, list } = depsFor(c, 3);

    for (const limit of [0, 101]) {
      expect(await errorText(c.tool.handler({ ...c.input, limit }, deps))).toMatch(/^VALIDATION_ERROR/);
    }
    expect(list).not.toHaveBeenCalled();
  });
});
