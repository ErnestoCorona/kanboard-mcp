/**
 * Delegated mode at the HTTP level (design sections 2 and 10, specs S27, S33,
 * S36, S42): which requests are admitted, what a refused one gets, what the
 * tool list of a delegated request is, and what the access line says.
 *
 * End to end: the real transport in front of the fake Kanboard with ACL. Every
 * refusal here is decided from the headers alone, so Kanboard must not be
 * called for any of them.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { TOOL_ANNOTATIONS } from "../../../src/tools/annotations.js";
import { createHttpServer, runHttp, warnAboutDelegation } from "../../../src/transports/http.js";
import { ConfigError } from "../../../src/shared/errors.js";
import { createLogger } from "../../../src/shared/logger.js";
import { ALPHA_NAME, ANNA, ANY_PROJECT_DATA, DELEGATES, PAULA, SERVICE } from "./fixtures.js";
import {
  INITIALIZE,
  LEGACY_ON_BEHALF_OF,
  ON_BEHALF_OF,
  basic,
  headersOf,
  post,
  postHeadOnly,
  rpcBody,
  startHarness,
  type Harness,
  type RunningServer,
} from "./harness.js";

const READ_TOOLS = Object.entries(TOOL_ANNOTATIONS)
  .filter(([, annotations]) => annotations.readOnlyHint === true)
  .map(([name]) => name)
  .sort();

const TOOLS_LIST = rpcBody("tools/list");
const LIST_PROJECTS = rpcBody("tools/call", { name: "list_projects", arguments: {} });

/** The three kinds of request a refusal must cover: none of them may get through. */
const EVERY_METHOD: [string, string][] = [
  ["initialize", INITIALIZE],
  ["tools/list", TOOLS_LIST],
  ["tools/call", LIST_PROJECTS],
];

let h: Harness;
let off: RunningServer;

beforeAll(async () => {
  h = await startHarness();
  off = await h.serve();
});

afterAll(async () => {
  await h.close();
});

beforeEach(() => {
  h.reset();
});

interface RpcError {
  jsonrpc: string;
  id: null;
  error: { code: number; message: string };
}

const errorOf = (text: string): RpcError => JSON.parse(text) as RpcError;

/** The access lines logged from `from` on. */
function accessLines(from: number): Record<string, unknown>[] {
  return h
    .logLines()
    .slice(from)
    .filter((line) => line["msg"] === "http request");
}

describe("a request that is not admitted (design section 2)", () => {
  describe.each(EVERY_METHOD)("%s", (_method, body) => {
    it("header sent while delegation is off: 403", async () => {
      const answer = await post(off.port, headersOf({ user: SERVICE, onBehalfOf: ANNA.id }), body);

      expect(answer.status).toBe(403);
      expect(errorOf(answer.text).error.message).toMatch(/^Forbidden: /);
      expect(h.fake.calls).toEqual([]);
    });

    it("header sent by an account that is not a delegate: 403", async () => {
      const answer = await post(h.port, headersOf({ user: PAULA, onBehalfOf: ANNA.id }), body);

      expect(answer.status).toBe(403);
      expect(errorOf(answer.text).error.message).toMatch(/^Forbidden: /);
      expect(h.fake.calls).toEqual([]);
    });

    it("a delegate account WITHOUT the header: 403, never its own view", async () => {
      const answer = await post(h.port, headersOf({ user: SERVICE }), body);

      expect(answer.status).toBe(403);
      expect(answer.text).not.toMatch(ANY_PROJECT_DATA);
      expect(h.fake.calls).toEqual([]);
    });

    it.each([
      ["in another case", "Lotse-Svc"],
      ["with a trailing blank", "lotse-svc "],
      ["with an accent", "l\u00f6tse-svc"],
    ])("a delegate account written %s: 403 with and without the header, never its own view", async (_name, username) => {
      const user = { username, token: SERVICE.token };
      const without = await post(h.port, headersOf({ user }), body);
      const withHeader = await post(h.port, headersOf({ user, onBehalfOf: ANNA.id }), body);

      for (const answer of [without, withHeader]) {
        expect(answer.status).toBe(403);
        expect(errorOf(answer.text).error.message).toMatch(/^Forbidden: .*exactly as it is configured/);
        expect(answer.text).not.toMatch(ANY_PROJECT_DATA);
      }
      expect(h.fake.calls).toEqual([]);
    });

    it.each([
      ["a username", "anna"],
      ["zero", "0"],
      ["a negative number", "-11"],
      ["a decimal", "11.0"],
      ["a leading zero", "011"],
      ["an id above 2147483647", "2147483648"],
      ["an empty value", ""],
    ])("the header is %s: 400 with a VALIDATION_ERROR", async (_name, value) => {
      const answer = await post(h.port, headersOf({ user: SERVICE, onBehalfOf: value }), body);

      expect(answer.status).toBe(400);
      const error = errorOf(answer.text);
      expect(error).toMatchObject({ jsonrpc: "2.0", id: null });
      expect(error.error.message).toMatch(/^VALIDATION_ERROR: /);
      expect(h.fake.calls).toEqual([]);
    });

    it("the header is sent twice: 400", async () => {
      const answer = await post(h.port, { Authorization: basic(SERVICE), [ON_BEHALF_OF]: ["11", "11"] }, body);

      expect(answer.status).toBe(400);
      expect(errorOf(answer.text).error.message).toMatch(/^VALIDATION_ERROR: /);
      expect(h.fake.calls).toEqual([]);
    });

    it("the old header name is sent, alone or next to the new one: 400, never ignored", async () => {
      const alone = await post(h.port, { Authorization: basic(SERVICE), [LEGACY_ON_BEHALF_OF]: "anna" }, body);
      const both = await post(
        h.port,
        { Authorization: basic(SERVICE), [LEGACY_ON_BEHALF_OF]: "anna", [ON_BEHALF_OF]: String(ANNA.id) },
        body,
      );

      for (const answer of [alone, both]) {
        expect(answer.status).toBe(400);
        expect(errorOf(answer.text).error.message).toMatch(/^VALIDATION_ERROR: /);
      }
      expect(h.fake.calls).toEqual([]);
    });
  });

  it("is refused before the body is read", async () => {
    expect(await postHeadOnly(off.port, headersOf({ user: SERVICE, onBehalfOf: ANNA.id }))).toBe(403);
    expect(await postHeadOnly(h.port, headersOf({ user: PAULA, onBehalfOf: ANNA.id }))).toBe(403);
    expect(await postHeadOnly(h.port, headersOf({ user: SERVICE }))).toBe(403);
    expect(await postHeadOnly(h.port, headersOf({ user: SERVICE, onBehalfOf: "anna" }))).toBe(400);
    expect(await postHeadOnly(h.port, { Authorization: basic(SERVICE), [LEGACY_ON_BEHALF_OF]: "anna" })).toBe(400);
    expect(h.fake.calls).toEqual([]);
  });

  it("keeps the order Origin, credentials, application user, delegation", async () => {
    const header = { [ON_BEHALF_OF]: "anna" };

    const origin = await post(h.port, { ...header, Authorization: basic(SERVICE), Origin: "https://evil.example" }, INITIALIZE);
    const anonymous = await post(h.port, header, INITIALIZE);
    const app = await post(h.port, { ...header, Authorization: basic({ username: "jsonrpc", token: "app-token" }) }, INITIALIZE);

    expect(origin.status).toBe(403);
    expect(errorOf(origin.text).error.message).toBe("Forbidden: this Origin is not allowed.");
    expect(anonymous.status).toBe(401);
    expect(app.status).toBe(403);
    expect(errorOf(app.text).error.message).toContain('"jsonrpc" is not accepted');
  });

  it("refuses the application API user with the header even where app mode is allowed", async () => {
    const appMode = await h.serve({ allowAppMode: true, delegation: { users: DELEGATES } });

    const answer = await post(
      appMode.port,
      { Authorization: basic({ username: "jsonrpc", token: "app-token" }), [ON_BEHALF_OF]: String(ANNA.id) },
      INITIALIZE,
    );

    expect(answer.status).toBe(403);
    expect(h.fake.calls).toEqual([]);
  });
});

describe("a delegated request that is admitted", () => {
  it("initialize and tools/list make no Kanboard call", async () => {
    const initialize = await post(h.port, headersOf({ user: SERVICE, onBehalfOf: ANNA.id }), INITIALIZE);
    const list = await post(h.port, headersOf({ user: SERVICE, onBehalfOf: ANNA.id }), TOOLS_LIST);

    expect(initialize.status).toBe(200);
    expect(list.status).toBe(200);
    expect(h.fake.calls).toEqual([]);
  });

  it("lists the read tools only, derived from the annotations, although the server is not read-only (S33)", async () => {
    const delegated = await post(h.port, headersOf({ user: SERVICE, onBehalfOf: ANNA.id }), TOOLS_LIST);
    const personal = await post(h.port, headersOf({ user: PAULA }), TOOLS_LIST);
    const names = (text: string): string[] =>
      (JSON.parse(text) as { result: { tools: { name: string }[] } }).result.tools.map((tool) => tool.name).sort();

    expect(READ_TOOLS).toHaveLength(14);
    expect(names(delegated.text)).toEqual(READ_TOOLS);
    // The same server, a personal token: the write tools are there as before.
    expect(names(personal.text)).toContain("create_task");
    expect(names(personal.text).length).toBeGreaterThan(READ_TOOLS.length + 20);
  });

  it.each(
    Object.entries(TOOL_ANNOTATIONS)
      .filter(([, annotations]) => annotations.readOnlyHint !== true)
      .map(([name]) => name),
  )("refuses the write tool %s on tools/call, and Kanboard is not called", async (name) => {
    const answer = await h.callTool({ user: SERVICE, onBehalfOf: ANNA.id }, name, {
      task_id: 101,
      project_id: 1,
      content: "written on behalf of anna",
      title: "written on behalf of anna",
    });

    expect(answer.isError).toBe(true);
    expect(answer.text).toMatch(new RegExp(`Tool ${name} not found`));
    expect(h.fake.calls).toEqual([]);
  });

  it("answers a read tool for the person", async () => {
    const answer = await h.callTool({ user: SERVICE, onBehalfOf: ANNA.id }, "list_projects");

    expect(answer).toMatchObject({ status: 200, isError: false });
    expect(answer.text).toContain(ALPHA_NAME);
  });

  it("reports wrong credentials of the service account as AUTH_FAILED at the first tool call", async () => {
    const answer = await h.callTool({ user: { username: SERVICE.username, token: "a-wrong-token" }, onBehalfOf: ANNA.id }, "list_projects");

    expect(answer.isError).toBe(true);
    expect(answer.text).toMatch(/^AUTH_FAILED( \[[^\]]+\])?: /);
    expect(answer.text).not.toMatch(ANY_PROJECT_DATA);
    expect(h.store.size).toBe(0);
  });
});

describe("the access line (S36)", () => {
  it("names the service account and the person of a delegated request", async () => {
    const from = h.logLines().length;

    await h.callTool({ user: SERVICE, onBehalfOf: ANNA.id }, "list_projects");

    const [line] = accessLines(from);
    expect(line).toMatchObject({ method: "POST", path: "/mcp", status: 200, user: "lotse-svc", on_behalf_of: 11, delegated: true });
    expect(line).not.toHaveProperty("refused");
  });

  it.each([
    ["delegation_disabled", (): Promise<unknown> => post(off.port, headersOf({ user: SERVICE, onBehalfOf: ANNA.id }), INITIALIZE), 403],
    ["not_a_delegate", (): Promise<unknown> => post(h.port, headersOf({ user: PAULA, onBehalfOf: ANNA.id }), INITIALIZE), 403],
    ["on_behalf_of_missing", (): Promise<unknown> => post(h.port, headersOf({ user: SERVICE }), INITIALIZE), 403],
    [
      "delegate_spelling",
      (): Promise<unknown> => post(h.port, headersOf({ user: { username: "Lotse-Svc", token: SERVICE.token } }), INITIALIZE),
      403,
    ],
    ["on_behalf_of_invalid", (): Promise<unknown> => post(h.port, headersOf({ user: SERVICE, onBehalfOf: "anna-not-an-id" }), INITIALIZE), 400],
    [
      "on_behalf_of_legacy_header",
      (): Promise<unknown> => post(h.port, { Authorization: basic(SERVICE), [LEGACY_ON_BEHALF_OF]: "anna-legacy-value" }, INITIALIZE),
      400,
    ],
  ])("logs the reason code %s of a refusal, the account, and no header value", async (reason, send, status) => {
    const from = h.logLines().length;

    await send();

    const [line] = accessLines(from);
    expect(line).toMatchObject({ status, refused: reason });
    expect(typeof line?.["user"]).toBe("string");
    expect(line).not.toHaveProperty("on_behalf_of");
    expect(line).not.toHaveProperty("delegated");
    const logged = JSON.stringify(h.logLines().slice(from));
    expect(logged).not.toContain("anna-not-an-id");
    expect(logged).not.toContain("anna-legacy-value");
  });

  it("is what it was for a personal token: no field of delegated mode", async () => {
    const from = h.logLines().length;

    await h.callTool({ user: PAULA }, "list_projects");
    await post(h.port, {}, INITIALIZE);

    const [served, anonymous] = accessLines(from);
    expect(Object.keys(served ?? {}).sort()).toEqual(
      // T18 item 5: `user_verified` (Kanboard accepted the credentials) is on every line that names a user.
      ["duration_ms", "hostname", "level", "method", "msg", "path", "pid", "req_id", "status", "time", "user", "user_verified"].sort(),
    );
    expect(served).toMatchObject({ status: 200, user: "paula", user_verified: true });
    expect(anonymous).toMatchObject({ status: 401 });
    expect(anonymous).not.toHaveProperty("refused");
  });
});

describe("the log", () => {
  it("never holds a token or encoded credentials, at the most talkative level and without redaction", async () => {
    await h.callTool({ user: SERVICE, onBehalfOf: ANNA.id }, "get_task", { task_id: 101, include: ["comments", "subtasks"] });
    await h.callTool({ user: SERVICE, onBehalfOf: ANNA.id }, "get_task", { task_id: 201 });
    await h.callTool({ user: SERVICE, onBehalfOf: 999_999 }, "list_projects");
    await h.callTool({ user: PAULA, onBehalfOf: ANNA.id }, "list_projects");
    await h.callTool({ user: { username: SERVICE.username, token: "a-wrong-token-never-log" }, onBehalfOf: ANNA.id }, "list_projects");

    const log = h.log();
    expect(log).toContain('"on_behalf_of":11');
    for (const secret of [SERVICE.token, PAULA.token, "a-wrong-token-never-log"]) {
      expect(log).not.toContain(secret);
    }
    for (const user of [SERVICE, PAULA]) {
      expect(log).not.toContain(Buffer.from(`${user.username}:${user.token}`).toString("base64"));
    }
  });
});

describe("createHttpServer: a delegation that must never serve", () => {
  const base = { version: "0.0.0-test", kanboardUrl: "http://kanboard.invalid", timeoutMs: 1_000, logger: createLogger({ level: "silent" }) };

  it.each([
    ["no account", { users: [] }],
    ["the application API user", { users: ["lotse-svc", "jsonrpc"] }],
    ["a cache above 60 seconds", { users: ["lotse-svc"], cacheSeconds: 61 }],
    ["a negative cache", { users: ["lotse-svc"], cacheSeconds: -1 }],
    ["a cache that is not an integer", { users: ["lotse-svc"], cacheSeconds: 1.5 }],
  ])("refuses to start with %s", (_name, delegation) => {
    expect(() => createHttpServer({ ...base, delegation })).toThrow(ConfigError);
  });

  // Review finding F1: Kanboard on MySQL may take two such entries for one account.
  it.each([
    ["two accounts that differ only in case", ["lotse-svc", "Lotse-Svc"]],
    ["two accounts that differ only in an accent", ["second-svc", "lotse-svc", "l\u00f6tse-svc"]],
    ["the same account twice", ["lotse-svc", "lotse-svc"]],
    // T18 item 7: invisible format characters.
    ["two accounts that differ only in a zero width space", ["lotse-svc", "lotse-\u200bsvc"]],
    ["two accounts that differ only in a soft hyphen", ["second-svc", "lotse\u00ad-svc", "lotse-svc"]],
    ["two accounts that differ only in bidi marks", ["\u200elotse-svc\u200f", "lotse-svc"]],
  ])("refuses to start with %s", (_name, users) => {
    expect(() => createHttpServer({ ...base, delegation: { users } })).toThrow(ConfigError);
    expect(() => createHttpServer({ ...base, delegation: { users } })).toThrow(
      /differ only in case, accents, invisible characters or trailing blanks|is listed twice/,
    );
  });

  it.each([
    ["a trailing blank", ["lotse-svc "]],
    ["a leading blank", [" lotse-svc"]],
    ["a trailing no-break space", ["lotse-svc\u00a0"]],
    ["a leading tab", ["second-svc", "\tlotse-svc"]],
  ])("refuses to start with an account written with %s", (_name, users) => {
    expect(() => createHttpServer({ ...base, delegation: { users } })).toThrow(ConfigError);
    expect(() => createHttpServer({ ...base, delegation: { users } })).toThrow(/blank before or after/);
  });

  // Advisory A3 of the re-verification: Kanboard may take such an entry for the application API user.
  it.each([
    ["in upper case", ["lotse-svc", "JSONRPC"]],
    ["in mixed case", ["JsonRpc"]],
    ["with an accent", ["lotse-svc", "js\u00f6nrpc"]],
    ["in full-width letters", ["\uff4a\uff53\uff4f\uff4e\uff52\uff50\uff43", "lotse-svc"]],
    // T18 item 7: invisible format characters.
    ["with a zero width space", ["lotse-svc", "json\u200brpc"]],
    ["with a word joiner and a soft hyphen", ["js\u2060on\u00adrpc"]],
  ])("refuses to start with another spelling of the application API user: %s", (_name, users) => {
    expect(() => createHttpServer({ ...base, delegation: { users } })).toThrow(ConfigError);
    expect(() => createHttpServer({ ...base, delegation: { users } })).toThrow(
      /differs from the application API user "jsonrpc" only in case, accents, invisible characters or trailing blanks/,
    );
  });

  it("still refuses the application API user itself with the message it always had", () => {
    expect(() => createHttpServer({ ...base, delegation: { users: ["lotse-svc", "jsonrpc"] } })).toThrow(
      'the application API user "jsonrpc" can never delegate',
    );
  });

  it("runHttp refuses another spelling of the application API user from the environment, before it listens", async () => {
    const env = {
      KANBOARD_URL: "http://kanboard.invalid",
      LOG_LEVEL: "fatal",
      KANBOARD_MCP_HTTP_PORT: "1",
      KANBOARD_MCP_HTTP_DELEGATION: "true",
      KANBOARD_MCP_HTTP_DELEGATE_USERS: "lotse-svc, JSONRPC",
    };

    const start = runHttp(env);

    await expect(start).rejects.toThrow(ConfigError);
    await expect(start).rejects.toThrow(/differs from the application API user "jsonrpc"/);
  });

  it("starts with accounts whose names only contain that of the application API user", () => {
    const users = ["jsonrpc2", "jsonrpc-svc", "my-jsonrpc", "json rpc"];
    expect(() => createHttpServer({ ...base, delegation: { users } })).not.toThrow();
  });

  it("starts with accounts that are different names for Kanboard too", () => {
    const users = ["lotse-svc", "lotse-svc2", "lotse_svc", "second-svc", "lotse svc", "lotse-\u200bsvc3"];
    expect(() => createHttpServer({ ...base, delegation: { users } })).not.toThrow();
  });

  it("runHttp refuses the same list from the environment, before it listens", async () => {
    const env = {
      KANBOARD_URL: "http://kanboard.invalid",
      LOG_LEVEL: "fatal",
      KANBOARD_MCP_HTTP_PORT: "1",
      KANBOARD_MCP_HTTP_DELEGATION: "true",
      KANBOARD_MCP_HTTP_DELEGATE_USERS: "lotse-svc, Lotse-Svc",
    };

    const start = runHttp(env);

    await expect(start).rejects.toThrow(ConfigError);
    await expect(start).rejects.toThrow(/differ only in case, accents, invisible characters or trailing blanks/);
  });

  it("starts with a list and a cache between 0 and 60 seconds", () => {
    expect(() => createHttpServer({ ...base, delegation: { users: ["lotse-svc"], cacheSeconds: 0 } })).not.toThrow();
    expect(() => createHttpServer({ ...base, delegation: { users: ["lotse-svc"], cacheSeconds: 60 } })).not.toThrow();
  });
});

describe("warnAboutDelegation: what the start says", () => {
  function warnings(config: Parameters<typeof warnAboutDelegation>[0]): unknown[][] {
    const calls: unknown[][] = [];
    warnAboutDelegation(config, {
      warn: (...args: unknown[]) => {
        calls.push(args);
      },
    } as Parameters<typeof warnAboutDelegation>[1]);
    return calls;
  }

  it("names the delegate users in one line when delegation is on", () => {
    const calls = warnings({
      KANBOARD_MCP_HTTP_DELEGATION: true,
      KANBOARD_MCP_HTTP_DELEGATE_USERS: ["lotse-svc", "second-svc"],
      KANBOARD_MCP_HTTP_DELEGATION_CACHE_SECONDS: 30,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toEqual({ delegate_users: ["lotse-svc", "second-svc"], cache_seconds: 30 });
    expect(String(calls[0]?.[1])).toContain("KANBOARD_MCP_HTTP_DELEGATION=true: lotse-svc, second-svc may read on behalf of");
  });

  it("warns when accounts are listed while delegation is off", () => {
    const calls = warnings({
      KANBOARD_MCP_HTTP_DELEGATION: false,
      KANBOARD_MCP_HTTP_DELEGATE_USERS: ["lotse-svc"],
      KANBOARD_MCP_HTTP_DELEGATION_CACHE_SECONDS: 60,
    });

    expect(calls).toHaveLength(1);
    expect(String(calls[0]?.[0])).toContain("KANBOARD_MCP_HTTP_DELEGATE_USERS is set but KANBOARD_MCP_HTTP_DELEGATION is not");
  });

  it("says nothing when delegation is off and nobody is listed", () => {
    expect(
      warnings({
        KANBOARD_MCP_HTTP_DELEGATION: false,
        KANBOARD_MCP_HTTP_DELEGATE_USERS: [],
        KANBOARD_MCP_HTTP_DELEGATION_CACHE_SECONDS: 60,
      }),
    ).toEqual([]);
  });
});
