/**
 * Delegated mode (HTTP "on behalf of", spec S26-S47) — `src/delegation/index.ts`
 *
 * A service account listed by the operator asks on behalf of a person: its own
 * `Authorization: Basic` plus `X-Kanboard-On-Behalf-Of-User-Id: <kanboard user
 * id>`. The header can only NARROW. Everything is read with the service
 * account's credentials, and released only for
 *
 *   visible = projects(service account) ∩ projects the person has a role in
 *
 * Where each part lives:
 * - the header and the refusals before anything is read: `admit()` in
 *   `../transports/http-shared.ts`;
 * - `visible`, the check of the service account and the cache: `./visibility.ts`;
 * - the one place every tool reaches Kanboard through, deny by default:
 *   `./delegated-handler.ts`;
 * - `me` in a search: `./me-query.ts`;
 * - the fixed texts of every refusal: `./errors.ts`.
 *
 * {@link delegatedAccess} puts them together for one request.
 */

import type { Logger } from "pino";
import type { HandlerBundle } from "../handler/index.js";
import type { KanboardHandler } from "../handler/kanboard.js";
import { Resolvers } from "../handler/resolvers.js";
import { createDelegatedHandler } from "./delegated-handler.js";
import { noVisibleProject } from "./errors.js";
import {
  MAX_VISIBILITY_TTL_MS,
  lookupVisibleProjects,
  processVisibilityCache,
  visibilityKey,
  type VisibilityCache,
} from "./visibility.js";

export { DELEGATED_METHODS, createDelegatedHandler, type DelegatedMethod } from "./delegated-handler.js";
export { DelegationError } from "./errors.js";
export { assertNoMe, queryUsesMe } from "./me-query.js";
export {
  MAX_VISIBILITY_ENTRIES,
  MAX_VISIBILITY_TTL_MS,
  VisibilityCache,
  lookupVisibleProjects,
  processVisibilityCache,
  visibilityKey,
  type VisibilityCacheOptions,
  type VisibilityStore,
} from "./visibility.js";

/** How delegated mode is configured; present only when it is on. */
export interface DelegationOptions {
  /**
   * Kanboard usernames of the service accounts that may delegate, each written
   * exactly as Kanboard writes it. Only that spelling is a delegate; another
   * spelling of a listed name (case, accents, trailing blanks) is refused.
   * Never empty, never `jsonrpc`, no two names that differ only in that way.
   */
  users: readonly string[];
  /**
   * For how many seconds the projects a person may see are remembered: 0
   * (never) to 60. Default 60.
   */
  cacheSeconds?: number;
  /** Where they are remembered. Default: the cache of this process. Tests pass their own. */
  cache?: VisibilityCache;
}

/** What a delegated request gives its tools. */
export interface DelegatedAccess {
  /** The delegated handler: only read methods, each with its check. */
  handler: KanboardHandler;
  /** Resolvers over the delegated handler, never over the normal one. */
  resolvers: Resolvers;
  /** The person "me" stands for (`ToolDeps.actingUserId`). */
  actingUserId: number;
}

/**
 * Build what the tools of ONE delegated request work with.
 *
 * Nothing is asked of Kanboard here: the projects the person may see are
 * looked up by the first tool call that needs them (`initialize` and
 * `tools/list` make no Kanboard call), at most once per request, and from the
 * cache when the same service account asked for the same person within the
 * last `cacheSeconds`. A person without any visible project gets
 * `FORBIDDEN` on every call; so does an id Kanboard does not know.
 *
 * @param bundle      - The normal bundle of the request, with the service account's credentials.
 * @param credentials - Those credentials: they key the cache, together with the person.
 * @param personId    - Kanboard user id from `X-Kanboard-On-Behalf-Of-User-Id`.
 * @param signal      - The signal of the request, when it has one.
 */
export function delegatedAccess(args: {
  bundle: HandlerBundle;
  credentials: { username: string; apiToken: string };
  personId: number;
  delegation: DelegationOptions;
  logger: Logger;
  signal?: AbortSignal;
}): DelegatedAccess {
  const { bundle, credentials, personId, delegation, logger, signal } = args;
  const cache = delegation.cache ?? processVisibilityCache;
  const ttlMs = Math.min((delegation.cacheSeconds ?? MAX_VISIBILITY_TTL_MS / 1000) * 1000, MAX_VISIBILITY_TTL_MS);
  const key = visibilityKey(credentials, personId);

  const visible = async (): Promise<ReadonlySet<number>> => {
    const projects = await cache.resolve(
      key,
      ttlMs,
      () => lookupVisibleProjects(bundle.apiClient, personId, delegation.users, logger),
      signal,
    );
    if (projects.size === 0) throw noVisibleProject();
    return projects;
  };

  const handler = createDelegatedHandler({ inner: bundle.handler, personId, visible });
  return { handler, resolvers: new Resolvers({ handler, logger }), actingUserId: personId };
}
