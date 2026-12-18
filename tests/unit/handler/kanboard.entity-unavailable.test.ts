/**
 * Tests for a single-entity getter whose answer is not the entity.
 *
 * Kanboard v1.2.59 answers `getProjectByIdentifier` and `getProjectByName`
 * with `false` both for a project that does not exist and for one the caller
 * may not access (`ProjectProcedure::formatProjectIfAllowed`). The handler
 * reports that as `NOT_FOUND: Project not found or not accessible.`
 * (`ProjectUnavailableError`); delegated mode turns it into its own not found.
 * `false` from any other getter stays the upstream error it was.
 *
 * An answer the schema refuses is a `ResponseSchemaError`: the same tool
 * result as before, plus what could be read of the answer (`entity`), so that
 * delegated mode can keep a row hidden that it could not place (spec S32).
 */

import { describe, it, expect, vi } from "vitest";
import { KanboardHandler } from "../../../src/handler/kanboard.js";
import type { ApiClient } from "../../../src/handler/api-client.js";
import {
  EntityUnavailableError,
  KanboardApiError,
  NotFoundError,
  ProjectUnavailableError,
  ResponseSchemaError,
  toToolErrorResult,
} from "../../../src/shared/errors.js";
import { createLogger } from "../../../src/shared/logger.js";
import type { BatchCall, BatchResult } from "../../../src/shared/types.js";

function handlerAnswering(raw: unknown): KanboardHandler {
  const apiClient = {
    call: vi.fn(() => Promise.resolve(raw)),
    // Every item of a batch gets the same answer.
    batch: vi.fn((calls: BatchCall[]) =>
      Promise.resolve(calls.map((call): BatchResult<unknown> => ({ ok: true, index: call.id, result: raw }))),
    ),
    baseUrl: "https://kb.example.com",
  };
  return new KanboardHandler({
    apiClient: apiClient as unknown as ApiClient,
    logger: createLogger({ level: "silent" }),
    eagerGetMe: false,
  });
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error("expected a rejection");
}

const textOf = (err: unknown): string => toToolErrorResult(err).content[0]?.text ?? "";

describe("a project looked up by identifier or name that Kanboard answers with false", () => {
  it.each([
    ["getProjectByIdentifier", (h: KanboardHandler) => h.getProjectByIdentifier("NOPE")],
    ["getProjectByName", (h: KanboardHandler) => h.getProjectByName("No such project")],
  ] as const)("%s: NOT_FOUND, not found or not accessible", async (method, call) => {
    const err = await rejection(call(handlerAnswering(false)));

    expect(err).toBeInstanceOf(ProjectUnavailableError);
    expect(err).toBeInstanceOf(EntityUnavailableError);
    expect(err).toBeInstanceOf(KanboardApiError);
    expect(err).not.toBeInstanceOf(NotFoundError);
    expect(textOf(err)).toBe(`NOT_FOUND [${method}]: Project not found or not accessible.`);
  });

  it.each([
    ["getProjectByIdentifier", (h: KanboardHandler) => h.getProjectByIdentifier("ALPHA")],
    ["getProjectByName", (h: KanboardHandler) => h.getProjectByName("Alpha")],
  ] as const)("%s: a project Kanboard returns is returned as before", async (_method, call) => {
    const project = await call(
      handlerAnswering({
        id: "7",
        name: "Alpha",
        identifier: "ALPHA",
        description: null,
        is_active: "1",
        is_public: "0",
        is_private: "0",
        owner_id: "0",
        start_date: "",
        end_date: "",
        url: { board: "", list: "" },
      }),
    );

    expect(project).toMatchObject({ id: 7, name: "Alpha", identifier: "ALPHA" });
    expect(project.url.board).toBe("https://kb.example.com/?controller=BoardViewController&action=show&project_id=7");
  });
});

describe("any other single-entity getter answered with false", () => {
  it.each([
    ["getProjectById", (h: KanboardHandler) => h.getProjectById(404)],
    ["getTask", (h: KanboardHandler) => h.getTask(404)],
    ["getColumn", (h: KanboardHandler) => h.getColumn(404)],
  ] as const)("%s: an EntityUnavailableError with the tool result text of before", async (method, call) => {
    const err = await rejection(call(handlerAnswering(false)));

    expect(err).toBeInstanceOf(EntityUnavailableError);
    expect(err).not.toBeInstanceOf(ProjectUnavailableError);
    expect(err).not.toBeInstanceOf(NotFoundError);
    expect(textOf(err)).toBe(
      `UPSTREAM_ERROR [${method}]: ${method}: response schema mismatch — Expected object, received boolean`,
    );
  });

  it("null stays NOT_FOUND, and a malformed object stays a plain upstream error", async () => {
    const missing = await rejection(handlerAnswering(null).getProjectByIdentifier("NOPE"));
    const malformed = await rejection(handlerAnswering({ id: "x" }).getProjectByIdentifier("NOPE"));
    const truthy = await rejection(handlerAnswering(true).getProjectByIdentifier("NOPE"));

    expect(missing).toBeInstanceOf(NotFoundError);
    expect(textOf(missing)).toBe("NOT_FOUND [getProjectByIdentifier]: getProjectByIdentifier: entity not found");
    for (const err of [malformed, truthy]) {
      expect(err).toBeInstanceOf(KanboardApiError);
      expect(EntityUnavailableError.is(err)).toBe(false);
      expect(textOf(err)).toMatch(/^UPSTREAM_ERROR \[getProjectByIdentifier\]: /);
    }
  });
});

describe("an answer the schema refuses carries what could be read of it", () => {
  /** A task row as Kanboard sends it, with a title the schema refuses. */
  const row = (id: unknown, projectId: unknown): Record<string, unknown> => ({
    id,
    project_id: projectId,
    title: null,
    description: "",
    is_active: "1",
    column_id: "5",
    swimlane_id: "0",
    owner_id: "0",
    creator_id: "0",
    category_id: "0",
    date_creation: "1746000000",
    date_modification: "1746000000",
    date_due: "0",
    date_started: "0",
    date_moved: "0",
    date_completed: null,
  });
  // Byte for byte what modes 1 and 2 answered before the error carried anything.
  const TASK_TEXT = "UPSTREAM_ERROR [getTask]: getTask: response schema mismatch — Expected string, received null";

  it("getTask: id and project_id of the row, and the tool result text of before", async () => {
    const err = await rejection(handlerAnswering(row("201", "2")).getTask(201));

    expect(err).toBeInstanceOf(ResponseSchemaError);
    expect((err as ResponseSchemaError).entity).toEqual({ id: 201, project_id: 2 });
    expect((err as ResponseSchemaError).method).toBe("getTask");
    expect(textOf(err)).toBe(TASK_TEXT);
  });

  it("a getTask item of readBatch: the same", async () => {
    const handler = handlerAnswering(row(201, 2));

    const err = await rejection(handler.readBatch({ tasks: [201] }));

    expect(err).toBeInstanceOf(ResponseSchemaError);
    expect((err as ResponseSchemaError).entity).toEqual({ id: 201, project_id: 2 });
    expect(textOf(err)).toBe(TASK_TEXT);
  });

  it.each(["getProjectByIdentifier", "getProjectByName", "getProjectById"] as const)("%s: the id of the row", async (method) => {
    const handler = handlerAnswering({ id: "2", name: null, is_active: "1" });

    const err = await rejection(method === "getProjectById" ? handler.getProjectById(2) : handler[method]("x"));

    expect(err).toBeInstanceOf(ResponseSchemaError);
    expect((err as ResponseSchemaError).entity).toEqual({ id: 2 });
    expect(textOf(err)).toMatch(new RegExp(`^UPSTREAM_ERROR \\[${method}\\]: ${method}: response schema mismatch — `));
  });

  it.each([
    ["numbers", { id: 7, project_id: 3 }, { id: 7, project_id: 3 }],
    ["numeric strings", { id: "7", project_id: "3" }, { id: 7, project_id: 3 }],
    ["only an id", { id: "7" }, { id: 7 }],
    ["only a project", { project_id: 3 }, { project_id: 3 }],
    ["a project that is not a number", { id: 7, project_id: "3; DROP" }, { id: 7 }],
    ["a signed or fractional string", { id: "+7", project_id: "3.0" }, undefined],
    ["zero and a negative number", { id: 0, project_id: -3 }, undefined],
    ["a fraction and a number that is not safe", { id: 1.5, project_id: 2 ** 60 }, undefined],
    ["nested values", { id: { value: 7 }, project_id: [3] }, undefined],
    ["nothing of either", { title: "x" }, undefined],
  ])("reads %s leniently", async (_name, raw, entity) => {
    const err = await rejection(handlerAnswering(raw).getTask(7));

    expect(err).toBeInstanceOf(ResponseSchemaError);
    expect((err as ResponseSchemaError).entity).toEqual(entity);
  });

  it.each([["a string", "nope"], ["a number", 7], ["true", true], ["a list", [{ id: 7, project_id: 3 }]]])(
    "reads nothing of %s",
    async (_name, raw) => {
      const err = await rejection(handlerAnswering(raw).getTask(7));

      expect(err).toBeInstanceOf(ResponseSchemaError);
      expect((err as ResponseSchemaError).entity).toBeUndefined();
    },
  );
});
