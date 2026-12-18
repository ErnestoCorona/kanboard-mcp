/**
 * Unit tests for src/tools/list-comments.ts (spec S18, S19, S21).
 *
 * Strategy: the REAL KanboardHandler over the in-memory Kanboard API
 * (fake-api-client.ts), whose getAllComments rows carry `comment`, `email`
 * and `avatar_path` as Kanboard v1.2.59 returns them.
 *
 * Cases covered:
 * - exact comment shape { id, task_id, user_id, username, name, date_creation, date_modification, comment }
 * - no e-mail, no avatar path, no visibility in the result
 * - display-name rule (no full name → username)
 * - limit/offset/total and boundaries (0, 101, past the end); default 25
 * - one Kanboard call per tool call
 * - UPSTREAM_ERROR on a malformed response; description names the visibility filter
 */

import { describe, it, expect } from "vitest";
import { listCommentsTool } from "../../../src/tools/list-comments.js";
import { toToolErrorResult } from "../../../src/shared/errors.js";
import type { Resolvers } from "../../../src/handler/resolvers.js";
import { createFakeApi, defaultData, type FakeApi, type FakeComment, type FakeData } from "./fake-api-client.js";

function setup(data: FakeData = defaultData()): {
  api: FakeApi;
  deps: Parameters<typeof listCommentsTool.handler>[1];
} {
  const api = createFakeApi(data);
  // HTTP deps: the default page applies (S19).
  return { api, deps: { handler: api.handler, resolvers: {} as unknown as Resolvers, pageByDefault: true } };
}

async function errorText(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    return toToolErrorResult(err).content[0]?.text ?? "";
  }
  throw new Error("expected the tool call to fail");
}

function manyComments(count: number): FakeComment[] {
  return Array.from({ length: count }, (_, i) => ({
    id: 5000 + i,
    user_id: 3,
    comment: `Comment ${String(i + 1)}`,
    date_creation: 1_700_000_000 + i,
    date_modification: 1_700_000_000 + i,
  }));
}

describe("list_comments — result", () => {
  it("returns the comments with author and dates, and nothing else", async () => {
    const { api, deps } = setup();

    const result = await listCommentsTool.handler({ task_id: 101 }, deps);

    expect(result.structuredContent).toEqual({
      comments: [
        {
          id: 900,
          task_id: 101,
          user_id: 5,
          username: "carol",
          name: "Carol Roe",
          date_creation: "2023-11-14T22:15:00.000Z",
          date_modification: "2023-11-14T22:15:00.000Z",
          comment: "First!",
        },
        {
          id: 901,
          task_id: 101,
          user_id: 4,
          username: "bob",
          // bob has no full name: the name Kanboard shows is the username
          name: "bob",
          date_creation: "2023-11-14T22:16:40.000Z",
          date_modification: "2023-11-14T22:18:20.000Z",
          comment: "Second",
        },
      ],
      total: 2,
      limit: 25,
      offset: 0,
      task_id: 101,
    });
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual(result.structuredContent);
    expect(result.content[0]?.text).not.toContain("@example.com");
    expect(result.content[0]?.text).not.toContain("avatar");
    expect(api.trips).toEqual([{ kind: "call", methods: ["getAllComments"], params: [{ task_id: 101 }] }]);
  });

  it("a task without comments → empty list, total 0", async () => {
    const { deps } = setup();

    const { structuredContent } = await listCommentsTool.handler({ task_id: 102 }, deps);

    expect(structuredContent).toEqual({ comments: [], total: 0, limit: 25, offset: 0, task_id: 102 });
  });

  it("the description names Kanboard's visibility filter", () => {
    expect(listCommentsTool.description).toMatch(/visibility/i);
  });
});

describe("list_comments — limit / offset / total (S19)", () => {
  const data = (): FakeData => defaultData({ comments: { 101: manyComments(30) } });

  it("default limit 25 with the full total; offset 25 returns the last 5", async () => {
    const { deps } = setup(data());

    const first = await listCommentsTool.handler({ task_id: 101 }, deps);
    const rest = await listCommentsTool.handler({ task_id: 101, offset: 25 }, deps);

    expect(first.structuredContent.comments).toHaveLength(25);
    expect(first.structuredContent).toMatchObject({ total: 30, limit: 25, offset: 0 });
    expect(rest.structuredContent.comments.map((c) => c.id)).toEqual([5025, 5026, 5027, 5028, 5029]);
  });

  it("an offset past the end returns no comments and the total", async () => {
    const { deps } = setup(data());

    const { structuredContent } = await listCommentsTool.handler({ task_id: 101, offset: 99 }, deps);

    expect(structuredContent).toMatchObject({ comments: [], total: 30, offset: 99 });
  });

  it("limit 0 and 101 are rejected before any call; limit 100 is accepted", async () => {
    const { api, deps } = setup(data());

    for (const limit of [0, 101]) {
      const text = await errorText(listCommentsTool.handler({ task_id: 101, limit }, deps));
      expect(text).toMatch(/^VALIDATION_ERROR/);
    }
    expect(api.trips).toHaveLength(0);

    const all = await listCommentsTool.handler({ task_id: 101, limit: 100 }, deps);
    expect(all.structuredContent.comments).toHaveLength(30);
  });

  it("rejects a missing or non-positive task_id and unknown fields", async () => {
    const { deps } = setup();

    for (const bad of [{}, { task_id: 0 }, { task_id: 101, extra: 1 }]) {
      expect(await errorText(listCommentsTool.handler(bad, deps))).toMatch(/^VALIDATION_ERROR/);
    }
  });
});

describe("list_comments — upstream errors", () => {
  it("Kanboard returning false → UPSTREAM_ERROR", async () => {
    const { api, deps } = setup();
    api.override("getAllComments", () => false);

    expect(await errorText(listCommentsTool.handler({ task_id: 101 }, deps))).toMatch(
      /^UPSTREAM_ERROR \[getAllComments\]: /,
    );
  });
});
