/**
 * Tests for what a person may see in delegated mode (design sections 3 and 4,
 * specs S28, S29, S34, S35): the lookup against Kanboard
 * (`lookupVisibleProjects`), the check of the service account, and the cache
 * (`VisibilityCache`, `visibilityKey`).
 *
 * Kanboard is a stub of `ApiClient.batch` here; the end-to-end behaviour
 * against the fake Kanboard with ACL is in `delegation.http.test.ts`.
 */

import { describe, it, expect, vi } from "vitest";
import {
  MAX_VISIBILITY_ENTRIES,
  MAX_VISIBILITY_TTL_MS,
  ROLE_BATCH_SIZE,
  VisibilityCache,
  lookupVisibleProjects,
  processVisibilityCache,
  visibilityKey,
  type BatchClient,
  type VisibilityStore,
} from "../../../src/delegation/visibility.js";
import {
  NO_VISIBLE_PROJECT_MESSAGE,
  SELF_DELEGATION_MESSAGE,
  SERVICE_ACCOUNT_REFUSED_MESSAGE,
} from "../../../src/delegation/errors.js";
import { toToolErrorResult } from "../../../src/shared/errors.js";
import type { BatchCall, BatchResult } from "../../../src/shared/types.js";

const PERSON = 4711;
const DELEGATES = ["lotse-svc"];

const SERVICE_ME = { id: "90", username: "lotse-svc", name: "Lotse", role: "app-user", is_active: "1" };

type Answer = (call: BatchCall) => unknown;

/** An item answered with a JSON-RPC error instead of a result. */
class ItemError {
  public constructor(
    public readonly code: number,
    public readonly message: string,
  ) {}
}

/** A missing item: the batch response has no entry for the call. */
const MISSING = Symbol("missing");

interface Stub extends BatchClient {
  batches: BatchCall[][];
}

function stub(answer: Answer): Stub {
  const batches: BatchCall[][] = [];
  return {
    batches,
    batch: (calls) => {
      batches.push(calls);
      const results = calls.flatMap((call): BatchResult<unknown>[] => {
        const value = answer(call);
        if (value === MISSING) {
          return [{ ok: false, index: call.id, error: { code: -32700, message: `No response for call id ${String(call.id)}` } }];
        }
        if (value instanceof ItemError) {
          return [{ ok: false, index: call.id, error: { code: value.code, message: value.message } }];
        }
        return [{ ok: true, index: call.id, result: value }];
      });
      return Promise.resolve(results);
    },
  };
}

/** A Kanboard in which the service account is in `roles`' projects and the person has those roles. */
function kanboard(roles: Record<number, unknown>, me: unknown = SERVICE_ME): Stub {
  return stub((call) => {
    if (call.method === "getMe") return me;
    if (call.method === "getMyProjects") return Object.keys(roles).map((id) => ({ id, name: `P${id}` }));
    if (call.method === "getProjectUserRole") {
      const params = call.params as { project_id: number; user_id: number };
      return params.user_id === PERSON ? roles[params.project_id] : "";
    }
    return new ItemError(-32601, "Method not found");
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

// ---------------------------------------------------------------------------
// lookupVisibleProjects
// ---------------------------------------------------------------------------

describe("lookupVisibleProjects", () => {
  it("asks who the account is and for its projects in one batch, then for the person's role in each: two round trips", async () => {
    const api = kanboard({ 1: "project-viewer", 2: "", 3: "project-manager", 4: "" });

    const visible = await lookupVisibleProjects(api, PERSON, DELEGATES);

    expect([...visible].sort()).toEqual([1, 3]);
    expect(api.batches).toHaveLength(2);
    expect(api.batches[0]?.map((c) => c.method)).toEqual(["getMe", "getMyProjects"]);
    expect(api.batches[1]?.map((c) => [c.method, c.params])).toEqual([
      ["getProjectUserRole", { project_id: 1, user_id: PERSON }],
      ["getProjectUserRole", { project_id: 2, user_id: PERSON }],
      ["getProjectUserRole", { project_id: 3, user_id: PERSON }],
      ["getProjectUserRole", { project_id: 4, user_id: PERSON }],
    ]);
  });

  it("counts any role that is not empty, also a custom one and a role through a group", async () => {
    const api = kanboard({ 1: "project-member", 2: "reviewer", 3: " ", 4: "" });

    expect([...(await lookupVisibleProjects(api, PERSON, DELEGATES))].sort()).toEqual([1, 2, 3]);
  });

  it("is empty, after one round trip, when the service account has no project", async () => {
    const api = kanboard({});

    expect((await lookupVisibleProjects(api, PERSON, DELEGATES)).size).toBe(0);
    expect(api.batches).toHaveLength(1);
  });

  it("is empty for an id Kanboard does not know: every role is empty", async () => {
    const api = kanboard({ 1: "project-viewer", 2: "project-viewer" });

    expect((await lookupVisibleProjects(api, 999_999, DELEGATES)).size).toBe(0);
  });

  it(`asks for at most ${String(ROLE_BATCH_SIZE)} roles per batch`, async () => {
    const roles: Record<number, string> = {};
    for (let id = 1; id <= 1201; id++) roles[id] = id % 2 === 0 ? "project-viewer" : "";
    const api = kanboard(roles);

    const visible = await lookupVisibleProjects(api, PERSON, DELEGATES);

    expect(ROLE_BATCH_SIZE).toBe(500);
    expect(api.batches.map((b) => b.length)).toEqual([2, 500, 500, 201]);
    expect(visible.size).toBe(600);
    expect(visible.has(1200)).toBe(true);
    expect(visible.has(1201)).toBe(false);
  });

  it("asks for each project once when Kanboard lists one twice", async () => {
    const api = stub((call) => {
      if (call.method === "getMe") return SERVICE_ME;
      if (call.method === "getMyProjects") return [{ id: "7" }, { id: 7 }, { id: "8" }];
      return "project-viewer";
    });

    expect([...(await lookupVisibleProjects(api, PERSON, DELEGATES))].sort()).toEqual([7, 8]);
    expect(api.batches[1]).toHaveLength(2);
  });

  describe("the service account, from Kanboard's own getMe answer", () => {
    it.each([
      ["is_active 1", { ...SERVICE_ME, is_active: 1 }],
      ['is_active "1"', { ...SERVICE_ME, is_active: "1" }],
      ["is_active true", { ...SERVICE_ME, is_active: true }],
    ])("is accepted with %s", async (_name, me) => {
      const api = kanboard({ 1: "project-viewer" }, me);

      expect((await lookupVisibleProjects(api, PERSON, DELEGATES)).size).toBe(1);
    });

    it.each([
      ["a username that is not listed", { ...SERVICE_ME, username: "someone-else" }],
      ["a username in another case", { ...SERVICE_ME, username: "Lotse-Svc" }],
      ["a username with a space around it", { ...SERVICE_ME, username: "lotse-svc " }],
      ["no username", { id: "90", role: "app-user", is_active: "1" }],
      ["a username that is not a string", { ...SERVICE_ME, username: 7 }],
      ["the role app-manager", { ...SERVICE_ME, role: "app-manager" }],
      ["the role app-admin", { ...SERVICE_ME, role: "app-admin" }],
      ["a role in another case", { ...SERVICE_ME, role: "APP-USER" }],
      ["an empty role", { ...SERVICE_ME, role: "" }],
      ["a role that is null", { ...SERVICE_ME, role: null }],
      ["NO role field (the shared user schema would default it to app-user)", { id: "90", username: "lotse-svc", is_active: "1" }],
      ['is_active "0"', { ...SERVICE_ME, is_active: "0" }],
      ["is_active 0", { ...SERVICE_ME, is_active: 0 }],
      ["is_active false", { ...SERVICE_ME, is_active: false }],
      ["no is_active field", { id: "90", username: "lotse-svc", role: "app-user" }],
      ['is_active "true"', { ...SERVICE_ME, is_active: "true" }],
      ["is_active 2", { ...SERVICE_ME, is_active: 2 }],
      ["an answer that is null", null],
      ["an answer that is false", false],
      ["an answer that is a list", [SERVICE_ME]],
    ])("is refused with %s: FORBIDDEN, and no role is asked for", async (_name, me) => {
      const api = kanboard({ 1: "project-viewer" }, me);

      const err = await rejection(lookupVisibleProjects(api, PERSON, DELEGATES));

      expect(textOf(err)).toBe(`FORBIDDEN: ${SERVICE_ACCOUNT_REFUSED_MESSAGE}`);
      expect(api.batches).toHaveLength(1);
    });

    it.each([
      ["no id", { username: "lotse-svc", role: "app-user", is_active: "1" }],
      ["an id that is not a positive integer", { ...SERVICE_ME, id: "0" }],
      ["an id that is not a number", { ...SERVICE_ME, id: "ninety" }],
      ["an id that is a decimal", { ...SERVICE_ME, id: 90.5 }],
    ])("is refused with %s: who the account is cannot be told", async (_name, me) => {
      const api = kanboard({ 1: "project-viewer" }, me);

      expect(textOf(await rejection(lookupVisibleProjects(api, PERSON, DELEGATES)))).toBe(
        `FORBIDDEN: ${SERVICE_ACCOUNT_REFUSED_MESSAGE}`,
      );
      expect(api.batches).toHaveLength(1);
    });

    it.each([
      ["a string", "90"],
      ["a number", 90],
    ])("may not ask on behalf of itself (its id as %s): that would be its own, unfiltered view", async (_name, id) => {
      const warn = vi.fn();
      const api = kanboard({ 1: "project-viewer", 2: "project-viewer" }, { ...SERVICE_ME, id });

      const err = await rejection(lookupVisibleProjects(api, 90, DELEGATES, { warn }));

      expect(textOf(err)).toBe(`FORBIDDEN: ${SELF_DELEGATION_MESSAGE}`);
      expect(SELF_DELEGATION_MESSAGE).toBe("a service account cannot send requests on behalf of itself.");
      expect(api.batches).toHaveLength(1);
      expect(warn.mock.calls[0]?.[0]).toEqual({ reason: "on_behalf_of_itself", on_behalf_of: 90 });
    });

    it("logs why, with a reason code and without the answer", async () => {
      const warn = vi.fn();
      const api = kanboard({ 1: "project-viewer" }, { ...SERVICE_ME, role: "app-admin", api_access_token: "leak-me-not" });

      await rejection(lookupVisibleProjects(api, PERSON, DELEGATES, { warn }));

      expect(warn).toHaveBeenCalledOnce();
      expect(warn.mock.calls[0]?.[0]).toEqual({ reason: "role_not_app_user", on_behalf_of: PERSON });
      expect(JSON.stringify(warn.mock.calls)).not.toContain("leak-me-not");
    });
  });

  describe("fails closed (S34)", () => {
    it.each([
      ["null", null],
      ["false", false],
      ["true", true],
      ["a number", 1],
      ["a list", ["project-viewer"]],
      ["an object", { role: "project-viewer" }],
    ])("when a role answer is %s instead of a string", async (_name, role) => {
      const api = kanboard({ 1: "project-viewer", 2: role });

      const err = await rejection(lookupVisibleProjects(api, PERSON, DELEGATES));

      expect(textOf(err)).toMatch(/^UPSTREAM_ERROR \[getProjectUserRole\]: /);
    });

    it("when the answer for one project is missing in the batch", async () => {
      const api = stub((call) => {
        if (call.method === "getMe") return SERVICE_ME;
        if (call.method === "getMyProjects") return [{ id: 1 }, { id: 2 }];
        return (call.params as { project_id: number }).project_id === 2 ? MISSING : "project-viewer";
      });

      expect(textOf(await rejection(lookupVisibleProjects(api, PERSON, DELEGATES)))).toMatch(
        /^UPSTREAM_ERROR \[getProjectUserRole\]: /,
      );
    });

    it.each([
      ["an internal error", new ItemError(-32603, "Internal error"), /^UPSTREAM_ERROR \[getProjectUserRole\]: /],
      ["a refusal (the account left the project meanwhile)", new ItemError(403, "Forbidden"), /^UPSTREAM_ERROR \[getProjectUserRole\]: /],
      ["wrong credentials", new ItemError(401, "Unauthorized"), /^AUTH_FAILED \[getProjectUserRole\]: /],
    ])("when one role call is answered with %s", async (_name, error, expected) => {
      const api = stub((call) => {
        if (call.method === "getMe") return SERVICE_ME;
        if (call.method === "getMyProjects") return [{ id: 1 }, { id: 2 }];
        return (call.params as { project_id: number }).project_id === 2 ? error : "project-viewer";
      });

      expect(textOf(await rejection(lookupVisibleProjects(api, PERSON, DELEGATES)))).toMatch(expected);
    });

    it.each([
      ["getMe is answered with an error", "getMe", new ItemError(-32603, "Internal error"), /^UPSTREAM_ERROR \[getMe\]: /],
      ["getMe is missing", "getMe", MISSING, /^UPSTREAM_ERROR \[getMe\]: /],
      ["getMyProjects is answered with an error", "getMyProjects", new ItemError(-32603, "Internal error"), /^UPSTREAM_ERROR \[getMyProjects\]: /],
      ["getMyProjects is false", "getMyProjects", false, /^UPSTREAM_ERROR \[getMyProjects\]: /],
      ["getMyProjects is an object", "getMyProjects", { 1: "P1" }, /^UPSTREAM_ERROR \[getMyProjects\]: /],
      ["a project has no id", "getMyProjects", [{ id: 1 }, { name: "nameless" }], /^UPSTREAM_ERROR \[getMyProjects\]: /],
      ["a project id is not a positive integer", "getMyProjects", [{ id: "1.5" }], /^UPSTREAM_ERROR \[getMyProjects\]: /],
      ["a project id is zero", "getMyProjects", [{ id: 0 }], /^UPSTREAM_ERROR \[getMyProjects\]: /],
      ["a project is not an object", "getMyProjects", [7], /^UPSTREAM_ERROR \[getMyProjects\]: /],
    ])("when %s", async (_name, method, value, expected) => {
      const api = stub((call) => {
        if (call.method === method) return value;
        if (call.method === "getMe") return SERVICE_ME;
        if (call.method === "getMyProjects") return [{ id: 1 }];
        return "project-viewer";
      });

      expect(textOf(await rejection(lookupVisibleProjects(api, PERSON, DELEGATES)))).toMatch(expected);
      expect(api.batches).toHaveLength(1);
    });

    it("when the batch itself fails: the error is passed on unchanged", async () => {
      const failure = new Error("boom");
      const api: BatchClient = { batch: () => Promise.reject(failure) };

      expect(await rejection(lookupVisibleProjects(api, PERSON, DELEGATES))).toBe(failure);
    });
  });
});

// ---------------------------------------------------------------------------
// visibilityKey
// ---------------------------------------------------------------------------

describe("visibilityKey", () => {
  const key = visibilityKey({ username: "lotse-svc", apiToken: "token-one-0123456789" }, PERSON);

  it("is stable for the same credentials and person, within this process", () => {
    expect(visibilityKey({ username: "lotse-svc", apiToken: "token-one-0123456789" }, PERSON)).toBe(key);
  });

  it("is an HMAC-SHA256 and the person id: neither the username nor the token is in it", () => {
    expect(key).toMatch(/^[0-9a-f]{64}:4711$/);
    expect(key).not.toContain("lotse-svc");
    expect(key).not.toContain("token-one");
  });

  it.each([
    ["another token for the same username", { username: "lotse-svc", apiToken: "token-two-0123456789" }, PERSON],
    ["another username with the same token", { username: "other-svc", apiToken: "token-one-0123456789" }, PERSON],
    ["another person", { username: "lotse-svc", apiToken: "token-one-0123456789" }, PERSON + 1],
    ["a colon moved from the token to the username", { username: "lotse-svc:token-one", apiToken: "0123456789" }, PERSON],
    ["a character moved from the username to the token", { username: "lotse-sv", apiToken: "ctoken-one-0123456789" }, PERSON],
  ])("differs for %s", (_name, credentials, person) => {
    expect(visibilityKey(credentials, person)).not.toBe(key);
  });
});

// ---------------------------------------------------------------------------
// VisibilityCache
// ---------------------------------------------------------------------------

/** A clock the test moves by hand. */
function clock(start = 1_000): { now: () => number; advance: (ms: number) => void; set: (ms: number) => void } {
  let time = start;
  return {
    now: () => time,
    advance: (ms) => {
      time += ms;
    },
    set: (ms) => {
      time = ms;
    },
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (err: unknown) => void } {
  let resolve: (value: T) => void = () => undefined;
  let reject: (err: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const TTL = 60_000;

describe("VisibilityCache", () => {
  it("looks up on a miss and answers from the store until the entry expires", async () => {
    const time = clock();
    const cache = new VisibilityCache({ now: time.now });
    const lookup = vi.fn(() => Promise.resolve(new Set([1, 2])));

    expect([...(await cache.resolve("k", TTL, lookup))]).toEqual([1, 2]);
    time.advance(TTL - 1);
    expect([...(await cache.resolve("k", TTL, lookup))]).toEqual([1, 2]);
    expect(lookup).toHaveBeenCalledOnce();

    time.advance(1);
    await cache.resolve("k", TTL, lookup);
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it("counts the lifetime from the start of the lookup, not from its end", async () => {
    const time = clock();
    const cache = new VisibilityCache({ now: time.now });
    const pending = deferred<Set<number>>();
    const lookup = vi.fn(() => pending.promise);

    const first = cache.resolve("k", TTL, lookup);
    time.advance(10_000);
    pending.resolve(new Set([1]));
    await first;

    time.advance(TTL - 10_000 - 1);
    await cache.resolve("k", TTL, lookup);
    expect(lookup).toHaveBeenCalledOnce();
    time.advance(1);
    await cache.resolve("k", TTL, () => Promise.resolve(new Set([1])));
    expect(lookup).toHaveBeenCalledOnce();
    expect(cache.size).toBe(1);
  });

  it("stores an empty set like any other answer", async () => {
    const cache = new VisibilityCache({ now: clock().now });
    const lookup = vi.fn(() => Promise.resolve(new Set<number>()));

    expect((await cache.resolve("k", TTL, lookup)).size).toBe(0);
    expect((await cache.resolve("k", TTL, lookup)).size).toBe(0);
    expect(lookup).toHaveBeenCalledOnce();
  });

  it("stores nothing with a lifetime of 0, and shares nothing", async () => {
    const store: VisibilityStore = new Map();
    const cache = new VisibilityCache({ now: clock().now, store });
    const pending = [deferred<Set<number>>(), deferred<Set<number>>()];
    let calls = 0;
    const lookup = vi.fn(() => pending[calls++]?.promise ?? Promise.reject(new Error("unexpected lookup")));

    const first = cache.resolve("k", 0, lookup);
    const second = cache.resolve("k", 0, lookup);
    expect(lookup).toHaveBeenCalledTimes(2);
    pending[0]?.resolve(new Set([1]));
    pending[1]?.resolve(new Set([2]));

    expect([...(await first)]).toEqual([1]);
    expect([...(await second)]).toEqual([2]);
    expect(store.size).toBe(0);
  });

  it(`never keeps an entry longer than ${String(MAX_VISIBILITY_TTL_MS / 1000)} seconds, whatever lifetime is asked for`, async () => {
    const time = clock();
    const cache = new VisibilityCache({ now: time.now });
    const lookup = vi.fn(() => Promise.resolve(new Set([1])));

    await cache.resolve("k", 3_600_000, lookup);
    time.advance(MAX_VISIBILITY_TTL_MS);
    await cache.resolve("k", 3_600_000, lookup);

    expect(MAX_VISIBILITY_TTL_MS).toBe(60_000);
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it("does not store a failed lookup: the next call looks up again", async () => {
    const store: VisibilityStore = new Map();
    const cache = new VisibilityCache({ now: clock().now, store });
    const failure = new Error("Kanboard is down");
    const lookup = vi
      .fn<() => Promise<Set<number>>>()
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce(new Set([5]));

    expect(await rejection(cache.resolve("k", TTL, lookup))).toBe(failure);
    expect(store.size).toBe(0);
    expect([...(await cache.resolve("k", TTL, lookup))]).toEqual([5]);
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it("shares one lookup between identical requests that arrive while it runs", async () => {
    const cache = new VisibilityCache({ now: clock().now });
    const pending = deferred<Set<number>>();
    const lookup = vi.fn(() => pending.promise);

    const answers = [cache.resolve("k", TTL, lookup), cache.resolve("k", TTL, lookup), cache.resolve("k", TTL, lookup)];
    pending.resolve(new Set([9]));

    expect((await Promise.all(answers)).map((set) => [...set])).toEqual([[9], [9], [9]]);
    expect(lookup).toHaveBeenCalledOnce();
  });

  it("fails every request that shares a lookup when Kanboard fails it", async () => {
    const cache = new VisibilityCache({ now: clock().now });
    const pending = deferred<Set<number>>();
    const lookup = vi.fn(() => pending.promise);
    const failure = new Error("Kanboard is down");

    const answers = [rejection(cache.resolve("k", TTL, lookup)), rejection(cache.resolve("k", TTL, lookup))];
    pending.reject(failure);

    expect(await Promise.all(answers)).toEqual([failure, failure]);
    expect(lookup).toHaveBeenCalledOnce();
  });

  it("looks up again for a request whose shared lookup died with the request that started it", async () => {
    const cache = new VisibilityCache({ now: clock().now });
    const owner = new AbortController();
    const ownerLookup = deferred<Set<number>>();
    const sharerLookup = vi.fn(() => Promise.resolve(new Set([3])));

    const first = rejection(cache.resolve("k", TTL, () => ownerLookup.promise, owner.signal));
    const second = cache.resolve("k", TTL, sharerLookup, new AbortController().signal);
    owner.abort();
    ownerLookup.reject(new Error("Request cancelled"));

    expect(await first).toBeInstanceOf(Error);
    expect([...(await second)]).toEqual([3]);
    expect(sharerLookup).toHaveBeenCalledOnce();
  });

  it("never shares between different keys, also while both lookups run", async () => {
    const cache = new VisibilityCache({ now: clock().now });
    const a = deferred<Set<number>>();
    const b = deferred<Set<number>>();

    const forA = cache.resolve("a", TTL, () => a.promise);
    const forB = cache.resolve("b", TTL, () => b.promise);
    b.resolve(new Set([2]));
    a.resolve(new Set([1]));

    expect([...(await forB)]).toEqual([2]);
    expect([...(await forA)]).toEqual([1]);
    expect([...(await cache.resolve("a", TTL, () => Promise.reject(new Error("unexpected"))))]).toEqual([1]);
    expect([...(await cache.resolve("b", TTL, () => Promise.reject(new Error("unexpected"))))]).toEqual([2]);
  });

  it("holds at most its limit of entries and drops the oldest", async () => {
    const store: VisibilityStore = new Map();
    const cache = new VisibilityCache({ now: clock().now, store, maxEntries: 3 });
    for (const key of ["a", "b", "c", "d"]) await cache.resolve(key, TTL, () => Promise.resolve(new Set([1])));

    expect([...store.keys()]).toEqual(["b", "c", "d"]);
    expect(MAX_VISIBILITY_ENTRIES).toBe(10_000);
    expect(processVisibilityCache).toBeInstanceOf(VisibilityCache);
  });

  it("keeps ids and times only in the store it was given", async () => {
    const store: VisibilityStore = new Map();
    const time = clock(5_000);
    const cache = new VisibilityCache({ now: time.now, store });

    await cache.resolve("k", 30_000, () => Promise.resolve(new Set([4, 2])));

    expect([...store.entries()]).toEqual([["k", { projects: new Set([4, 2]), storedAt: 5_000, expiresAt: 35_000 }]]);
  });

  it("does not hand out the set the lookup returned: a later change of it changes nothing", async () => {
    const cache = new VisibilityCache({ now: clock().now });
    const mine = new Set([1]);

    await cache.resolve("k", TTL, () => Promise.resolve(mine));
    mine.add(2);

    expect([...(await cache.resolve("k", TTL, () => Promise.reject(new Error("unexpected"))))]).toEqual([1]);
  });

  // Review finding F7: the type says ReadonlySet, the object must not be the stored one either.
  it("hands out a copy every time: changing a returned set changes no later answer", async () => {
    const store: VisibilityStore = new Map();
    const cache = new VisibilityCache({ now: clock().now, store });
    const never = (): Promise<Set<number>> => Promise.reject(new Error("unexpected"));

    // The answer of the lookup that filled the entry ...
    const first = (await cache.resolve("k", TTL, () => Promise.resolve(new Set([1])))) as Set<number>;
    first.add(2);
    first.delete(1);
    // ... and an answer from the store.
    const second = (await cache.resolve("k", TTL, never)) as Set<number>;
    expect([...second]).toEqual([1]);
    second.add(3);
    second.clear();

    expect([...(await cache.resolve("k", TTL, never))]).toEqual([1]);
    expect([...(store.get("k")?.projects ?? [])]).toEqual([1]);
    expect(second).not.toBe(first);
  });

  it("hands each request that shared one lookup a set of its own", async () => {
    const cache = new VisibilityCache({ now: clock().now });
    const pending = deferred<Set<number>>();
    const never = (): Promise<Set<number>> => Promise.reject(new Error("unexpected"));

    const answers = [cache.resolve("k", TTL, () => pending.promise), cache.resolve("k", TTL, never), cache.resolve("k", TTL, never)];
    pending.resolve(new Set([9]));
    const [a, b, c] = (await Promise.all(answers)) as Set<number>[];
    a?.add(1);
    b?.clear();

    expect([...(c ?? [])]).toEqual([9]);
    expect(new Set([a, b, c]).size).toBe(3);
    expect([...(await cache.resolve("k", TTL, never))]).toEqual([9]);
  });

  it("hands out the lookup's own answer when nothing is stored (lifetime 0)", async () => {
    const cache = new VisibilityCache({ now: clock().now });
    const mine = new Set([1]);

    expect(await cache.resolve("k", 0, () => Promise.resolve(mine))).toBe(mine);
    expect(cache.size).toBe(0);
  });

  it("treats an entry from the future as expired (a clock that went back)", async () => {
    const time = clock(100_000);
    const cache = new VisibilityCache({ now: time.now });
    const lookup = vi.fn(() => Promise.resolve(new Set([1])));

    await cache.resolve("k", TTL, lookup);
    time.set(50_000);
    await cache.resolve("k", TTL, lookup);

    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it("answers NO_VISIBLE_PROJECT nowhere itself: an empty set is the caller's to refuse", () => {
    expect(NO_VISIBLE_PROJECT_MESSAGE).toBe("the delegated user has no access to any project available to this server.");
  });
});
