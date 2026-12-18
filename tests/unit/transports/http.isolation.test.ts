/**
 * Adversarial tests for the HTTP transport (`createHttpServer`), S4 and S7:
 *
 * - Two callers with different credentials, interleaved (A starts, B starts
 *   before Kanboard has answered A, then they finish in reverse order), never
 *   see each other's user, projects or tasks, and Kanboard sees each request
 *   with its own credentials only. That covers the `getMe()` cache
 *   (`create_comment`) and the project context of a tool that goes through
 *   `resolveProjectContext` with an explicit `project_id` (`list_tasks`).
 * - The Origin allow-list is matched exactly.
 * - The Kanboard URL is never taken from the request.
 * - The default body limit.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { request as httpRequest, type OutgoingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import pino from "pino";
import { createHttpServer } from "../../../src/transports/http.js";
import {
  startFakeKanboard,
  startTrap,
  type FakeCall,
  type FakeKanboard,
  type FakeUser,
  type Hold,
} from "./fake-kanboard.js";

const ALLOWED_ORIGIN = "https://lotse.http-isolation.example";

const ALICE: FakeUser = {
  id: 11,
  username: "alice",
  token: "alice-isolation-token-0123456789",
  name: "Alice Example",
  projectIds: [7],
};
const BOB: FakeUser = {
  id: 22,
  username: "bob",
  token: "bob-isolation-token-9876543210",
  name: "Bob Example",
  projectIds: [8],
};

const basic = (u: FakeUser): string =>
  `Basic ${Buffer.from(`${u.username}:${u.token}`).toString("base64")}`;

const JSON_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};

let kanboard: FakeKanboard;
let server: Server;
let port: number;

beforeAll(async () => {
  kanboard = await startFakeKanboard(
    [ALICE, BOB],
    [
      { id: 7, name: "Alpha of alice", identifier: "ALPHA", tasks: ["alice task one"] },
      { id: 8, name: "Beta of bob", identifier: "BETA", tasks: ["bob task one"] },
    ],
  );
  server = createHttpServer({
    version: "0.0.0-test",
    kanboardUrl: kanboard.url,
    timeoutMs: 5_000,
    logger: pino({ level: "silent" }, new PassThrough()),
    allowedOrigins: [ALLOWED_ORIGIN],
  });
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

interface Answer {
  status: number;
  text: string;
}

/** POST to the server with `node:http` (any header can be set, `Host` included). */
function post(path: string, headers: OutgoingHttpHeaders, body: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "POST",
        headers: { ...JSON_HEADERS, "Content-Length": Buffer.byteLength(body), ...headers },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          text += chunk;
        });
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, text });
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

function toolCall(name: string, args: Record<string, unknown>): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
}

interface ToolAnswer {
  status: number;
  isError: boolean;
  text: string;
}

async function callTool(
  user: FakeUser,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolAnswer> {
  const answer = await post("/mcp", { Authorization: basic(user) }, toolCall(name, args));
  try {
    const rpc = JSON.parse(answer.text) as {
      result: { isError?: boolean; content: { text: string }[] };
    };
    return {
      status: answer.status,
      isError: rpc.result.isError === true,
      text: rpc.result.content.map((c) => c.text).join("\n"),
    };
  } catch {
    return { status: answer.status, isError: true, text: answer.text };
  }
}

/** Wait for a held Kanboard call; fail with `why` instead of hanging when it never comes. */
async function arrival(hold: Hold, why: string): Promise<FakeCall> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(why));
    }, 5_000);
  });
  try {
    return await Promise.race([hold.arrived, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const by = (method: string, user: FakeUser) => (call: FakeCall): boolean =>
  call.method === method && call.username === user.username;

/** `[username, token]` of every call of `method` from `from` on. */
function credentialsOf(method: string, from: number): [string | null, string | null][] {
  return kanboard.calls
    .slice(from)
    .filter((c) => c.method === method)
    .map((c) => [c.username, c.token]);
}

describe("isolation between interleaved callers (S7)", () => {
  it("list_projects: each caller sees only its own projects, finishing in reverse order", async () => {
    const from = kanboard.calls.length;
    const holdA = kanboard.hold(by("getMyProjects", ALICE));
    const holdB = kanboard.hold(by("getMyProjects", BOB));

    const a = callTool(ALICE, "list_projects", {});
    await arrival(holdA, "alice's getMyProjects never reached Kanboard");
    const b = callTool(BOB, "list_projects", {});
    await arrival(holdB, "bob's getMyProjects never reached Kanboard");
    holdB.release();
    const resultB = await b;
    holdA.release();
    const resultA = await a;

    expect(resultA).toMatchObject({ status: 200, isError: false });
    expect(resultA.text).toContain("Alpha of alice");
    expect(resultA.text).not.toContain("Beta of bob");
    expect(resultB).toMatchObject({ status: 200, isError: false });
    expect(resultB.text).toContain("Beta of bob");
    expect(resultB.text).not.toContain("Alpha of alice");
    expect(credentialsOf("getMyProjects", from)).toEqual([
      ["alice", ALICE.token],
      ["bob", BOB.token],
    ]);
  });

  it("list_tasks with an explicit project_id: the project context is resolved per caller, never shared", async () => {
    const from = kanboard.calls.length;
    // Both ask for project 7; only alice is a member of it.
    const holdA = kanboard.hold(by("getProjectById", ALICE));
    const holdB = kanboard.hold(by("getProjectById", BOB));

    const a = callTool(ALICE, "list_tasks", { project_id: 7 });
    await arrival(holdA, "alice's project check never reached Kanboard");
    const b = callTool(BOB, "list_tasks", { project_id: 7 });
    await arrival(
      holdB,
      "bob's project check never reached Kanboard: bob was given alice's project context",
    );
    holdB.release();
    const resultB = await b;
    holdA.release();
    const resultA = await a;

    expect(resultA).toMatchObject({ status: 200, isError: false });
    expect(resultA.text).toContain("alice task one");
    expect(resultB).toMatchObject({ status: 200, isError: true });
    expect(resultB.text).not.toContain("alice task one");
    expect(resultB.text).not.toContain("Alpha of alice");
    expect(credentialsOf("getProjectById", from)).toEqual([
      ["alice", ALICE.token],
      ["bob", BOB.token],
    ]);
    // Only alice got as far as reading tasks.
    expect(credentialsOf("getAllTasks", from)).toEqual([["alice", ALICE.token]]);
  });

  it("list_tasks again: a project context resolved for one caller is not reused for the next", async () => {
    const from = kanboard.calls.length;

    const resultA = await callTool(ALICE, "list_tasks", { project_id: 7 });
    const resultB = await callTool(BOB, "list_tasks", { project_id: 7 });

    expect(resultA.isError).toBe(false);
    expect(resultB.isError).toBe(true);
    expect(resultB.text).not.toContain("alice task one");
    expect(credentialsOf("getProjectById", from)).toEqual([
      ["alice", ALICE.token],
      ["bob", BOB.token],
    ]);
  });

  it("create_comment: getMe() is made per request, and each comment carries its caller's user id", async () => {
    const from = kanboard.calls.length;
    const holdA = kanboard.hold(by("getMe", ALICE));
    const holdB = kanboard.hold(by("getMe", BOB));

    const a = callTool(ALICE, "create_comment", { task_id: 701, content: "from alice" });
    await arrival(holdA, "alice's getMe never reached Kanboard");
    const b = callTool(BOB, "create_comment", { task_id: 701, content: "from bob" });
    await arrival(holdB, "bob's getMe never reached Kanboard: bob was given alice's user");
    holdB.release();
    const resultB = await b;
    holdA.release();
    const resultA = await a;

    expect(resultA).toMatchObject({ status: 200, isError: false });
    expect(resultB).toMatchObject({ status: 200, isError: false });
    expect(credentialsOf("getMe", from)).toEqual([
      ["alice", ALICE.token],
      ["bob", BOB.token],
    ]);
    const comments = kanboard.calls.slice(from).filter((c) => c.method === "createComment");
    expect(comments.map((c) => [c.username, c.token, c.params["user_id"]])).toEqual([
      ["bob", BOB.token, BOB.id],
      ["alice", ALICE.token, ALICE.id],
    ]);
  });

  it("refuses a request without credentials while another caller's request is open", async () => {
    const holdA = kanboard.hold(by("getMyProjects", ALICE));

    const a = callTool(ALICE, "list_projects", {});
    await arrival(holdA, "alice's getMyProjects never reached Kanboard");
    const anonymous = await post("/mcp", {}, toolCall("list_projects", {}));
    holdA.release();
    const resultA = await a;

    expect(anonymous.status).toBe(401);
    expect(anonymous.text).not.toContain("Alpha of alice");
    expect(resultA.text).toContain("Alpha of alice");
  });
});

describe("Origin allow-list is matched exactly (S8)", () => {
  it.each([
    ["a host that only starts with an allowed origin", `${ALLOWED_ORIGIN}.evil.example`],
    ["another port", `${ALLOWED_ORIGIN}:8443`],
    ["upper case", ALLOWED_ORIGIN.toUpperCase()],
    ["a trailing slash", `${ALLOWED_ORIGIN}/`],
    ["another scheme", ALLOWED_ORIGIN.replace("https://", "http://")],
    ["the opaque origin", "null"],
    ["an empty header", ""],
    ["a list that contains an allowed origin", `${ALLOWED_ORIGIN}, https://evil.example`],
  ])("answers 403 to %s", async (_name, origin) => {
    const answer = await post(
      "/mcp",
      { Authorization: basic(ALICE), Origin: origin },
      toolCall("list_projects", {}),
    );

    expect(answer.status).toBe(403);
  });
});

describe("Kanboard URL (S4)", () => {
  it("is never taken from the request: headers, query string and Host are ignored", async () => {
    const trap = await startTrap();
    const from = kanboard.calls.length;
    try {
      const answer = await post(
        `/mcp?kanboard_url=${encodeURIComponent(trap.url)}&url=${encodeURIComponent(trap.url)}`,
        {
          Authorization: basic(ALICE),
          Host: new URL(trap.url).host,
          "X-Kanboard-Url": trap.url,
          "X-Kanboard-URL": trap.url,
          "X-Forwarded-Host": new URL(trap.url).host,
          Forwarded: `host=${new URL(trap.url).host};proto=http`,
        },
        toolCall("list_projects", {}),
      );

      expect(answer.status).toBe(200);
      expect(answer.text).toContain("Alpha of alice");
      expect(trap.hits()).toBe(0);
      const calls = kanboard.calls.slice(from);
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) {
        expect(call.host).toBe(new URL(kanboard.url).host);
        expect(call.path).toBe("/jsonrpc.php");
      }
    } finally {
      await trap.close();
    }
  });
});

describe("default body limit (S10)", () => {
  it("refuses a declared length of 1 MiB + 1 without waiting for the body", async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          path: "/mcp",
          method: "POST",
          headers: {
            ...JSON_HEADERS,
            Authorization: basic(ALICE),
            "Content-Length": 1024 * 1024 + 1,
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
          req.destroy();
        },
      );
      req.on("error", reject);
      // The body is never sent: only a limit checked on the declared length answers.
      req.flushHeaders();
    });

    expect(status).toBe(413);
  }, 5_000);
});
