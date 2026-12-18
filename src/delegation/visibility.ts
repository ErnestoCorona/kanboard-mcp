/**
 * What a person may see in delegated mode (design sections 3 and 4, specs
 * S28, S29, S34, S35):
 *
 *   visible = projects(service account) ∩ { p : getProjectUserRole(p, person) ≠ "" }
 *
 * {@link lookupVisibleProjects} asks Kanboard, with the service account's own
 * credentials: one JSON-RPC batch `[getMe, getMyProjects]`, then one batch with
 * `getProjectUserRole(p, person)` per project of the service account (at most
 * {@link ROLE_BATCH_SIZE} per batch). Two round trips for up to 500 projects.
 *
 * It fails closed. An answer that is not what Kanboard documents, a missing
 * batch item, an error or a timeout fails the lookup; nothing is assumed and
 * nothing falls back to the service account's own view. The service account
 * is checked against Kanboard's own `getMe` answer with a schema of its own:
 * every field is required, nothing has a default.
 *
 * {@link VisibilityCache} remembers an answer for at most
 * {@link MAX_VISIBILITY_TTL_MS}. An entry is reachable only with the same
 * credentials and the same person ({@link visibilityKey}), holds project ids
 * and two times, and never a tool result. A failed lookup is not stored. What
 * it remembers is never handed out: every answer is a copy.
 */

import { createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import { AuthError, KanboardApiError } from "../shared/errors.js";
import type { BatchCall, BatchResult } from "../shared/types.js";
import { selfDelegation, serviceAccountRefused } from "./errors.js";

// ---------------------------------------------------------------------------
// Lookup
// ---------------------------------------------------------------------------

/** The part of `ApiClient` the lookup needs. */
export interface BatchClient {
  batch(calls: BatchCall[]): Promise<BatchResult<unknown>[]>;
}

/** The part of a logger the lookup needs. */
export interface WarnLogger {
  warn(fields: Record<string, unknown>, message: string): void;
}

/** Most `getProjectUserRole` calls in one JSON-RPC batch. */
export const ROLE_BATCH_SIZE = 500;

/** Application role a service account must have: Kanboard's ordinary "User". */
const SERVICE_ACCOUNT_ROLE = "app-user";

/**
 * Kanboard's `getMe` answer, as far as delegation relies on it. Strict on
 * purpose: `role` and `is_active` are required (the shared `UserSchema`
 * defaults a missing role to `app-user`, which would wave an unknown account
 * through), and `is_active` must be one of the ways Kanboard writes "yes".
 */
const ServiceAccountSchema = z.object({
  id: z.union([z.number().int().positive(), z.string().regex(/^[1-9][0-9]*$/).transform(Number)]),
  username: z.string(),
  role: z.string(),
  is_active: z.union([z.literal(1), z.literal("1"), z.literal(true)]),
});

/** Why a service account is refused; logged, never shown to the caller. */
export type ServiceAccountRefusal =
  | "getme_malformed"
  | "username_not_listed"
  | "inactive"
  | "role_missing"
  | "role_not_app_user"
  | "on_behalf_of_itself";

/**
 * Check Kanboard's `getMe` answer: the username exactly one of `delegateUsers`,
 * active, the application role exactly `app-user`, and not the person the
 * request is made for.
 *
 * The role matters because Kanboard filters comments by the CALLER's
 * application role: a manager or administrator service account would show
 * restricted comments to ordinary people. And an account that asked on behalf
 * of itself would get everything it sees, which is what the header exists to
 * prevent.
 *
 * @returns `null` when the account may delegate for `personId`, otherwise the reason.
 */
export function serviceAccountProblem(
  me: unknown,
  delegateUsers: readonly string[],
  personId: number,
): ServiceAccountRefusal | null {
  const parsed = ServiceAccountSchema.safeParse(me);
  if (!parsed.success) {
    if (me === null || typeof me !== "object" || Array.isArray(me)) return "getme_malformed";
    const failed = new Set(parsed.error.issues.map((issue) => issue.path[0]));
    if (failed.has("id") || failed.has("username")) return "getme_malformed";
    if (failed.has("role")) return "role_missing";
    return "inactive";
  }
  if (!delegateUsers.includes(parsed.data.username)) return "username_not_listed";
  if (parsed.data.role !== SERVICE_ACCOUNT_ROLE) return "role_not_app_user";
  if (parsed.data.id === personId) return "on_behalf_of_itself";
  return null;
}

/** Ids of the projects in a `getMyProjects` answer; any item without a usable id fails. */
function serviceProjectIds(raw: unknown): number[] {
  if (!Array.isArray(raw)) {
    throw new KanboardApiError("getMyProjects", "getMyProjects: expected a list of projects");
  }
  const ids = new Set<number>();
  for (const item of raw as unknown[]) {
    const value: unknown =
      typeof item === "object" && item !== null ? (item as Record<string, unknown>)["id"] : undefined;
    const id = typeof value === "number" ? value : typeof value === "string" && /^[0-9]+$/.test(value) ? Number(value) : NaN;
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new KanboardApiError("getMyProjects", "getMyProjects: a project without a positive integer id");
    }
    ids.add(id);
  }
  return [...ids];
}

interface Read {
  method: string;
  params: object;
}

/**
 * Send `reads` as one batch and return their results in order. Every item
 * must be answered with a result: an error item, a missing one or a response
 * of another length fails the whole batch.
 */
async function readAll(api: BatchClient, reads: readonly Read[]): Promise<unknown[]> {
  const calls = reads.map((read, index): BatchCall => ({ method: read.method, params: read.params, id: index + 1 }));
  let answers: BatchResult<unknown>[];
  try {
    answers = await api.batch(calls);
  } catch (err) {
    throw membershipFailure(calls[0]?.method ?? "batch", err);
  }
  return calls.map((call) => {
    const answer = answers.find((candidate) => candidate.index === call.id);
    if (answer === undefined) {
      throw new KanboardApiError(call.method, `${call.method}: no answer in the batch response`);
    }
    if (!answer.ok) {
      if (answer.error.code === 401) throw new AuthError(call.method, answer.error.message, { code: 401 });
      if (answer.error.code === 403) throw refusedMeanwhile(call.method);
      throw new KanboardApiError(call.method, answer.error.message, { code: answer.error.code });
    }
    return answer.result;
  });
}

/**
 * Kanboard refused a call of the lookup. Wrong credentials are refused with
 * 401, so a 403 here means the service account lost a project between the two
 * batches: the membership is unknown, which is an upstream failure and not a
 * statement about the caller's rights.
 */
function refusedMeanwhile(method: string): KanboardApiError {
  return new KanboardApiError(
    method,
    `${method}: Kanboard refused the call, the project membership could not be determined`,
  );
}

function membershipFailure(method: string, err: unknown): unknown {
  return AuthError.is(err) && err.code === 403 ? refusedMeanwhile(method) : err;
}

/**
 * Ask Kanboard which projects of the service account `personId` has a role in
 * (directly or through a group).
 *
 * @param api           - Client carrying the service account's credentials.
 * @param personId      - Kanboard user id of the person the request is for.
 * @param delegateUsers - Usernames that may delegate (`KANBOARD_MCP_HTTP_DELEGATE_USERS`).
 * @param logger        - Told why a service account was refused.
 * @returns The visible project ids; empty for an id Kanboard does not know and
 *   for a person without a common project (the two cannot be told apart).
 * @throws {DelegationError} `FORBIDDEN` when the account may not delegate, or asks on behalf of itself.
 * @throws {AuthError} `AUTH_FAILED` when Kanboard refuses the credentials.
 * @throws {KanboardApiError} when the membership cannot be determined.
 */
export async function lookupVisibleProjects(
  api: BatchClient,
  personId: number,
  delegateUsers: readonly string[],
  logger?: WarnLogger,
): Promise<Set<number>> {
  const [me, projects] = await readAll(api, [
    { method: "getMe", params: {} },
    { method: "getMyProjects", params: {} },
  ]);

  const problem = serviceAccountProblem(me, delegateUsers, personId);
  if (problem !== null) {
    logger?.warn(
      { reason: problem, on_behalf_of: personId },
      "delegated request refused: Kanboard does not confirm the account as a delegate for this user",
    );
    throw problem === "on_behalf_of_itself" ? selfDelegation() : serviceAccountRefused();
  }

  const projectIds = serviceProjectIds(projects);
  const visible = new Set<number>();
  for (let start = 0; start < projectIds.length; start += ROLE_BATCH_SIZE) {
    const chunk = projectIds.slice(start, start + ROLE_BATCH_SIZE);
    const roles = await readAll(
      api,
      chunk.map((projectId) => ({ method: "getProjectUserRole", params: { project_id: projectId, user_id: personId } })),
    );
    chunk.forEach((projectId, index) => {
      const role = roles[index];
      if (typeof role !== "string") {
        throw new KanboardApiError("getProjectUserRole", "getProjectUserRole: expected a role name or an empty string");
      }
      if (role !== "") visible.add(projectId);
    });
  }
  return visible;
}

// ---------------------------------------------------------------------------
// Cache key
// ---------------------------------------------------------------------------

/** Key of the HMAC below: random per process, never written anywhere. */
const PROCESS_KEY = randomBytes(32);

/**
 * Key of a cache entry: `HMAC-SHA256(process key, username NUL token)`, a colon
 * and the person id. An entry is found only with the same username, the same
 * token and the same person; the key reveals none of them. (A username and a
 * token never contain NUL: `parseBasicAuthorization` refuses control characters.)
 */
export function visibilityKey(credentials: { username: string; apiToken: string }, personId: number): string {
  const account = createHmac("sha256", PROCESS_KEY)
    .update(`${credentials.username}\u0000${credentials.apiToken}`, "utf8")
    .digest("hex");
  return `${account}:${String(personId)}`;
}

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------

/** One remembered answer: project ids, when the lookup started and when it stops counting. */
export interface VisibilityEntry {
  projects: ReadonlySet<number>;
  storedAt: number;
  expiresAt: number;
}

/** Where the entries live, by {@link visibilityKey}; insertion order is age. */
export type VisibilityStore = Map<string, VisibilityEntry>;

/** Longest lifetime of an entry (spec S35), whatever a caller asks for. */
export const MAX_VISIBILITY_TTL_MS = 60_000;

/** Most entries a cache holds; with one more, the oldest is dropped. */
export const MAX_VISIBILITY_ENTRIES = 10_000;

/** Options of {@link VisibilityCache}; tests pass their own clock and store. */
export interface VisibilityCacheOptions {
  /** Milliseconds on a clock that never goes back. Default: `performance.now`. */
  now?: () => number;
  /** Default: a new, empty map. */
  store?: VisibilityStore;
  /** Default: {@link MAX_VISIBILITY_ENTRIES}. */
  maxEntries?: number;
}

interface Flight {
  promise: Promise<ReadonlySet<number>>;
  /** Signal of the request that started the lookup. */
  signal: AbortSignal | undefined;
}

/**
 * Remembers which projects a person may see, per service account and person.
 *
 * @example
 * ```ts
 * const visible = await cache.resolve(visibilityKey(credentials, personId), 60_000, () =>
 *   lookupVisibleProjects(apiClient, personId, delegateUsers),
 * );
 * ```
 */
export class VisibilityCache {
  readonly #now: () => number;
  readonly #store: VisibilityStore;
  readonly #maxEntries: number;
  readonly #flights = new Map<string, Flight>();

  public constructor(opts: VisibilityCacheOptions = {}) {
    this.#now = opts.now ?? ((): number => performance.now());
    this.#store = opts.store ?? new Map<string, VisibilityEntry>();
    this.#maxEntries = opts.maxEntries ?? MAX_VISIBILITY_ENTRIES;
  }

  /** Number of entries held (expired ones included until they are next asked for). */
  public get size(): number {
    return this.#store.size;
  }

  /**
   * The visible projects for `key`: from the store while the entry is alive,
   * otherwise from `lookup`.
   *
   * - A lookup that succeeds is stored until `ttlMs` (at most
   *   {@link MAX_VISIBILITY_TTL_MS}) after it STARTED: what Kanboard said is
   *   never older than that when it is used.
   * - A lookup that fails is not stored; the next call looks up again.
   * - Identical requests that arrive while a lookup runs wait for that one
   *   instead of starting their own. When it fails because the request that
   *   started it was cancelled, a waiting request looks up for itself.
   * - `ttlMs` 0 (or less): nothing is stored and nothing is shared.
   * - Every answer that comes from a stored or shared lookup is a set of the
   *   caller's own: whoever changes it changes nothing for anyone else.
   *
   * @param signal - The signal of the calling request, if it has one.
   */
  public async resolve(
    key: string,
    ttlMs: number,
    lookup: () => Promise<ReadonlySet<number>>,
    signal?: AbortSignal,
  ): Promise<ReadonlySet<number>> {
    const lifetime = Math.min(ttlMs, MAX_VISIBILITY_TTL_MS);
    if (!(lifetime > 0)) return lookup();

    // A copy for each caller: the stored set is the cache's alone.
    for (;;) {
      const known = this.#alive(key);
      if (known !== undefined) return new Set(known);

      const flight = this.#flights.get(key);
      if (flight === undefined) return new Set(await this.#start(key, lifetime, lookup, signal));
      try {
        return new Set(await flight.promise);
      } catch (err) {
        // The lookup died with someone else's request: that says nothing about Kanboard.
        if (flight.signal?.aborted === true && signal?.aborted !== true) continue;
        throw err;
      }
    }
  }

  #alive(key: string): ReadonlySet<number> | undefined {
    const entry = this.#store.get(key);
    if (entry === undefined) return undefined;
    const now = this.#now();
    if (now >= entry.storedAt && now < entry.expiresAt) return entry.projects;
    this.#store.delete(key);
    return undefined;
  }

  #start(
    key: string,
    lifetime: number,
    lookup: () => Promise<ReadonlySet<number>>,
    signal: AbortSignal | undefined,
  ): Promise<ReadonlySet<number>> {
    const startedAt = this.#now();
    const promise = (async (): Promise<ReadonlySet<number>> => {
      // A copy: whoever holds the lookup's own set cannot change what is remembered.
      const projects: ReadonlySet<number> = new Set(await lookup());
      this.#put(key, { projects, storedAt: startedAt, expiresAt: startedAt + lifetime });
      return projects;
    })();
    const flight: Flight = { promise, signal };
    this.#flights.set(key, flight);
    // Registered first, so it runs before any request that waits for this lookup goes on.
    const forget = (): void => {
      if (this.#flights.get(key) === flight) this.#flights.delete(key);
    };
    promise.then(forget, forget);
    return promise;
  }

  #put(key: string, entry: VisibilityEntry): void {
    this.#store.delete(key);
    while (this.#store.size >= this.#maxEntries) {
      const oldest = this.#store.keys().next();
      if (oldest.done === true) break;
      this.#store.delete(oldest.value);
    }
    this.#store.set(key, entry);
  }
}

/** The cache of this process: the HTTP transport uses it unless it is given another. */
export const processVisibilityCache = new VisibilityCache();
