/**
 * Unit tests for src/tools/move-task-position.ts
 *
 * Strategy:
 * - resolveProjectContext mocked via vi.mock.
 * - KanboardHandler.moveTaskPosition and Resolvers methods mocked.
 *
 * Cases covered:
 * - happy path: column_id provided directly
 * - happy path: column_name provided → resolveColumnIdByName called with it
 * - column_name not found → NotFoundError propagated (FR-11)
 * - column_id and column_name BOTH provided → ValidationError (Zod refine)
 * - neither column_id nor column_name → ValidationError (Zod refine)
 * - swimlane_id absent → resolveDefaultSwimlaneId called with ctx.defaults.swimlaneId (undefined)
 * - swimlane_id absent, yaml has default → resolveDefaultSwimlaneId called with yamlDefault
 * - swimlane_id explicit → resolveDefaultSwimlaneId NOT called
 * - handler error → resolvers.invalidate(projectId) called; error re-thrown
 * - a move that was not sent (cancelled while it waited, refused by the pace) keeps the cached
 *   columns and swimlanes; one that was sent and failed empties them
 * - Zod: extra fields rejected (.strict())
 * - Zod: position must be ≥ 1
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import pino from "pino";
import { createHandler, Pace } from "../../../src/handler/index.js";
import { inToolCall } from "../../../src/handler/tool-call.js";
import { moveTaskPositionTool } from "../../../src/tools/move-task-position.js";
import { KanboardApiError, NotFoundError, RateLimitedError, ValidationError } from "../../../src/shared/errors.js";
import type { KanboardHandler } from "../../../src/handler/kanboard.js";
import type { Resolvers } from "../../../src/handler/resolvers.js";

// ---------------------------------------------------------------------------
// Mock resolveProjectContext
// ---------------------------------------------------------------------------

vi.mock("../../../src/tools/kanboard-context.js", () => ({
  resolveProjectContext: vi.fn().mockResolvedValue({
    projectId: 12,
    yamlPath: "/repo/.kanboard.yaml",
    defaults: {},
  }),
}));

import { resolveProjectContext } from "../../../src/tools/kanboard-context.js";
const mockResolveProjectContext = vi.mocked(resolveProjectContext);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface DepsOverrides {
  moveTaskPositionResult?: "throw";
  resolveColumnIdByNameResult?: number | "throw";
  resolveDefaultSwimlaneIdResult?: number;
}

function buildDeps(overrides?: DepsOverrides): {
  deps: { handler: KanboardHandler; resolvers: Resolvers };
  moveTaskPositionMock: ReturnType<typeof vi.fn>;
  resolveColumnIdByNameMock: ReturnType<typeof vi.fn>;
  resolveDefaultSwimlaneIdMock: ReturnType<typeof vi.fn>;
  invalidateMock: ReturnType<typeof vi.fn>;
} {
  const moveTaskPositionMock = vi.fn<KanboardHandler["moveTaskPosition"]>();
  if (overrides?.moveTaskPositionResult === "throw") {
    moveTaskPositionMock.mockRejectedValue(
      new KanboardApiError("moveTaskPosition", "moveTaskPosition failed"),
    );
  } else {
    moveTaskPositionMock.mockResolvedValue(undefined);
  }

  const resolveColumnIdByNameMock = vi.fn<Resolvers["resolveColumnIdByName"]>();
  if (overrides?.resolveColumnIdByNameResult === "throw") {
    resolveColumnIdByNameMock.mockRejectedValue(
      new NotFoundError("resolveColumnIdByName", 'Column "Unknown" not found'),
    );
  } else {
    resolveColumnIdByNameMock.mockResolvedValue(overrides?.resolveColumnIdByNameResult ?? 5);
  }

  const resolveDefaultSwimlaneIdMock = vi.fn<Resolvers["resolveDefaultSwimlaneId"]>();
  resolveDefaultSwimlaneIdMock.mockResolvedValue(overrides?.resolveDefaultSwimlaneIdResult ?? 1);

  const invalidateMock = vi.fn<Resolvers["invalidate"]>();

  const deps = {
    handler: { moveTaskPosition: moveTaskPositionMock } as unknown as KanboardHandler,
    resolvers: {
      resolveColumnIdByName: resolveColumnIdByNameMock,
      resolveDefaultSwimlaneId: resolveDefaultSwimlaneIdMock,
      invalidate: invalidateMock,
    } as unknown as Resolvers,
  };

  return {
    deps,
    moveTaskPositionMock,
    resolveColumnIdByNameMock,
    resolveDefaultSwimlaneIdMock,
    invalidateMock,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

beforeEach(() => {
  mockResolveProjectContext.mockResolvedValue({
    projectId: 12,
    yamlPath: "/repo/.kanboard.yaml",
    defaults: {},
  });
});

describe("move_task_position — column_id provided directly", () => {
  it("passes column_id directly to moveTaskPosition without resolving by name", async () => {
    const { deps, moveTaskPositionMock, resolveColumnIdByNameMock } = buildDeps();

    await moveTaskPositionTool.handler(
      { task_id: 10, column_id: 3, position: 1 },
      deps,
    );

    expect(resolveColumnIdByNameMock).not.toHaveBeenCalled();
    expect(moveTaskPositionMock).toHaveBeenCalledWith(
      expect.objectContaining({ column_id: 3, task_id: 10, position: 1 }),
    );
  });
});

describe("move_task_position — column_name resolution", () => {
  it("calls resolveColumnIdByName and passes resolved id to moveTaskPosition", async () => {
    const { deps, moveTaskPositionMock, resolveColumnIdByNameMock } = buildDeps({
      resolveColumnIdByNameResult: 7,
    });

    await moveTaskPositionTool.handler(
      { task_id: 10, column_name: "In Progress", position: 2 },
      deps,
    );

    expect(resolveColumnIdByNameMock).toHaveBeenCalledWith(12, "In Progress");
    expect(moveTaskPositionMock).toHaveBeenCalledWith(
      expect.objectContaining({ column_id: 7 }),
    );
  });

  it("propagates NotFoundError when column_name not found (FR-11)", async () => {
    const { deps } = buildDeps({ resolveColumnIdByNameResult: "throw" });

    await expect(
      moveTaskPositionTool.handler(
        { task_id: 10, column_name: "Unknown Column", position: 1 },
        deps,
      ),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("move_task_position — Zod refine: column_id XOR column_name", () => {
  it("rejects when both column_id and column_name are provided", async () => {
    const { deps } = buildDeps();

    await expect(
      moveTaskPositionTool.handler(
        { task_id: 10, column_id: 3, column_name: "Backlog", position: 1 },
        deps,
      ),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("rejects when neither column_id nor column_name is provided", async () => {
    const { deps } = buildDeps();

    await expect(
      moveTaskPositionTool.handler({ task_id: 10, position: 1 }, deps),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("move_task_position — swimlane_id resolution", () => {
  it("calls resolveDefaultSwimlaneId with undefined when no yaml default and no explicit swimlane_id", async () => {
    mockResolveProjectContext.mockResolvedValue({
      projectId: 12,
      yamlPath: null,
      defaults: {},
    });

    const { deps, resolveDefaultSwimlaneIdMock } = buildDeps();

    await moveTaskPositionTool.handler(
      { task_id: 10, column_id: 3, position: 1 },
      deps,
    );

    expect(resolveDefaultSwimlaneIdMock).toHaveBeenCalledWith(12, undefined);
  });

  it("calls resolveDefaultSwimlaneId with yamlDefault when yaml has default_swimlane_id", async () => {
    mockResolveProjectContext.mockResolvedValue({
      projectId: 12,
      yamlPath: "/repo/.kanboard.yaml",
      defaults: { swimlaneId: 4 },
    });

    const { deps, resolveDefaultSwimlaneIdMock } = buildDeps({
      resolveDefaultSwimlaneIdResult: 4,
    });

    await moveTaskPositionTool.handler(
      { task_id: 10, column_id: 3, position: 1 },
      deps,
    );

    expect(resolveDefaultSwimlaneIdMock).toHaveBeenCalledWith(12, 4);
  });

  it("does NOT call resolveDefaultSwimlaneId when swimlane_id is explicit", async () => {
    const { deps, resolveDefaultSwimlaneIdMock } = buildDeps();

    await moveTaskPositionTool.handler(
      { task_id: 10, column_id: 3, swimlane_id: 2, position: 1 },
      deps,
    );

    expect(resolveDefaultSwimlaneIdMock).not.toHaveBeenCalled();
  });
});

describe("move_task_position — handler error → invalidate called", () => {
  it("calls resolvers.invalidate(projectId) when moveTaskPosition throws and re-throws", async () => {
    const { deps, invalidateMock } = buildDeps({ moveTaskPositionResult: "throw" });

    await expect(
      moveTaskPositionTool.handler(
        { task_id: 10, column_id: 3, swimlane_id: 1, position: 1 },
        deps,
      ),
    ).rejects.toBeInstanceOf(KanboardApiError);

    expect(invalidateMock).toHaveBeenCalledWith(12);
  });
});

describe("move_task_position — the cached columns and swimlanes after a failure (stdio)", () => {
  type Answer = () => Promise<Response> | { result: unknown };
  const lists: Record<string, unknown> = {
    getColumns: [{ id: "5", project_id: "12", title: "Done", position: "1", hide_in_dashboard: "0" }],
    getActiveSwimlanes: [{ id: "3", project_id: "12", name: "Default", position: "1", is_active: "1" }],
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** A paced client that has the columns and swimlanes of project 12 in its cache. */
  async function cached(writes: Record<string, Answer>) {
    const asked: string[] = [];
    vi.stubGlobal("fetch", (_url: string, init: { body: string }) => {
      const { id, method } = JSON.parse(init.body) as { id: number; method: string };
      asked.push(method);
      const answer = writes[method]?.() ?? { result: lists[method] };
      return answer instanceof Promise ? answer : Promise.resolve(Response.json({ jsonrpc: "2.0", id, ...answer }));
    });
    const logger = pino({ level: "silent" });
    const { handler, resolvers } = createHandler(
      { url: "http://kanboard.invalid", apiToken: "t", mode: "personal", username: "ana" },
      { logger, eagerGetMe: false, pace: new Pace(logger) },
    );
    /** What a later call gets, and how often each list has been read for it so far. */
    const lookUp = async (): Promise<unknown[]> => [
      await resolvers.resolveColumnIdByName(12, "Done"),
      await resolvers.resolveDefaultSwimlaneId(12),
      count("getColumns"),
      count("getActiveSwimlanes"),
    ];
    const count = (method: string): number => asked.filter((m) => m === method).length;
    const move = (signal?: AbortSignal): Promise<unknown> =>
      inToolCall(signal, () =>
        moveTaskPositionTool.handler({ task_id: 10, column_name: "Done" }, { handler, resolvers }),
      ).catch((err: unknown) => err);
    expect(await lookUp()).toEqual([5, 3, 1, 1]);
    return { handler, move, lookUp, count };
  }

  it("keeps them when the tool call was cancelled while its move waited", async () => {
    let release = (): void => undefined;
    const released = new Promise<void>((resolve) => (release = resolve));
    const t = await cached({ closeTask: () => released.then(() => new Response(null, { status: 500 })) });
    const running = Array.from({ length: 4 }, (_, i) => t.handler.closeTask(i + 1).catch(() => "failed"));
    const controller = new AbortController();
    const move = t.move(controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect([t.count("closeTask"), t.count("moveTaskPosition")]).toEqual([4, 0]); // It waits.
    controller.abort();

    const err = await move;
    expect(err).toBeInstanceOf(KanboardApiError);
    expect(err).toMatchObject({
      method: "moveTaskPosition",
      message: "Request cancelled: its caller is gone or the server is shutting down.",
    });
    release();
    await Promise.all(running);
    expect(await t.lookUp()).toEqual([5, 3, 1, 1]);
    expect(t.count("moveTaskPosition")).toBe(0);
  });

  it("keeps them when the pace refused the move", async () => {
    const t = await cached({ closeTask: () => Promise.resolve(new Response(null, { status: 429 })) });
    await expect(t.handler.closeTask(1)).rejects.toMatchObject({ code: 429 });

    const err = await t.move();
    expect(err).toBeInstanceOf(RateLimitedError);
    expect(err).toMatchObject({
      method: "moveTaskPosition",
      message:
        "This request was not sent: Kanboard asked for fewer requests. Going on could get this whole network " +
        "locked out of the server. Wait 60 seconds before the next call, then make fewer calls at the same time.",
    });
    expect(await t.lookUp()).toEqual([5, 3, 1, 1]);
    expect(t.count("moveTaskPosition")).toBe(0);
  });

  it("reads them again when Kanboard refused the move", async () => {
    const t = await cached({ moveTaskPosition: () => ({ result: false }) });

    const err = await t.move();
    expect(err).toBeInstanceOf(KanboardApiError);
    expect(err).toMatchObject({ method: "moveTaskPosition" });
    expect(t.count("moveTaskPosition")).toBe(1);
    expect(await t.lookUp()).toEqual([5, 3, 2, 2]);
  });

  it("reads them again when the tool call was cancelled after its move was sent, and that failed", async () => {
    const controller = new AbortController();
    const t = await cached({
      moveTaskPosition: () => {
        controller.abort();
        return Promise.reject(new TypeError("fetch failed"));
      },
    });

    expect(await t.move(controller.signal)).toMatchObject({
      method: "moveTaskPosition",
      message: "Network error: fetch failed",
    });
    expect(t.count("moveTaskPosition")).toBe(1);
    expect(await t.lookUp()).toEqual([5, 3, 2, 2]);
  });
});

describe("move_task_position — Zod validation", () => {
  it("rejects extra fields (.strict())", async () => {
    const { deps } = buildDeps();

    await expect(
      moveTaskPositionTool.handler(
        { task_id: 10, column_id: 3, position: 1, unknown_field: "oops" },
        deps,
      ),
    ).rejects.toThrow();
  });

  it("rejects position < 1", async () => {
    const { deps } = buildDeps();

    await expect(
      moveTaskPositionTool.handler({ task_id: 10, column_id: 3, position: 0 }, deps),
    ).rejects.toThrow();
  });

  it("rejects missing task_id", async () => {
    const { deps } = buildDeps();

    await expect(
      moveTaskPositionTool.handler({ column_id: 3, position: 1 }, deps),
    ).rejects.toThrow();
  });
});

describe("move_task_position — Zod default position", () => {
  it("uses default position=1 when omitted", async () => {
    const { deps, moveTaskPositionMock } = buildDeps();

    await moveTaskPositionTool.handler({ task_id: 10, column_id: 3 }, deps);

    expect(moveTaskPositionMock).toHaveBeenCalledWith(
      expect.objectContaining({ position: 1 }),
    );
  });
});

describe("move_task_position — happy path result shape", () => {
  it("returns ok: true with resolved ids", async () => {
    const { deps } = buildDeps({
      resolveDefaultSwimlaneIdResult: 2,
    });

    const result = await moveTaskPositionTool.handler(
      { task_id: 10, column_id: 5, swimlane_id: 2, position: 3 },
      deps,
    );

    expect(result.structuredContent).toMatchObject({
      ok: true,
      task_id: 10,
      column_id: 5,
      swimlane_id: 2,
      position: 3,
    });
  });
});
