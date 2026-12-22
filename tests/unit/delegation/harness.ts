/**
 * What the end-to-end tests of delegated mode share: the real HTTP transport
 * (`createHttpServer`) on a loopback port, in front of the fake Kanboard with
 * ACL (`./fake-kanboard-acl.ts`), with a clock and a cache store the test
 * controls, and the log captured WITHOUT redaction.
 *
 * Requests are plain `node:http` requests, as a consumer sends them: any
 * header can be set, also twice.
 *
 * Not a test file itself (no `.test.ts`).
 */

import { request as httpRequest, type OutgoingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import pino from "pino";
import { expect } from "vitest";
import { VisibilityCache, type VisibilityStore } from "../../../src/delegation/visibility.js";
import { createHttpServer, type HttpServerOptions } from "../../../src/transports/http.js";
import { startFakeKanboardAcl, type AclCall, type AclUser, type FakeKanboardAcl } from "./fake-kanboard-acl.js";
import { DELEGATES, dataset } from "./fixtures.js";
import { kanboardReadsMe } from "./kanboard-lexer.js";

export const ON_BEHALF_OF = "X-Kanboard-On-Behalf-Of-User-Id";
export const LEGACY_ON_BEHALF_OF = "X-Kanboard-On-Behalf-Of";

const JSON_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};

export const basic = (user: Pick<AclUser, "username" | "token">): string =>
  `Basic ${Buffer.from(`${user.username}:${user.token}`).toString("base64")}`;

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

export interface HttpAnswer {
  status: number;
  text: string;
}

/** POST to `/mcp` of the server on `port`. */
export function post(port: number, headers: OutgoingHttpHeaders, body: string): Promise<HttpAnswer> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: "/mcp",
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

/** Send only the head of a POST with a declared body that never comes; the status the server answers with. */
export function postHeadOnly(port: number, headers: OutgoingHttpHeaders): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { ...JSON_HEADERS, "Content-Length": 64, ...headers } },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
        req.destroy();
      },
    );
    req.on("error", reject);
    req.flushHeaders();
  });
}

export const rpcBody = (method: string, params: Record<string, unknown> = {}): string =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });

export const INITIALIZE = rpcBody("initialize", {
  protocolVersion: "2025-03-26",
  capabilities: {},
  clientInfo: { name: "delegation-test-client", version: "0" },
});

/** Who sends a request: the account whose credentials it carries, and for whom. */
export interface Caller {
  user: Pick<AclUser, "username" | "token">;
  /** Value of `X-Kanboard-On-Behalf-Of-User-Id`; unset: the header is not sent. */
  onBehalfOf?: number | string;
}

export function headersOf(caller: Caller): OutgoingHttpHeaders {
  return {
    Authorization: basic(caller.user),
    ...(caller.onBehalfOf === undefined ? {} : { [ON_BEHALF_OF]: String(caller.onBehalfOf) }),
  };
}

export interface ToolAnswer {
  status: number;
  /** `true` for a tool error result and for anything that is not a tool result at all. */
  isError: boolean;
  /** Text of the tool result; the raw body when there is none. */
  text: string;
  structured: unknown;
  /** The JSON-RPC error, when the answer is one instead of a tool result. */
  rpcError: { code: number; message: string } | undefined;
  /** The calls Kanboard received for this tool call (only meaningful for calls made one at a time). */
  calls: AclCall[];
  /** Their HTTP round trips: the methods of each. */
  trips: string[][];
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

export interface Clock {
  now: () => number;
  advance: (ms: number) => void;
}

export interface RunningServer {
  port: number;
  close: () => Promise<void>;
}

export interface Harness {
  fake: FakeKanboardAcl;
  /** The server with delegation on (every account of `DELEGATES`, cache 60 s). */
  port: number;
  store: VisibilityStore;
  clock: Clock;
  /** Everything logged so far, as text, and line by line. */
  log: () => string;
  logLines: () => Record<string, unknown>[];
  /** Fresh data, empty cache, no hooks, no failures, empty call record. */
  reset: () => void;
  /** Make a Kanboard method fail until the next `reset()`. */
  fail: FakeKanboardAcl["fail"];
  /** Another server in front of the same fake Kanboard, with the same logger. */
  serve: (extra?: Partial<HttpServerOptions>) => Promise<RunningServer>;
  callTool: (caller: Caller, name: string, args?: Record<string, unknown>, port?: number) => Promise<ToolAnswer>;
  close: () => Promise<void>;
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
    server.closeAllConnections();
  });
}

export async function startHarness(): Promise<Harness> {
  const fake = await startFakeKanboardAcl(dataset());
  const store: VisibilityStore = new Map();
  let time = 10_000;
  const clock: Clock = {
    now: () => time,
    advance: (ms) => {
      time += ms;
    },
  };
  const cache = new VisibilityCache({ now: clock.now, store });

  const chunks: string[] = [];
  const sink = new PassThrough();
  sink.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));
  // No redaction, and the most talkative level: what is not in this log was never handed to a logger.
  const logger = pino({ level: "trace" }, sink);

  const servers: Server[] = [];
  const serve = async (extra: Partial<HttpServerOptions> = {}): Promise<RunningServer> => {
    const server = createHttpServer({ version: "0.0.0-test", kanboardUrl: fake.url, timeoutMs: 5_000, logger, ...extra });
    servers.push(server);
    return { port: await listen(server), close: () => closeServer(server) };
  };
  const main = await serve({ delegation: { users: DELEGATES, cacheSeconds: 60, cache } });

  const stops: (() => void)[] = [];
  const reset = (): void => {
    fake.data = dataset();
    fake.beforeCall = undefined;
    fake.beforeTrip = undefined;
    fake.rewrite = undefined;
    fake.forbiddenInBatch = "http";
    for (const stop of stops.splice(0)) stop();
    fake.calls.length = 0;
    fake.trips.length = 0;
    store.clear();
  };

  const callTool: Harness["callTool"] = async (caller, name, args = {}, port = main.port) => {
    const callsBefore = fake.calls.length;
    const tripsBefore = fake.trips.length;
    const answer = await post(port, headersOf(caller), rpcBody("tools/call", { name, arguments: args }));
    const calls = fake.calls.slice(callsBefore);
    const trips = fake.trips.slice(tripsBefore);
    try {
      const rpc = JSON.parse(answer.text) as {
        result?: { isError?: boolean; content: { text: string }[]; structuredContent?: unknown };
        error?: { code: number; message: string };
      };
      if (rpc.result === undefined) {
        return { status: answer.status, isError: true, text: answer.text, structured: undefined, rpcError: rpc.error, calls, trips };
      }
      return {
        status: answer.status,
        isError: rpc.result.isError === true,
        text: rpc.result.content.map((c) => c.text).join("\n"),
        structured: rpc.result.structuredContent,
        rpcError: undefined,
        calls,
        trips,
      };
    } catch {
      return { status: answer.status, isError: true, text: answer.text, structured: undefined, rpcError: undefined, calls, trips };
    }
  };

  return {
    fake,
    port: main.port,
    store,
    clock,
    log: () => chunks.join(""),
    logLines: () =>
      chunks
        .join("")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    reset,
    fail: (method, failure) => {
      const stop = fake.fail(method, failure);
      stops.push(stop);
      return stop;
    },
    serve,
    callTool,
    close: async () => {
      await Promise.all(servers.map(closeServer));
      await fake.close();
    },
  };
}

// ---------------------------------------------------------------------------
// The wire
// ---------------------------------------------------------------------------

/** Every Kanboard method a delegated request may cause. Nothing that writes, nothing of "my". */
export const DELEGATED_WIRE_METHODS = [
  "getActiveSwimlanes",
  "getAllCategories",
  "getAllComments",
  "getAllSubtasks",
  "getAllTasks",
  "getColumns",
  "getMe",
  "getMyProjects",
  "getOverdueTasksByProject",
  "getProjectById",
  "getProjectByIdentifier",
  "getProjectByName",
  "getProjectUserRole",
  "getProjectUsers",
  "getTagsByProject",
  "getTask",
  "getTaskTags",
  "searchTasks",
];

/** Calls addressed by a task id: the lookups of design section 6, which may name any id. */
const BY_TASK_ID = new Set(["getTask", "getTaskTags", "getAllComments", "getAllSubtasks"]);

/**
 * Check what a delegated request sent to Kanboard (design section 11):
 *
 * - only read methods of {@link DELEGATED_WIRE_METHODS}, with `account`'s credentials;
 * - no call carries a project id outside `visible`, EXCEPT the membership
 *   lookup itself (`getProjectUserRole`, which has to ask about every project
 *   of the service account, and only ever about `person`) and the calls
 *   addressed by a task id;
 * - `getMe` only as the first item of the lookup batch;
 * - no search query that Kanboard would resolve to the caller.
 */
export function expectDelegatedWire(
  calls: readonly AclCall[],
  account: Pick<AclUser, "username" | "token">,
  person: number,
  visible: readonly number[],
): void {
  for (const call of calls) {
    const where = `${call.method} ${JSON.stringify(call.params)}`;
    expect(DELEGATED_WIRE_METHODS, where).toContain(call.method);
    expect([call.username, call.token], where).toEqual([account.username, account.token]);
    if (call.method === "getMe") {
      expect([call.batch, call.index], where).toEqual([true, 0]);
      continue;
    }
    if (call.method === "getProjectUserRole") {
      expect(call.params["user_id"], where).toBe(person);
      continue;
    }
    if (BY_TASK_ID.has(call.method)) {
      expect(call.params, where).not.toHaveProperty("project_id");
      continue;
    }
    if ("project_id" in call.params) expect(visible, where).toContain(call.params["project_id"]);
    if (call.method === "searchTasks") {
      const query = String(call.params["query"]);
      expect(kanboardReadsMe(query, "ascii") || kanboardReadsMe(query, "unicode"), where).toBe(false);
    }
  }
}
