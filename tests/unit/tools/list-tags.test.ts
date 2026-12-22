/**
 * Unit tests for src/tools/list-tags.ts
 *
 * `list_tags` mirrors `list_categories`: the last block runs both through the
 * same registration and compares what a caller gets. Paging per transport is in
 * `default-paging.test.ts` and `list-results.test.ts`, delegated mode in
 * `../delegation/`.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { listCategoriesTool } from "../../../src/tools/list-categories.js";
import { listTagsTool } from "../../../src/tools/list-tags.js";
import { registerTools, type ToolDeps } from "../../../src/tools/index.js";
import { AuthError, KanboardApiError, ConfigError, TimeoutError, ValidationError } from "../../../src/shared/errors.js";
import type { KanboardHandler } from "../../../src/handler/kanboard.js";
import type { Resolvers } from "../../../src/handler/resolvers.js";
import type { Tag } from "../../../src/shared/types.js";

// ---------------------------------------------------------------------------
// Module-level mock: resolveProjectContext
// ---------------------------------------------------------------------------

vi.mock("../../../src/tools/kanboard-context.js", () => ({
  resolveProjectContext: vi.fn(),
}));

import { resolveProjectContext } from "../../../src/tools/kanboard-context.js";
const mockResolveProjectContext = vi.mocked(resolveProjectContext);

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** In Kanboard's order, which is kept: neither by id nor by name here. */
const FAKE_TAGS: Tag[] = [
  { id: 3, project_id: 5, name: "urgent", color_id: "red" },
  { id: 1, project_id: 5, name: "backend", color_id: null },
  { id: 2, project_id: 5, name: "release", color_id: null },
];

const RESOLVED_CTX = { projectId: 5, yamlPath: null, defaults: {} };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeDeps(): {
  deps: { handler: KanboardHandler; resolvers: Resolvers };
  getTagsByProjectMock: ReturnType<typeof vi.fn>;
} {
  const getTagsByProjectMock = vi.fn<KanboardHandler["getTagsByProject"]>();
  const deps = {
    handler: { getTagsByProject: getTagsByProjectMock } as unknown as KanboardHandler,
    resolvers: {} as unknown as Resolvers,
  };
  return { deps, getTagsByProjectMock };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("list_tags", () => {
  let built: ReturnType<typeof makeDeps>;

  beforeEach(() => {
    built = makeDeps();
    mockResolveProjectContext.mockReset();
  });

  // ── Happy path ────────────────────────────────────────────────────────

  it("returns the tags of the resolved project in Kanboard's order, as text and structured", async () => {
    mockResolveProjectContext.mockResolvedValue(RESOLVED_CTX);
    built.getTagsByProjectMock.mockResolvedValue(FAKE_TAGS);

    const result = await listTagsTool.handler({ project_id: 5 }, built.deps);

    expect(built.getTagsByProjectMock).toHaveBeenCalledWith(5);
    expect(result.structuredContent).toEqual({ tags: FAKE_TAGS, total: 3, limit: null, offset: 0 });
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual(result.structuredContent);
  });

  it("resolves via identifier when project_id absent", async () => {
    mockResolveProjectContext.mockResolvedValue({ ...RESOLVED_CTX, projectId: 9 });
    built.getTagsByProjectMock.mockResolvedValue([]);

    await listTagsTool.handler({ project_identifier: "TAGS" }, built.deps);

    expect(mockResolveProjectContext).toHaveBeenCalledWith(built.deps.handler, { explicitProjectIdentifier: "TAGS" });
    expect(built.getTagsByProjectMock).toHaveBeenCalledWith(9);
  });

  it("falls back to yaml/context when both fields omitted, and returns an empty list without tags", async () => {
    mockResolveProjectContext.mockResolvedValue(RESOLVED_CTX);
    built.getTagsByProjectMock.mockResolvedValue([]);

    const result = await listTagsTool.handler({}, built.deps);

    expect(mockResolveProjectContext).toHaveBeenCalledWith(built.deps.handler, {});
    expect(result.structuredContent).toEqual({ tags: [], total: 0, limit: null, offset: 0 });
  });

  // ── Input validation ──────────────────────────────────────────────────

  it("rejects unknown input fields via .strict()", async () => {
    await expect(listTagsTool.handler({ extra: true }, built.deps)).rejects.toThrow();
    expect(mockResolveProjectContext).not.toHaveBeenCalled();
  });

  // ── Description ───────────────────────────────────────────────────────

  it("says how tags are used, and that global tags are not listed", () => {
    const { description } = listTagsTool;

    expect(description).toContain("{ tags, total, limit, offset }");
    expect(description).toContain("search_tasks query tag:<name>");
    expect(description).toContain('tag:"in progress"');
    expect(description).toMatch(/tags in update_task \(replaces the existing ones\)/);
    expect(description).toMatch(/global tags are not listed/);
  });
});

describe("list_tags mirrors list_categories", () => {
  beforeEach(() => {
    mockResolveProjectContext.mockReset();
  });

  it("takes the same input", () => {
    const fields = (tool: typeof listTagsTool | typeof listCategoriesTool): unknown =>
      Object.entries(tool.inputSchema.shape).map(([name, field]) => [name, field.description, field.isOptional()]);

    expect(fields(listTagsTool)).toEqual(fields(listCategoriesTool));
  });

  /** What a caller gets from a registered tool whose Kanboard call or project lookup fails. */
  async function answer(name: string, method: string, failure: { project?: Error; list?: Error }): Promise<unknown> {
    if (failure.project === undefined) mockResolveProjectContext.mockResolvedValue(RESOLVED_CTX);
    else mockResolveProjectContext.mockRejectedValue(failure.project);
    const registerTool = vi.fn();
    const deps = { handler: { [method]: vi.fn().mockRejectedValue(failure.list) }, resolvers: {} } as unknown as ToolDeps;
    registerTools({ registerTool } as never, deps);
    const call = registerTool.mock.calls.find((c) => c[0] === name);
    if (call === undefined) throw new Error(`${name} was not registered`);
    return (call[2] as (args: Record<string, unknown>) => Promise<unknown>)({ project_id: 5 });
  }

  it.each([
    ["a missing project context", (): { project: Error } => ({ project: new ValidationError("", "Cannot resolve project context.") }), "VALIDATION_ERROR"],
    ["a configuration error", (): { project: Error } => ({ project: new ConfigError("KANBOARD_URL is required") }), "CONFIG_ERROR"],
    ["Kanboard's 403", (m: string): { list: Error } => ({ list: new AuthError(m, "HTTP 403 Unauthorized/Forbidden", { code: 403 }) }), "FORBIDDEN"],
    ["Kanboard's 401", (m: string): { list: Error } => ({ list: new AuthError(m, "HTTP 401 Unauthorized/Forbidden") }), "AUTH_FAILED"],
    ["Kanboard's false", (m: string): { list: Error } => ({ list: new KanboardApiError(m, `${m} failed (Kanboard returned false)`) }), "UPSTREAM_ERROR"],
    ["a timeout", (m: string): { list: Error } => ({ list: new TimeoutError(m, "Request timed out after 15000ms") }), "TIMEOUT"],
    ["an unexpected error", (): { list: Error } => ({ list: new TypeError("bad") }), "INTERNAL_ERROR"],
  ] as [string, (method: string) => { project?: Error; list?: Error }, string][])("answers %s with the same error", async (_name, failure, code) => {
    const tags = await answer("list_tags", "getTagsByProject", failure("getTagsByProject"));
    const categories = await answer("list_categories", "getAllCategories", failure("getAllCategories"));

    expect(tags).toMatchObject({ isError: true });
    expect((tags as { content: { text: string }[] }).content[0]?.text).toMatch(new RegExp(`^${code}\\b`));
    expect(JSON.stringify(tags).replaceAll("getTagsByProject", "getAllCategories")).toBe(JSON.stringify(categories));
  });
});
