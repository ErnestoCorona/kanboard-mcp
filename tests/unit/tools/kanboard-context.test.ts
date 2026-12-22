/**
 * Unit tests for src/tools/kanboard-context.ts
 *
 * Strategy:
 * - KanboardHandler is mocked with vi.fn() — no HTTP, no fetch.
 * - Filesystem uses real temp dirs (mkdtempSync) to avoid ESM mock-fs issues.
 * - YAML cache (_clearKanboardYamlCache) + context cache (_clearProjectContextCache)
 *   are both cleared between tests for isolation.
 *
 * Cases covered:
 * - explicit project_id → getProjectById called for validation (FR-30); id returned
 * - explicit project_id → ConfigError when project does not exist (FR-30 hint mentions "arg")
 * - explicit project_identifier → getProjectByIdentifier called, id returned
 * - explicit project_identifier → ConfigError wraps NotFoundError (hint mentions "project_identifier argument")
 * - both explicit (id + identifier) → explicit_id wins (higher precedence)
 * - yaml with project_id → getProjectById called; validated once; id returned (FR-30)
 * - yaml with project_id → ConfigError when project does not exist (hint mentions yaml path)
 * - yaml with all defaults → full defaults returned
 * - yaml with project_identifier → getProjectByIdentifier called
 * - yaml with project_identifier → ConfigError wraps NotFoundError (hint mentions yaml path)
 * - explicit project + yaml present → explicit wins; yaml defaults only for the project of the yaml
 * - no explicit AND no yaml → ConfigError with actionable message
 * - Cache hit: same cwd + same source → only one getProjectById call (FR-30: validate once per process)
 * - _clearProjectContextCache forces re-resolution and re-validation
 * - Walk-up: yaml found 2 levels above cwd
 * - localConfig: true behaves exactly like the default (cache hit, yaml defaults)
 * - localConfig: false (S12): no .kanboard.yaml read even when one exists (valid or
 *   broken), yamlPath null + defaults {}, no cache read or write, fresh validation per
 *   call, missing project → ConfigError naming project_id / project_identifier without
 *   any cwd or walk-up path, unknown project → ConfigError without a yaml hint
 */

import { describe, it, expect, vi, afterEach, type Mock } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  resolveProjectContext,
  _clearProjectContextCache,
} from "../../../src/tools/kanboard-context.js";
import { _clearKanboardYamlCache } from "../../../src/config/kanboard-yaml.js";
import { AuthError, ConfigError, NotFoundError, ProjectUnavailableError, toToolErrorResult } from "../../../src/shared/errors.js";
import type { KanboardHandler } from "../../../src/handler/kanboard.js";
import type { Project } from "../../../src/shared/types.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const FAKE_PROJECT: Project = {
  id: 42,
  name: "Test Project",
  identifier: "TESTPROJ",
  description: "",
  is_active: true,
  is_public: false,
  is_private: false,
  owner_id: null,
  default_swimlane: "Default",
  show_default_swimlane: true,
  start_date: null,
  end_date: null,
  url: { board: "https://example.com/project/42", list: "https://example.com/project/42/list" },
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const tempDirs: string[] = [];

function tmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), "kanboard-ctx-test-"));
  tempDirs.push(d);
  return d;
}

function writeYaml(dir: string, content: string): string {
  const filePath = join(dir, ".kanboard.yaml");
  writeFileSync(filePath, content, "utf8");
  return filePath;
}

/**
 * Build a mock KanboardHandler with configurable responses for
 * getProjectByIdentifier and getProjectById.
 */
function buildMockHandler(overrides?: {
  getProjectByIdentifierResult?: Project | "throw";
  getProjectByIdResult?: Project | "throw";
}): {
  handler: KanboardHandler;
  getProjectByIdentifierMock: Mock;
  getProjectByIdMock: Mock;
} {
  const getProjectByIdentifierMock = vi.fn<KanboardHandler["getProjectByIdentifier"]>();
  const getProjectByIdMock = vi.fn<KanboardHandler["getProjectById"]>();

  // getProjectByIdentifier setup
  if (overrides?.getProjectByIdentifierResult === "throw") {
    getProjectByIdentifierMock.mockRejectedValue(
      new NotFoundError("getProjectByIdentifier", "project not found"),
    );
  } else {
    const result = overrides?.getProjectByIdentifierResult ?? FAKE_PROJECT;
    getProjectByIdentifierMock.mockResolvedValue(result);
  }

  // getProjectById setup
  if (overrides?.getProjectByIdResult === "throw") {
    getProjectByIdMock.mockRejectedValue(
      new NotFoundError("getProjectById", "project not found"),
    );
  } else {
    const result = overrides?.getProjectByIdResult ?? FAKE_PROJECT;
    getProjectByIdMock.mockResolvedValue(result);
  }

  const handler = {
    getProjectByIdentifier: getProjectByIdentifierMock,
    getProjectById: getProjectByIdMock,
  } as unknown as KanboardHandler;

  return { handler, getProjectByIdentifierMock, getProjectByIdMock };
}

// ---------------------------------------------------------------------------
// Test lifecycle
// ---------------------------------------------------------------------------

afterEach(() => {
  _clearProjectContextCache();
  _clearKanboardYamlCache();

  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }

  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------
// 1. Explicit project_id — FR-30: calls getProjectById for validation
// ---------------------------------------------------------------------------

describe("resolveProjectContext — explicit project_id (FR-30 validation)", () => {
  it("calls getProjectById to validate explicit project_id", async () => {
    const cwd = tmpDir();
    const { handler, getProjectByIdMock } = buildMockHandler();

    const result = await resolveProjectContext(handler, { explicitProjectId: 7, cwd });

    expect(result.projectId).toBe(7);
    expect(getProjectByIdMock).toHaveBeenCalledOnce();
    expect(getProjectByIdMock).toHaveBeenCalledWith(7);
  });

  it("does NOT call getProjectByIdentifier for explicit project_id", async () => {
    const cwd = tmpDir();
    const { handler, getProjectByIdentifierMock } = buildMockHandler();

    await resolveProjectContext(handler, { explicitProjectId: 7, cwd });

    expect(getProjectByIdentifierMock).not.toHaveBeenCalled();
  });

  it("throws ConfigError with hint mentioning arg when explicit project_id does not exist (FR-30)", async () => {
    const cwd = tmpDir();
    const { handler } = buildMockHandler({ getProjectByIdResult: "throw" });

    let caughtError: unknown;
    try {
      await resolveProjectContext(handler, { explicitProjectId: 9999, cwd });
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError).toBeInstanceOf(ConfigError);
    if (ConfigError.is(caughtError)) {
      expect(caughtError.message).toContain("9999");
      // Hint should mention this came from the argument
      expect(caughtError.message).toMatch(/project_id argument|passed as project_id/i);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Explicit project_identifier
// ---------------------------------------------------------------------------

describe("resolveProjectContext — explicit project_identifier", () => {
  it("calls getProjectByIdentifier and returns its project id", async () => {
    const cwd = tmpDir();
    const { handler, getProjectByIdentifierMock } = buildMockHandler({
      getProjectByIdentifierResult: { ...FAKE_PROJECT, id: 55 },
    });

    const result = await resolveProjectContext(handler, {
      explicitProjectIdentifier: "MYPROJ",
      cwd,
    });

    expect(result.projectId).toBe(55);
    expect(getProjectByIdentifierMock).toHaveBeenCalledOnce();
    expect(getProjectByIdentifierMock).toHaveBeenCalledWith("MYPROJ");
  });

  it("throws ConfigError (wrapping NotFoundError) with hint mentioning arg when identifier not found", async () => {
    const cwd = tmpDir();
    const { handler } = buildMockHandler({ getProjectByIdentifierResult: "throw" });

    let caughtError: unknown;
    try {
      await resolveProjectContext(handler, { explicitProjectIdentifier: "BADPROJ", cwd });
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError).toBeInstanceOf(ConfigError);
    if (ConfigError.is(caughtError)) {
      expect(caughtError.message).toContain("BADPROJ");
      expect(caughtError.message).toMatch(/project_identifier argument/i);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Precedence: explicit_id wins over explicit_identifier
// ---------------------------------------------------------------------------

describe("resolveProjectContext — explicit_id wins over explicit_identifier", () => {
  it("uses explicitProjectId and does NOT call getProjectByIdentifier when both supplied", async () => {
    const cwd = tmpDir();
    const { handler, getProjectByIdentifierMock } = buildMockHandler();

    const result = await resolveProjectContext(handler, {
      explicitProjectId: 10,
      explicitProjectIdentifier: "SHOULD-BE-IGNORED",
      cwd,
    });

    expect(result.projectId).toBe(10);
    expect(getProjectByIdentifierMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 4. yaml with project_id — FR-30: validates existence
// ---------------------------------------------------------------------------

describe("resolveProjectContext — yaml project_id (FR-30 validation)", () => {
  it("calls getProjectById to validate yaml project_id", async () => {
    const cwd = tmpDir();
    writeYaml(cwd, "project_id: 5");
    const { handler, getProjectByIdMock } = buildMockHandler();

    await resolveProjectContext(handler, { cwd });

    expect(getProjectByIdMock).toHaveBeenCalledOnce();
    expect(getProjectByIdMock).toHaveBeenCalledWith(5);
  });

  it("returns projectId from yaml after successful validation", async () => {
    const cwd = tmpDir();
    const yamlPath = writeYaml(cwd, "project_id: 5");
    const { handler } = buildMockHandler();

    const result = await resolveProjectContext(handler, { cwd });

    expect(result.projectId).toBe(5);
    expect(result.yamlPath).toBe(yamlPath);
    expect(result.defaults).toEqual({});
  });

  it("throws ConfigError with hint mentioning yaml path when yaml project_id does not exist (S6/FR-30)", async () => {
    const cwd = tmpDir();
    const yamlPath = writeYaml(cwd, "project_id: 9999");
    const { handler } = buildMockHandler({ getProjectByIdResult: "throw" });

    let caughtError: unknown;
    try {
      await resolveProjectContext(handler, { cwd });
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError).toBeInstanceOf(ConfigError);
    if (ConfigError.is(caughtError)) {
      expect(caughtError.message).toContain("9999");
      // Hint must mention the yaml path (S6 scenario)
      expect(caughtError.message).toContain(yamlPath);
    }
  });

  it("does NOT call getProjectByIdentifier for yaml project_id", async () => {
    const cwd = tmpDir();
    writeYaml(cwd, "project_id: 99");
    const { handler, getProjectByIdentifierMock } = buildMockHandler();

    await resolveProjectContext(handler, { cwd });

    expect(getProjectByIdentifierMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 5. yaml with project_id and all defaults
// ---------------------------------------------------------------------------

describe("resolveProjectContext — yaml project_id with all defaults", () => {
  it("returns full defaults from yaml", async () => {
    const cwd = tmpDir();
    writeYaml(
      cwd,
      [
        "project_id: 5",
        "default_swimlane_id: 2",
        "default_column_id: 3",
        "default_owner_id: 7",
        "default_category_id: 1",
      ].join("\n"),
    );
    const { handler } = buildMockHandler();

    const result = await resolveProjectContext(handler, { cwd });

    expect(result.projectId).toBe(5);
    expect(result.defaults.swimlaneId).toBe(2);
    expect(result.defaults.columnId).toBe(3);
    expect(result.defaults.ownerId).toBe(7);
    expect(result.defaults.categoryId).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 6. yaml with project_identifier
// ---------------------------------------------------------------------------

describe("resolveProjectContext — yaml project_identifier", () => {
  it("calls getProjectByIdentifier with identifier from yaml", async () => {
    const cwd = tmpDir();
    writeYaml(cwd, "project_identifier: MYPROJ");
    const { handler, getProjectByIdentifierMock } = buildMockHandler({
      getProjectByIdentifierResult: { ...FAKE_PROJECT, id: 77 },
    });

    const result = await resolveProjectContext(handler, { cwd });

    expect(result.projectId).toBe(77);
    expect(getProjectByIdentifierMock).toHaveBeenCalledOnce();
    expect(getProjectByIdentifierMock).toHaveBeenCalledWith("MYPROJ");
  });

  it("throws ConfigError with hint mentioning yaml path when yaml identifier not found", async () => {
    const cwd = tmpDir();
    const yamlPath = writeYaml(cwd, "project_identifier: BADPROJ");
    const { handler } = buildMockHandler({ getProjectByIdentifierResult: "throw" });

    let caughtError: unknown;
    try {
      await resolveProjectContext(handler, { cwd });
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError).toBeInstanceOf(ConfigError);
    if (ConfigError.is(caughtError)) {
      expect(caughtError.message).toContain("BADPROJ");
      expect(caughtError.message).toContain(yamlPath);
    }
  });
});

// ---------------------------------------------------------------------------
// 7. explicit + yaml — the yaml defaults belong to the project of the yaml
// ---------------------------------------------------------------------------

describe("resolveProjectContext — explicit project with yaml present", () => {
  const DEFAULTS = "default_column_id: 3\ndefault_swimlane_id: 9\ndefault_owner_id: 4\ndefault_category_id: 6";
  const ALL = { columnId: 3, swimlaneId: 9, ownerId: 4, categoryId: 6 };
  const project = (id: number, identifier: string): Project => ({ ...FAKE_PROJECT, id, identifier });

  it.each([
    ["project_id, yaml by id", "project_id: 5", { explicitProjectId: 5 }],
    ["project_id, yaml by identifier", "project_identifier: MOBILE", { explicitProjectId: 5 }],
    ["project_id, yaml by identifier in another case", "project_identifier: mobile", { explicitProjectId: 5 }],
    ["project_identifier, yaml by id", "project_id: 5", { explicitProjectIdentifier: "MOBILE" }],
    ["project_identifier, yaml by identifier", "project_identifier: MOBILE", { explicitProjectIdentifier: "MOBILE" }],
  ])("the project of the yaml gets its defaults: %s", async (_name, line, explicit) => {
    const cwd = tmpDir();
    const yamlPath = writeYaml(cwd, `${line}\n${DEFAULTS}`);
    const same = project(5, "MOBILE");
    const { handler } = buildMockHandler({ getProjectByIdResult: same, getProjectByIdentifierResult: same });

    expect(await resolveProjectContext(handler, { ...explicit, cwd })).toEqual({ projectId: 5, yamlPath, defaults: ALL });
  });

  it.each([
    ["project_id, yaml by id", "project_id: 5", { explicitProjectId: 100 }],
    ["project_id, yaml by identifier", "project_identifier: MOBILE", { explicitProjectId: 100 }],
    ["project_identifier, yaml by id", "project_id: 5", { explicitProjectIdentifier: "OTHER" }],
    ["project_identifier, yaml by identifier", "project_identifier: MOBILE", { explicitProjectIdentifier: "OTHER" }],
  ])("another project gets none of them: %s", async (_name, line, explicit) => {
    const cwd = tmpDir();
    writeYaml(cwd, `${line}\n${DEFAULTS}`);
    const other = project(100, "OTHER");
    const { handler } = buildMockHandler({ getProjectByIdResult: other, getProjectByIdentifierResult: other });

    expect(await resolveProjectContext(handler, { ...explicit, cwd })).toEqual({ projectId: 100, yamlPath: null, defaults: {} });
  });

  it("a project without an identifier gets none either", async () => {
    const cwd = tmpDir();
    writeYaml(cwd, `project_identifier: MOBILE\n${DEFAULTS}`);
    const { handler, getProjectByIdMock } = buildMockHandler({ getProjectByIdResult: project(100, "") });

    const result = await resolveProjectContext(handler, { explicitProjectId: 100, cwd });

    expect(result).toEqual({ projectId: 100, yamlPath: null, defaults: {} });
    expect(getProjectByIdMock).toHaveBeenCalledOnce();
  });
});

// ---------------------------------------------------------------------------
// 8. No explicit AND no yaml → ConfigError
// ---------------------------------------------------------------------------

describe("resolveProjectContext — no context at all", () => {
  it("throws ConfigError with actionable message when no explicit and no yaml", async () => {
    const cwd = tmpDir();
    const { handler } = buildMockHandler();

    const isolated = join(cwd, "project-no-yaml");
    mkdirSync(isolated, { recursive: true });

    try {
      await resolveProjectContext(handler, { cwd: isolated });
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      if (ConfigError.is(err)) {
        expect(err.message).toContain("Cannot resolve project context");
        expect(err.message).toContain("project_id");
        expect(err.message).toContain(".kanboard.yaml");
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 9. Cache behavior — FR-30: validate ONCE per (cwd, source, id) combo
// ---------------------------------------------------------------------------

describe("resolveProjectContext — caching (FR-30: validate once per process)", () => {
  it("returns the same result object on second call (cache hit)", async () => {
    const cwd = tmpDir();
    writeYaml(cwd, "project_id: 12");
    const { handler } = buildMockHandler();

    const first = await resolveProjectContext(handler, { cwd });
    const second = await resolveProjectContext(handler, { cwd });

    // Same reference — returned from cache.
    expect(first).toBe(second);
  });

  it("calls getProjectById only ONCE for same yaml project_id (cache hit skips re-validation)", async () => {
    const cwd = tmpDir();
    writeYaml(cwd, "project_id: 12");
    const { handler, getProjectByIdMock } = buildMockHandler();

    await resolveProjectContext(handler, { cwd });
    await resolveProjectContext(handler, { cwd });

    // getProjectById called only once — cache hit on second call
    expect(getProjectByIdMock).toHaveBeenCalledOnce();
  });

  it("calls getProjectById only ONCE for same explicit project_id (cache hit)", async () => {
    const cwd = tmpDir();
    const { handler, getProjectByIdMock } = buildMockHandler();

    await resolveProjectContext(handler, { explicitProjectId: 7, cwd });
    await resolveProjectContext(handler, { explicitProjectId: 7, cwd });

    expect(getProjectByIdMock).toHaveBeenCalledOnce();
  });

  it("does not re-call getProjectByIdentifier on cache hit", async () => {
    const cwd = tmpDir();
    writeYaml(cwd, "project_identifier: CACHEDPROJ");
    const { handler, getProjectByIdentifierMock } = buildMockHandler({
      getProjectByIdentifierResult: { ...FAKE_PROJECT, id: 88 },
    });

    await resolveProjectContext(handler, { cwd });
    await resolveProjectContext(handler, { cwd });

    expect(getProjectByIdentifierMock).toHaveBeenCalledOnce();
  });
});

describe("resolveProjectContext — a failure is not cached", () => {
  it.each([
    ["project_id argument", "", { explicitProjectId: 42 }],
    ["project_identifier argument", "", { explicitProjectIdentifier: "TESTPROJ" }],
    ["project_id of the yaml", "project_id: 42", {}],
    ["project_identifier of the yaml", "project_identifier: TESTPROJ", {}],
  ])("the next call asks Kanboard again, and its answer is cached: %s", async (_name, yaml, explicit) => {
    const cwd = tmpDir();
    if (yaml !== "") writeYaml(cwd, yaml);
    const { handler, getProjectByIdMock, getProjectByIdentifierMock } = buildMockHandler();
    const lookup = "explicitProjectId" in explicit || yaml.startsWith("project_id:") ? getProjectByIdMock : getProjectByIdentifierMock;
    lookup.mockRejectedValueOnce(new Error("Server returned non-JSON response"));

    await expect(resolveProjectContext(handler, { ...explicit, cwd })).rejects.toThrow("Server returned non-JSON response");
    expect((await resolveProjectContext(handler, { ...explicit, cwd })).projectId).toBe(42);
    await resolveProjectContext(handler, { ...explicit, cwd });

    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it("refused credentials (401) stay cached: each try counts as a failed login", async () => {
    const cwd = tmpDir();
    const { handler, getProjectByIdMock } = buildMockHandler();
    getProjectByIdMock.mockRejectedValueOnce(new AuthError("getProjectById", "HTTP 401 Unauthorized", { code: 401 }));

    for (let i = 0; i < 2; i++) {
      await expect(resolveProjectContext(handler, { explicitProjectId: 42, cwd })).rejects.toThrow("HTTP 401 Unauthorized");
    }

    expect(getProjectByIdMock).toHaveBeenCalledOnce();
  });

  it("callers at the same time share one failing lookup", async () => {
    const cwd = tmpDir();
    const { handler, getProjectByIdMock } = buildMockHandler();
    getProjectByIdMock.mockRejectedValueOnce(new Error("down"));

    const calls = [1, 2].map(() => resolveProjectContext(handler, { explicitProjectId: 42, cwd }));

    expect((await Promise.allSettled(calls)).map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(getProjectByIdMock).toHaveBeenCalledOnce();
  });
});

// ---------------------------------------------------------------------------
// 10. _clearProjectContextCache forces re-resolution
// ---------------------------------------------------------------------------

describe("_clearProjectContextCache", () => {
  it("forces re-resolution and re-validation on the next call", async () => {
    const cwd = tmpDir();
    writeYaml(cwd, "project_id: 12");
    const { handler, getProjectByIdMock } = buildMockHandler();

    await resolveProjectContext(handler, { cwd });
    _clearProjectContextCache();
    _clearKanboardYamlCache();

    await resolveProjectContext(handler, { cwd });

    // getProjectById called twice (once per resolution)
    expect(getProjectByIdMock).toHaveBeenCalledTimes(2);
  });

  it("new context object created after cache clear (different reference)", async () => {
    const cwd = tmpDir();
    writeYaml(cwd, "project_id: 12");
    const { handler } = buildMockHandler();

    const first = await resolveProjectContext(handler, { cwd });
    _clearProjectContextCache();
    _clearKanboardYamlCache();

    const second = await resolveProjectContext(handler, { cwd });

    expect(first).not.toBe(second);
    expect(first.projectId).toBe(second.projectId);
  });
});

// ---------------------------------------------------------------------------
// 10b. localConfig: true — the stdio default, unchanged
// ---------------------------------------------------------------------------

describe("resolveProjectContext — localConfig: true keeps the default behaviour", () => {
  it("caches the explicit project_id and merges yaml defaults, as with the option omitted", async () => {
    const cwd = tmpDir();
    const yamlPath = writeYaml(cwd, ["project_id: 5", "default_column_id: 3"].join("\n"));
    const { handler, getProjectByIdMock } = buildMockHandler();

    const first = await resolveProjectContext(handler, { explicitProjectId: 5, cwd, localConfig: true });
    const second = await resolveProjectContext(handler, { explicitProjectId: 5, cwd, localConfig: true });

    expect(first).toBe(second);
    expect(first).toEqual({ projectId: 5, yamlPath, defaults: { columnId: 3 } });
    expect(getProjectByIdMock).toHaveBeenCalledOnce();
  });

  it("still resolves the project from .kanboard.yaml when no explicit project is given", async () => {
    const cwd = tmpDir();
    const yamlPath = writeYaml(cwd, ["project_id: 5", "default_swimlane_id: 2"].join("\n"));
    const { handler } = buildMockHandler();

    const result = await resolveProjectContext(handler, { cwd, localConfig: true });

    expect(result).toEqual({ projectId: 5, yamlPath, defaults: { swimlaneId: 2 } });
  });
});

// ---------------------------------------------------------------------------
// 10c. localConfig: false — no .kanboard.yaml, no module cache (S12)
// ---------------------------------------------------------------------------

describe("resolveProjectContext — localConfig: false (S12)", () => {
  it("ignores a .kanboard.yaml in cwd for an explicit project_id: yamlPath null, no defaults", async () => {
    const cwd = tmpDir();
    writeYaml(
      cwd,
      ["project_id: 5", "default_swimlane_id: 2", "default_column_id: 3"].join("\n"),
    );
    const { handler, getProjectByIdMock } = buildMockHandler();

    const result = await resolveProjectContext(handler, { explicitProjectId: 7, cwd, localConfig: false });

    expect(result).toEqual({ projectId: 7, yamlPath: null, defaults: {} });
    expect(getProjectByIdMock).toHaveBeenCalledWith(7);
  });

  it("ignores a .kanboard.yaml in cwd for an explicit project_identifier", async () => {
    const cwd = tmpDir();
    writeYaml(cwd, ["project_id: 5", "default_owner_id: 4"].join("\n"));
    const { handler, getProjectByIdentifierMock } = buildMockHandler({
      getProjectByIdentifierResult: { ...FAKE_PROJECT, id: 55 },
    });

    const result = await resolveProjectContext(handler, {
      explicitProjectIdentifier: "MYPROJ",
      cwd,
      localConfig: false,
    });

    expect(result).toEqual({ projectId: 55, yamlPath: null, defaults: {} });
    expect(getProjectByIdentifierMock).toHaveBeenCalledWith("MYPROJ");
  });

  it("never reads .kanboard.yaml: a broken one in cwd does not fail the call", async () => {
    const cwd = tmpDir();
    writeYaml(cwd, "project_id: [this is: not valid");
    const { handler } = buildMockHandler();

    // Control: the default path does read it and fails.
    await expect(resolveProjectContext(handler, { explicitProjectId: 7, cwd })).rejects.toBeInstanceOf(
      ConfigError,
    );

    await expect(
      resolveProjectContext(handler, { explicitProjectId: 8, cwd, localConfig: false }),
    ).resolves.toEqual({ projectId: 8, yamlPath: null, defaults: {} });
  });

  it("validates the project again on every call (no cache reuse across two calls)", async () => {
    const cwd = tmpDir();
    const { handler, getProjectByIdMock } = buildMockHandler();

    const first = await resolveProjectContext(handler, { explicitProjectId: 7, cwd, localConfig: false });
    const second = await resolveProjectContext(handler, { explicitProjectId: 7, cwd, localConfig: false });

    expect(first).not.toBe(second);
    expect(getProjectByIdMock).toHaveBeenCalledTimes(2);
  });

  it("resolves the identifier again on every call (no cache reuse across two calls)", async () => {
    const cwd = tmpDir();
    const { handler, getProjectByIdentifierMock } = buildMockHandler();

    await resolveProjectContext(handler, { explicitProjectIdentifier: "P", cwd, localConfig: false });
    await resolveProjectContext(handler, { explicitProjectIdentifier: "P", cwd, localConfig: false });

    expect(getProjectByIdentifierMock).toHaveBeenCalledTimes(2);
  });

  it("two callers with different handlers (credentials) each validate through their own handler", async () => {
    const cwd = tmpDir();
    const alice = buildMockHandler();
    const bob = buildMockHandler({ getProjectByIdResult: "throw" });

    await expect(
      resolveProjectContext(alice.handler, { explicitProjectId: 7, cwd, localConfig: false }),
    ).resolves.toEqual({ projectId: 7, yamlPath: null, defaults: {} });
    await expect(
      resolveProjectContext(bob.handler, { explicitProjectId: 7, cwd, localConfig: false }),
    ).rejects.toBeInstanceOf(ConfigError);

    expect(alice.getProjectByIdMock).toHaveBeenCalledOnce();
    expect(bob.getProjectByIdMock).toHaveBeenCalledOnce();
  });

  it("does not read the process-wide cache filled by a default (stdio) call", async () => {
    const cwd = tmpDir();
    const { handler, getProjectByIdMock } = buildMockHandler();

    await resolveProjectContext(handler, { explicitProjectId: 7, cwd });
    await resolveProjectContext(handler, { explicitProjectId: 7, cwd, localConfig: false });

    expect(getProjectByIdMock).toHaveBeenCalledTimes(2);
  });

  it("does not write the process-wide cache used by default (stdio) calls", async () => {
    const cwd = tmpDir();
    const { handler, getProjectByIdMock } = buildMockHandler();

    await resolveProjectContext(handler, { explicitProjectId: 7, cwd, localConfig: false });
    await resolveProjectContext(handler, { explicitProjectId: 7, cwd });
    await resolveProjectContext(handler, { explicitProjectId: 7, cwd });

    // 1 (localConfig: false) + 1 (first default call fills the cache) — the third is a cache hit.
    expect(getProjectByIdMock).toHaveBeenCalledTimes(2);
  });

  it("throws a ConfigError naming project_id / project_identifier when neither is given, even with a .kanboard.yaml in cwd", async () => {
    const cwd = tmpDir();
    writeYaml(cwd, "project_id: 5");
    const { handler, getProjectByIdMock, getProjectByIdentifierMock } = buildMockHandler();

    const error = await resolveProjectContext(handler, { cwd, localConfig: false }).catch(
      (err: unknown) => err,
    );

    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).message).toBe(
      "Cannot resolve project context: project_id or project_identifier is required.",
    );
    expect((error as ConfigError).message).not.toContain(cwd);
    expect((error as ConfigError).message).not.toMatch(/walk-up|\.kanboard\.yaml/);
    expect(getProjectByIdMock).not.toHaveBeenCalled();
    expect(getProjectByIdentifierMock).not.toHaveBeenCalled();
  });

  it("throws a ConfigError without a .kanboard.yaml hint when the explicit project_id does not exist", async () => {
    const cwd = tmpDir();
    const { handler } = buildMockHandler({ getProjectByIdResult: "throw" });

    const error = await resolveProjectContext(handler, {
      explicitProjectId: 9999,
      cwd,
      localConfig: false,
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).message).toBe(
      "Project ID 9999 (passed as project_id argument) does not exist on the Kanboard server. " +
        "Check the project_id.",
    );
  });

  it("throws a ConfigError when the explicit project_identifier does not exist", async () => {
    const cwd = tmpDir();
    const { handler } = buildMockHandler({ getProjectByIdentifierResult: "throw" });

    const error = await resolveProjectContext(handler, {
      explicitProjectIdentifier: "BADPROJ",
      cwd,
      localConfig: false,
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).message).toBe(
      'Project identifier "BADPROJ" (passed as project_identifier argument) ' +
        "does not exist on the Kanboard server. Check your project_identifier arg.",
    );
  });
});

// ---------------------------------------------------------------------------
// 10b. Kanboard's `false` for an identifier: not found or not accessible
// ---------------------------------------------------------------------------

describe("resolveProjectContext — an identifier Kanboard answers false for", () => {
  const NOT_FOUND = "NOT_FOUND [getProjectByIdentifier]: Project not found or not accessible.";

  function unavailableHandler(): { handler: KanboardHandler; error: ProjectUnavailableError; lookups: Mock } {
    const error = new ProjectUnavailableError("getProjectByIdentifier");
    const lookups = vi.fn<KanboardHandler["getProjectByIdentifier"]>().mockRejectedValue(error);
    return { handler: { getProjectByIdentifier: lookups } as unknown as KanboardHandler, error, lookups };
  }

  it.each([
    ["an explicit project_identifier (stdio)", {}],
    ["an explicit project_identifier over HTTP (localConfig: false)", { localConfig: false }],
  ])("%s: the handler's NOT_FOUND is passed on as it is, not rewritten to 'does not exist'", async (_name, extra) => {
    const { handler, error, lookups } = unavailableHandler();

    const caught = await resolveProjectContext(handler, {
      explicitProjectIdentifier: "NOPE",
      cwd: tmpDir(),
      ...extra,
    }).catch((err: unknown) => err);

    expect(caught).toBe(error);
    expect(toToolErrorResult(caught).content[0]?.text).toBe(NOT_FOUND);
    expect(lookups).toHaveBeenCalledExactlyOnceWith("NOPE");
  });

  it("an identifier from .kanboard.yaml: the same", async () => {
    const cwd = tmpDir();
    writeYaml(cwd, "project_identifier: NOPE");
    const { handler, error } = unavailableHandler();

    const caught = await resolveProjectContext(handler, { cwd }).catch((err: unknown) => err);

    expect(caught).toBe(error);
    expect(toToolErrorResult(caught).content[0]?.text).toBe(NOT_FOUND);
  });
});

// ---------------------------------------------------------------------------
// 11. Walk-up: yaml 2 levels up
// ---------------------------------------------------------------------------

describe("resolveProjectContext — yaml found via walk-up", () => {
  it("finds .kanboard.yaml 2 levels above the cwd and validates project", async () => {
    const root = tmpDir();
    const nested = join(root, "level1", "level2");
    mkdirSync(nested, { recursive: true });

    const yamlPath = writeYaml(root, "project_id: 88");
    const { handler, getProjectByIdMock } = buildMockHandler();

    const result = await resolveProjectContext(handler, { cwd: nested });

    expect(result.projectId).toBe(88);
    expect(result.yamlPath).toBe(yamlPath);
    // Validation called for the walk-up found project
    expect(getProjectByIdMock).toHaveBeenCalledWith(88);
  });
});
