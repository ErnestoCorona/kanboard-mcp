/**
 * Project context resolver for MCP tools.
 *
 * Implements the precedence chain defined in the spec (FR-02):
 *
 *   explicit project_id  >  explicit project_identifier  >  .kanboard.yaml  >  ConfigError
 *
 * Key design decisions:
 * - Project existence validation (S6, FR-30): after resolving the numeric project_id
 *   (from yaml or explicit arg), the resolver calls `getProjectById(projectId)` to
 *   confirm the project exists on the server. On NotFoundError it throws a ConfigError
 *   with a clear hint pointing at the source (yaml path or arg name). This validation
 *   is performed ONCE per (cwd, source, id) combination and the result is cached for
 *   the process lifetime — subsequent calls with the same key skip the round-trip.
 *   NOTE: config-load step (FR-02) does NOT make any network call (spec-compliant).
 *   The validation happens here, on the first tool call that consumes a project context.
 * - Identifier resolution: `getProjectByIdentifier` already throws NotFoundError when
 *   the identifier is unknown; that error is re-wrapped in ConfigError for consistency.
 *   Kanboard itself answers `false` for an identifier it does not know AND for a project
 *   the caller may not access; the handler reports that as NOT_FOUND "Project not found
 *   or not accessible." (ProjectUnavailableError, not a NotFoundError), and it is passed
 *   on unchanged: "does not exist" would claim more than Kanboard said.
 * - Caching: results are cached by resolved cwd string so repeated tool calls
 *   within the same process pay zero cost after the first resolution.
 * - Defaults: the optional fields of .kanboard.yaml are ids of the project that
 *   file is for, so they apply to that project only, however it was named.
 * - `localConfig: false` (HTTP transport, spec S12): no .kanboard.yaml is read,
 *   the process-wide cache is neither read nor written (it would be shared by
 *   callers with different credentials), the explicit project is validated on
 *   every call, and project_id or project_identifier is required.
 * - Project errors are `ProjectContextError` (a `ConfigError`): reason `missing`
 *   or `not_found`, so a tool result reports VALIDATION_ERROR / NOT_FOUND.
 */

import { resolveKanboardYaml } from "../config/kanboard-yaml.js";
import type { KanboardYamlConfig } from "../config/kanboard-yaml.js";
import { AuthError, ConfigError, NotFoundError, ProjectContextError } from "../shared/errors.js";
import type { KanboardHandler } from "../handler/kanboard.js";
import type { Project } from "../shared/types.js";
import { resolve } from "node:path";

// ---------------------------------------------------------------------------
// Public interfaces
// ---------------------------------------------------------------------------

/**
 * Resolved project context — returned by `resolveProjectContext`.
 *
 * `yamlPath` is null when no .kanboard.yaml was found (project was provided
 * via explicit arg) or it belongs to another project. `defaults` is empty then,
 * and when no optional yaml fields exist.
 */
export interface ResolvedProjectContext {
  projectId: number;
  /** Absolute path to the .kanboard.yaml used, or null when none was, or when it is for another project. */
  yamlPath: string | null;
  defaults: {
    swimlaneId?: number;
    columnId?: number;
    ownerId?: number;
    categoryId?: number;
  };
}

/**
 * Options for `resolveProjectContext`.
 */
export interface ProjectContextOptions {
  /** Explicit project_id passed in tool args — wins over yaml. */
  explicitProjectId?: number;
  /** Explicit project_identifier passed in tool args — wins over yaml. */
  explicitProjectIdentifier?: string;
  /** Working directory to walk up from. Defaults to process.cwd(). Ignored when `localConfig` is false. */
  cwd?: string;
  /**
   * Use the local `.kanboard.yaml` and the process-wide cache. Default `true`
   * (stdio). `false` (HTTP): explicit project_id / project_identifier only,
   * validated on every call, nothing cached.
   */
  localConfig?: boolean;
}

/** Message of the `missing` error when `localConfig` is false. */
const PROJECT_REQUIRED_MESSAGE =
  "Cannot resolve project context: project_id or project_identifier is required.";

// ---------------------------------------------------------------------------
// Module-level cache
// ---------------------------------------------------------------------------

/**
 * Process-lifetime cache keyed by resolved cwd.
 *
 * Maps the key `<resolvedCwd>|<source>|<id-or-identifier>` → resolved context promise.
 * Storing promises (not values) ensures concurrent callers with the same key
 * share a single in-flight resolution instead of launching duplicate requests.
 */
const _cache = new Map<string, Promise<ResolvedProjectContext>>();

/**
 * Clear the project context cache.
 *
 * **For testing only.** Call between tests to isolate state.
 * @internal
 */
export function _clearProjectContextCache(): void {
  _cache.clear();
}

/**
 * Cache a resolution under `key`, unless it fails for a reason that can pass:
 * Kanboard may answer the next time. A 401 cannot, and each try counts as a
 * failed login. Callers that come while it is in flight share it either way.
 */
function remember(key: string, promise: Promise<ResolvedProjectContext>): Promise<ResolvedProjectContext> {
  _cache.set(key, promise);
  void promise.catch((err: unknown) => {
    const refused = AuthError.is(err) && err.code === 401;
    if (!refused && _cache.get(key) === promise) _cache.delete(key);
  });
  return promise;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Build cache key from resolution inputs.
 */
function cacheKey(resolvedCwd: string, source: string, id: string | number): string {
  return `${resolvedCwd}|${source}|${String(id)}`;
}

/**
 * Extract the optional default fields from a KanboardYamlConfig (if available).
 */
function extractDefaults(yamlConfig: KanboardYamlConfig | null | undefined): ResolvedProjectContext["defaults"] {
  if (yamlConfig == null) return {};
  const defaults: ResolvedProjectContext["defaults"] = {};
  if (yamlConfig.default_swimlane_id !== undefined) defaults.swimlaneId = yamlConfig.default_swimlane_id;
  if (yamlConfig.default_column_id !== undefined) defaults.columnId = yamlConfig.default_column_id;
  if (yamlConfig.default_owner_id !== undefined) defaults.ownerId = yamlConfig.default_owner_id;
  if (yamlConfig.default_category_id !== undefined) defaults.categoryId = yamlConfig.default_category_id;
  return defaults;
}

/**
 * The context of a project named explicitly. The defaults of .kanboard.yaml are
 * ids of the project that file is for: they only apply when it is this one.
 */
function explicitContext(project: { id: number; identifier: string }, cwd: string): ResolvedProjectContext {
  const yaml = resolveKanboardYaml(cwd);
  const own =
    yaml !== null &&
    (yaml.config.project_id === project.id ||
      yaml.config.project_identifier?.toLowerCase() === project.identifier.toLowerCase());
  return own
    ? { projectId: project.id, yamlPath: yaml.path, defaults: extractDefaults(yaml.config) }
    : { projectId: project.id, yamlPath: null, defaults: {} };
}

/**
 * Validate that a project exists on the server via getProjectById.
 *
 * On success: resolves to the project.
 * On NotFoundError: wraps in ConfigError with a hint pointing at the source.
 *
 * @param handler    - KanboardHandler to call getProjectById.
 * @param projectId  - Numeric project id to validate.
 * @param sourceHint - Human-readable hint for the error message (e.g. "from .kanboard.yaml at /path").
 * @param yamlHint   - Whether the error may point at .kanboard.yaml (false when it is not read).
 */
async function validateProjectExists(
  handler: KanboardHandler,
  projectId: number,
  sourceHint: string,
  yamlHint = true,
): Promise<Project> {
  try {
    return await handler.getProjectById(projectId);
  } catch (err) {
    if (NotFoundError.is(err)) {
      throw new ProjectContextError(
        "not_found",
        `Project ID ${String(projectId)} (${sourceHint}) does not exist on the Kanboard server. ` +
          (yamlHint ? `Check the project_id or update your .kanboard.yaml.` : `Check the project_id.`),
        { projectId, sourceHint },
      );
    }
    throw err;
  }
}

/**
 * Resolve an explicit project_identifier to its project (existence is validated
 * by the lookup itself). NotFoundError → ProjectContextError("not_found").
 */
async function projectForExplicitIdentifier(
  handler: KanboardHandler,
  identifier: string,
): Promise<Project> {
  try {
    return await handler.getProjectByIdentifier(identifier);
  } catch (err) {
    if (NotFoundError.is(err)) {
      throw new ProjectContextError(
        "not_found",
        `Project identifier "${identifier}" (passed as project_identifier argument) ` +
          `does not exist on the Kanboard server. Check your project_identifier arg.`,
        { identifier, sourceHint: "project_identifier argument" },
      );
    }
    throw err;
  }
}

/**
 * `localConfig: false` path: explicit arguments only, no .kanboard.yaml, no
 * cache. Every call validates the project through the caller's own handler.
 */
async function resolveWithoutLocalConfig(
  handler: KanboardHandler,
  opts: ProjectContextOptions,
): Promise<ResolvedProjectContext> {
  if (opts.explicitProjectId !== undefined) {
    await validateProjectExists(handler, opts.explicitProjectId, "passed as project_id argument", false);
    return { projectId: opts.explicitProjectId, yamlPath: null, defaults: {} };
  }

  if (opts.explicitProjectIdentifier !== undefined) {
    const project = await projectForExplicitIdentifier(handler, opts.explicitProjectIdentifier);
    return { projectId: project.id, yamlPath: null, defaults: {} };
  }

  throw new ProjectContextError("missing", PROJECT_REQUIRED_MESSAGE);
}

// ---------------------------------------------------------------------------
// Main resolver
// ---------------------------------------------------------------------------

/**
 * Resolve the project context for a tool call.
 *
 * Precedence (first match wins — FR-02):
 * 1. `opts.explicitProjectId` — used as-is; project existence validated via getProjectById (FR-30).
 * 2. `opts.explicitProjectIdentifier` — resolved via `handler.getProjectByIdentifier()`
 *    to a numeric id (identifier resolution already validates existence).
 * 3. `.kanboard.yaml` walk-up:
 *    - yaml has `project_id` → validated via `handler.getProjectById()` (FR-30).
 *    - yaml has `project_identifier` → resolved via `handler.getProjectByIdentifier()`.
 * 4. None — throws `ConfigError` with actionable message.
 *
 * With 1 and 2 the yaml defaults only apply to the project the yaml is for.
 *
 * Results are cached per (cwd, source, id/identifier) for the process lifetime; failures are not.
 * The validation getProjectById call is thus made ONCE per unique project context.
 *
 * With `opts.localConfig === false` only steps 1 and 2 apply, without yaml
 * defaults and without the cache; step 4 then names project_id /
 * project_identifier and never the server's working directory.
 *
 * @param handler - KanboardHandler, used for identifier resolution and existence validation.
 * @param opts    - Resolution options (explicit args, cwd override, localConfig).
 * @returns       - Resolved `{projectId, yamlPath, defaults}`.
 * @throws {ProjectContextError} (a ConfigError) when no context can be resolved (`missing`)
 *   or when the project does not exist (`not_found`, FR-30).
 * @throws {ConfigError} when .kanboard.yaml is unreadable or invalid.
 */
export async function resolveProjectContext(
  handler: KanboardHandler,
  opts?: ProjectContextOptions,
): Promise<ResolvedProjectContext> {
  if (opts?.localConfig === false) {
    return resolveWithoutLocalConfig(handler, opts);
  }

  const resolvedCwd = resolve(opts?.cwd ?? process.cwd());

  // ── 1. Explicit project_id ──────────────────────────────────────────────

  if (opts?.explicitProjectId !== undefined) {
    const key = cacheKey(resolvedCwd, "explicit-id", opts.explicitProjectId);
    const hit = _cache.get(key);
    if (hit !== undefined) return hit;

    const explicitProjectId = opts.explicitProjectId;
    const promise = (async (): Promise<ResolvedProjectContext> => {
      // Validate existence (FR-30) — throws ConfigError on NotFoundError.
      const { identifier } = await validateProjectExists(
        handler,
        explicitProjectId,
        `passed as project_id argument`,
      );
      return explicitContext({ id: explicitProjectId, identifier }, resolvedCwd);
    })();

    return remember(key, promise);
  }

  // ── 2. Explicit project_identifier ─────────────────────────────────────

  if (opts?.explicitProjectIdentifier !== undefined) {
    const key = cacheKey(resolvedCwd, "explicit-identifier", opts.explicitProjectIdentifier);
    const hit = _cache.get(key);
    if (hit !== undefined) return hit;

    const explicitIdentifier = opts.explicitProjectIdentifier;
    const promise = (async (): Promise<ResolvedProjectContext> => {
      // getProjectByIdentifier throws NotFoundError if not found — existence is validated implicitly.
      return explicitContext(await projectForExplicitIdentifier(handler, explicitIdentifier), resolvedCwd);
    })();

    return remember(key, promise);
  }

  // ── 3. .kanboard.yaml walk-up ───────────────────────────────────────────

  const yaml = resolveKanboardYaml(resolvedCwd);

  if (yaml !== null) {
    const yamlConfig = yaml.config;

    if (yamlConfig.project_id !== undefined) {
      // yaml has numeric id — validate existence (FR-30).
      const key = cacheKey(resolvedCwd, "yaml-id", yamlConfig.project_id);
      const hit = _cache.get(key);
      if (hit !== undefined) return hit;

      const yamlPath = yaml.path;
      const projectId = yamlConfig.project_id;

      const promise = (async (): Promise<ResolvedProjectContext> => {
        await validateProjectExists(
          handler,
          projectId,
          `from .kanboard.yaml at ${yamlPath}`,
        );

        return {
          projectId,
          yamlPath,
          defaults: extractDefaults(yamlConfig),
        };
      })();

      return remember(key, promise);
    }

    if (yamlConfig.project_identifier !== undefined) {
      // yaml has identifier — resolve via handler (existence validated by the call).
      const key = cacheKey(resolvedCwd, "yaml-identifier", yamlConfig.project_identifier);
      const hit = _cache.get(key);
      if (hit !== undefined) return hit;

      const yamlPath = yaml.path;
      const identifier = yamlConfig.project_identifier;

      const promise = (async (): Promise<ResolvedProjectContext> => {
        let project;
        try {
          project = await handler.getProjectByIdentifier(identifier);
        } catch (err) {
          if (NotFoundError.is(err)) {
            throw new ProjectContextError(
              "not_found",
              `Project identifier "${identifier}" (from .kanboard.yaml at ${yamlPath}) ` +
                `does not exist on the Kanboard server. Update .kanboard.yaml or pass project_id explicitly.`,
              { identifier, sourceHint: `from .kanboard.yaml at ${yamlPath}` },
            );
          }
          throw err;
        }

        return {
          projectId: project.id,
          yamlPath,
          defaults: extractDefaults(yamlConfig),
        };
      })();

      return remember(key, promise);
    }

    // yaml was loaded but has neither project_id nor project_identifier — this
    // should have been caught by Zod refine in loadKanboardYaml, but guard anyway.
    throw new ConfigError(
      `.kanboard.yaml at ${yaml.path} has neither project_id nor project_identifier. ` +
        `This should have been caught at load time — check your yaml schema.`,
    );
  }

  // ── 4. Nothing found ────────────────────────────────────────────────────

  throw new ProjectContextError(
    "missing",
    "Cannot resolve project context. " +
      "Pass project_id explicitly OR create a .kanboard.yaml file in your project root " +
      `(walk-up started from: ${resolvedCwd}).`,
  );
}
