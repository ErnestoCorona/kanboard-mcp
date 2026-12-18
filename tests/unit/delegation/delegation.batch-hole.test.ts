/**
 * Regression (found with T19, present in 0.4.0): in a JSON-RPC batch of
 * searches, one search in the MIDDLE that fails leaves a hole in
 * `ReadBatchResult.searches`. The delegated `readBatch` iterated it with
 * `for...of` and failed with `TypeError: rows is not iterable`, so the tool
 * answered `INTERNAL_ERROR` instead of Kanboard's error. No data was
 * returned either way; the code was wrong.
 *
 * Every tool that batches searches over several projects, in mode 3 and
 * (unchanged) mode 2: the call fails with `UPSTREAM_ERROR [searchTasks]` and
 * returns no task. `list_overdue_tasks` batches the `id:` searches of its
 * enrichment per project, and had the same fault in mode 3.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { startHarness, type Caller, type Harness, type RunningServer } from "./harness.js";
import { ANNA, SERVICE } from "./fixtures.js";

let h: Harness;
let plain: RunningServer;

beforeAll(async () => {
  h = await startHarness();
  plain = await h.serve();
});

afterAll(async () => {
  await h.close();
});

beforeEach(() => {
  h.reset();
  // Three more projects of Anna and the service account, the search of the middle one fails.
  for (const id of [1000, 1001, 1002]) {
    h.fake.data.projects.push({ id, name: `Shared ${String(id)}`, identifier: `S${String(id)}`, users: { [SERVICE.id]: "project-viewer", [ANNA.id]: "project-member" } });
    // Open, Anna's, and overdue.
    h.fake.data.tasks.push({ id: id * 10 + 1, projectId: id, title: `anna open ${String(id)}`, ownerId: ANNA.id, due: 1_600_000_000 });
  }
  h.fake.rewrite = (call, value): unknown => (call.method === "searchTasks" && call.params["project_id"] === 1001 ? "not a list" : value);
});

const MODES: [string, Caller, () => number][] = [
  ["mode 3", { user: SERVICE, onBehalfOf: ANNA.id }, () => h.port],
  ["mode 2", { user: ANNA }, () => plain.port],
];

describe.each(MODES)("a failed search in the middle of a batch of searches (%s)", (_mode, caller, port) => {
  it.each([
    ["list_my_tasks", {}],
    ["search_tasks", { all_projects: true, query: "anna" }],
    ["list_overdue_tasks", { scope: "mine" }],
  ] as [string, Record<string, unknown>][])("%s %j answers Kanboard's error, not INTERNAL_ERROR, and no task", async (tool, args) => {
    const answer = await h.callTool(caller, tool, args, port());

    expect(answer.isError).toBe(true);
    expect(answer.text).toBe("UPSTREAM_ERROR [searchTasks]: searchTasks: expected array, got string");
    expect(answer.structured).toBeUndefined();
  });
});

it("list_overdue_tasks scope all (mode 3) answers Kanboard's error, not INTERNAL_ERROR, and no task", async () => {
  const answer = await h.callTool({ user: SERVICE, onBehalfOf: ANNA.id }, "list_overdue_tasks", { scope: "all" });

  expect(answer.isError).toBe(true);
  expect(answer.text).toBe("UPSTREAM_ERROR [searchTasks]: searchTasks: expected array, got string");
  expect(answer.structured).toBeUndefined();
});
