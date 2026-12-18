/**
 * `list_my_tasks` without a project over HTTP with personal tokens (mode 2,
 * 0.4.1, spec S48), against the fake Kanboard of `./fake-kanboard.ts`:
 *
 * - Two callers with different credentials, interleaved (Alice's batch of
 *   searches is held while Bob's whole call runs), each get the open tasks
 *   assigned to them in their own projects, and nothing of the other (S7).
 * - Kanboard is asked who the caller is (`getMe`) and the searches name that
 *   id: `me` is never sent.
 * - `createHttpServer` refuses a project limit outside 1 to 200.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import pino from "pino";
import { createHttpServer } from "../../../src/transports/http.js";
import { ConfigError } from "../../../src/shared/errors.js";
import { post, rpcBody } from "../delegation/harness.js";
import { startFakeKanboard, type FakeCall, type FakeKanboard, type FakeUser } from "./fake-kanboard.js";

const ALICE: FakeUser = { id: 11, username: "alice", token: "alice-my-tasks-token-0123456789", name: "Alice Example", projectIds: [1, 2, 3] };
const BOB: FakeUser = { id: 22, username: "bob", token: "bob-my-tasks-token-9876543210", name: "Bob Example", projectIds: [2, 3, 4] };

/** Task ids: project id * 100 + position (see the fake). */
const PROJECTS = [
  { id: 1, name: "One", identifier: "ONE", tasks: ["a1 alice", "b1 bob", "n1 nobody"], owners: [ALICE.id, BOB.id, 0] },
  { id: 2, name: "Two", identifier: "TWO", tasks: ["a2 alice", "b2 bob"], owners: [ALICE.id, BOB.id] },
  { id: 3, name: "Three", identifier: "THREE", tasks: ["b3 bob", "a3 alice"], owners: [BOB.id, ALICE.id] },
  // Alice is not a member: her task here is not hers to see.
  { id: 4, name: "Four", identifier: "FOUR", tasks: ["b4 bob", "a4 alice elsewhere"], owners: [BOB.id, ALICE.id] },
];

const silent = pino({ level: "silent" }, new PassThrough());

let kanboard: FakeKanboard;
let server: Server;
let port: number;

beforeAll(async () => {
  kanboard = await startFakeKanboard([ALICE, BOB], PROJECTS);
  server = createHttpServer({ version: "0.0.0-test", kanboardUrl: kanboard.url, timeoutMs: 5_000, logger: silent });
  port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
    server.closeAllConnections();
  });
  await kanboard.close();
});

interface MyTasks {
  tasks: { id: number; title: string; owner_id: number | null; project_id: number }[];
  total: number;
  limit: number | null;
  offset: number;
}

async function listMyTasks(user: FakeUser, args: Record<string, unknown> = {}): Promise<MyTasks> {
  const authorization = `Basic ${Buffer.from(`${user.username}:${user.token}`).toString("base64")}`;
  const answer = await post(port, { Authorization: authorization }, rpcBody("tools/call", { name: "list_my_tasks", arguments: args }));
  const rpc = JSON.parse(answer.text) as { result: { isError?: boolean; content: { text: string }[]; structuredContent: MyTasks } };
  if (rpc.result.isError === true) throw new Error(rpc.result.content[0]?.text);
  return rpc.result.structuredContent;
}

const callsOf = (user: FakeUser, from: number): FakeCall[] => kanboard.calls.slice(from).filter((call) => call.username === user.username);

describe("list_my_tasks without a project, two callers interleaved (mode 2, S7, S48)", () => {
  it("each gets the open tasks assigned to them in their own projects, and nothing of the other", async () => {
    const from = kanboard.calls.length;
    const held = kanboard.hold((call) => call.username === ALICE.username && call.method === "searchTasks");

    const forAlice = listMyTasks(ALICE);
    await held.arrived;
    const bobs = await listMyTasks(BOB);
    held.release();
    const alices = await forAlice;

    expect(alices.tasks.map((t) => t.id)).toEqual([101, 201, 302]);
    expect(alices.tasks.map((t) => t.title)).toEqual(["a1 alice", "a2 alice", "a3 alice"]);
    expect(alices).toMatchObject({ total: 3, limit: 25, offset: 0 });
    expect(bobs.tasks.map((t) => t.id)).toEqual([202, 301, 401]);
    expect(bobs.tasks.every((t) => t.owner_id === BOB.id)).toBe(true);
    expect(JSON.stringify(alices)).not.toMatch(/bob|nobody|elsewhere/);
    expect(JSON.stringify(bobs)).not.toMatch(/alice|nobody/);

    // Every call carried the credentials of the caller it was made for.
    for (const call of kanboard.calls.slice(from)) {
      const user = call.username === ALICE.username ? ALICE : BOB;
      expect(call.token).toBe(user.token);
    }
    for (const user of [ALICE, BOB]) {
      const calls = callsOf(user, from);
      const searches = calls.filter((call) => call.method === "searchTasks");
      expect(searches.map((call) => call.params)).toEqual(
        user.projectIds.map((projectId) => ({ project_id: projectId, query: `status:open assignee:${String(user.id)}` })),
      );
      expect(calls.filter((call) => call.method === "getMe")).toHaveLength(1);
      expect(calls.filter((call) => call.method === "getMyProjects")).toHaveLength(1);
      expect(calls.some((call) => JSON.stringify(call.params).includes("me"))).toBe(false);
    }
  });

  it("with a project given: the query of 0.4.0, Kanboard's me, no getMe and no list of projects", async () => {
    const from = kanboard.calls.length;

    const mine = await listMyTasks(ALICE, { project_id: 3 });

    expect(mine.tasks.map((t) => t.id)).toEqual([302]);
    expect(callsOf(ALICE, from).map((call) => call.method)).toEqual(["getProjectById", "searchTasks", "getTaskTags"]);
    expect(callsOf(ALICE, from)[1]?.params).toEqual({ project_id: 3, query: "assignee:me status:open" });
  });
});

describe("createHttpServer: allProjectsMax", () => {
  it.each([0, 201, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("refuses %d before the server exists", (value) => {
    expect(() =>
      createHttpServer({ version: "0.0.0-test", kanboardUrl: kanboard.url, timeoutMs: 5_000, logger: silent, allProjectsMax: value }),
    ).toThrow(new ConfigError("allProjectsMax (KANBOARD_MCP_ALL_PROJECTS_MAX) must be an integer between 1 and 200"));
  });

  it.each([1, 50, 200])("accepts %d", (value) => {
    expect(() =>
      createHttpServer({ version: "0.0.0-test", kanboardUrl: kanboard.url, timeoutMs: 5_000, logger: silent, allProjectsMax: value }),
    ).not.toThrow();
  });
});
