/**
 * Probes of the re-verification of 281a81e (T14), kept as tests (spec S32):
 * a task the person may not see answers like one that does not exist also when
 * Kanboard's row makes the schema THROW instead of refusing it. Advisory,
 * present before T14: a date column above 8,640,000,000,000 (the last second a
 * JavaScript Date can hold) ends in `RangeError: Invalid time value` inside
 * `epochSeconds` (`src/schemas/common.ts`).
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { epochSeconds } from "../../../src/schemas/common.js";
import { ANNA, PAULA, SERVICE } from "./fixtures.js";
import { startHarness, type Caller, type Harness } from "./harness.js";

const FOR_ANNA: Caller = { user: SERVICE, onBehalfOf: ANNA.id };
const FAR = "8640000000001";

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

const withFarDate = (id: number) => (row: unknown): unknown =>
  typeof row === "object" && row !== null && (row as { id?: unknown }).id === String(id) ? { ...row, date_due: FAR } : row;

describe("a date column beyond the range of Date (advisory, S32)", () => {
  it("is no date, not an exception", () => {
    expect(epochSeconds.safeParse("8640000000000").success).toBe(true);
    expect(() => epochSeconds.safeParse(FAR)).not.toThrow();
    expect(() => epochSeconds.safeParse(99_999_999_999_999)).not.toThrow();
  });

  it.each(["get_task", "list_comments", "list_subtasks"])("%s of a hidden task with such a date answers like a missing task", async (tool) => {
    const missing = await h.callTool(FOR_ANNA, tool, { task_id: 424_242 });
    h.reset();
    h.fake.rewrite = (call, result) => (call.method === "getTask" ? withFarDate(201)(result) : result);

    const hidden = await h.callTool(FOR_ANNA, tool, { task_id: 201 });

    expect(hidden.text).toBe("NOT_FOUND: Task 201 not found.");
    expect(hidden.text.replace("201", "424242")).toBe(missing.text);
    expect(hidden.trips).toEqual(missing.trips);
  });

  it("does not take the whole list of a project down with it (mode 2)", async () => {
    h.fake.rewrite = (call, result) =>
      call.method === "getAllTasks" || call.method === "searchTasks" ? (result as unknown[]).map(withFarDate(101)) : result;

    const list = await h.callTool({ user: PAULA }, "list_tasks", { project_id: 1 });

    expect(list.text).not.toContain("INTERNAL_ERROR");
    expect(list.isError).toBe(false);
  });
});
