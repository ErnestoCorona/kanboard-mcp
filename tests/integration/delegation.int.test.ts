/**
 * Integration tests for delegated mode (HTTP "on behalf of"): the facts about
 * Kanboard the server relies on (design section 1 of
 * `odd/tasks/http-transport-v040-mode3-design.md`), checked against a REAL
 * Kanboard. They were read in the source of v1.2.59; the installed version
 * decides, and this file is how to ask it. Everything here only READS.
 *
 * GATE (as every integration suite, enforced by `setup.ts`):
 *   RUN_INTEGRATION=1, KANBOARD_URL, KANBOARD_API_TOKEN, KANBOARD_TEST_PROJECT_ID
 *   (a project whose name or identifier contains "sandbox" or "test").
 *
 * This suite needs, in addition, the SERVICE ACCOUNT the way Lotse will use
 * it, and a few people to ask about. Without the first two variables the whole
 * suite is skipped; each other variable gates the cases that need it.
 *
 *   KANBOARD_TEST_DELEGATION_USERNAME
 *       Username of the service account: an ordinary Kanboard user
 *       (application role "User") that is "Project Viewer" in the test project.
 *   KANBOARD_TEST_DELEGATION_API_TOKEN
 *       Its personal API token.
 *   KANBOARD_TEST_DELEGATION_MEMBER_ID
 *       Id of ANOTHER user with a DIRECT role in the test project.
 *   KANBOARD_TEST_DELEGATION_GROUP_MEMBER_ID
 *       Id of a user whose only role in the test project comes through a group.
 *   KANBOARD_TEST_DELEGATION_NON_MEMBER_ID
 *       Id of an existing user without any role in the test project.
 *   KANBOARD_TEST_DELEGATION_DISABLED_MEMBER_ID   (optional)
 *       Id of a DISABLED user that still has a role in the test project.
 *   KANBOARD_TEST_DELEGATION_FOREIGN_PROJECT_ID   (optional)
 *       Id of a project the service account has NO role in.
 *   KANBOARD_TEST_DELEGATION_FOREIGN_TASK_ID      (optional)
 *       Id of a task in such a project.
 *   KANBOARD_TEST_DELEGATION_MISSING_TASK_ID      (optional, default 2147483000)
 *       A task id that does not exist.
 *
 * Run with:
 *   RUN_INTEGRATION=1 KANBOARD_URL=... KANBOARD_API_TOKEN=... KANBOARD_TEST_PROJECT_ID=... \
 *   KANBOARD_TEST_DELEGATION_USERNAME=... KANBOARD_TEST_DELEGATION_API_TOKEN=... \
 *   KANBOARD_TEST_DELEGATION_MEMBER_ID=... npx vitest run tests/integration/delegation.int.test.ts
 */

import { describe, it, expect } from "vitest";
import { createHandler, type HandlerBundle } from "../../src/handler/index.js";
import { lookupVisibleProjects, serviceAccountProblem } from "../../src/delegation/visibility.js";
import { AuthError } from "../../src/shared/errors.js";
import { createLogger } from "../../src/shared/logger.js";
import { projectId } from "./setup.js";

// ---------------------------------------------------------------------------
// Targets
// ---------------------------------------------------------------------------

function positiveInteger(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}

const username = process.env["KANBOARD_TEST_DELEGATION_USERNAME"] ?? "";
const apiToken = process.env["KANBOARD_TEST_DELEGATION_API_TOKEN"] ?? "";
const configured = username !== "" && apiToken !== "";

const MEMBER_ID = positiveInteger("KANBOARD_TEST_DELEGATION_MEMBER_ID");
const GROUP_MEMBER_ID = positiveInteger("KANBOARD_TEST_DELEGATION_GROUP_MEMBER_ID");
const NON_MEMBER_ID = positiveInteger("KANBOARD_TEST_DELEGATION_NON_MEMBER_ID");
const DISABLED_MEMBER_ID = positiveInteger("KANBOARD_TEST_DELEGATION_DISABLED_MEMBER_ID");
const FOREIGN_PROJECT_ID = positiveInteger("KANBOARD_TEST_DELEGATION_FOREIGN_PROJECT_ID");
const FOREIGN_TASK_ID = positiveInteger("KANBOARD_TEST_DELEGATION_FOREIGN_TASK_ID");
const MISSING_TASK_ID = positiveInteger("KANBOARD_TEST_DELEGATION_MISSING_TASK_ID") ?? 2_147_483_000;

/** A user id nobody has. */
const UNKNOWN_USER_ID = 2_147_483_000;

/** The service account's own client: Kanboard's ACL sees exactly what the server will be seen as. */
function serviceBundle(): HandlerBundle {
  return createHandler(
    { url: process.env["KANBOARD_URL"] ?? "", apiToken, mode: "personal", username },
    { logger: createLogger({ level: "silent" }), eagerGetMe: false, followRedirects: false },
  );
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  return undefined;
}

const role = (bundle: HandlerBundle, project: number, user: number): Promise<unknown> =>
  bundle.apiClient.call<unknown>("getProjectUserRole", { project_id: project, user_id: user });

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe.skipIf(!configured)("delegated mode: the Kanboard facts the server relies on", () => {
  describe("the service account", () => {
    it("is what the server requires: its own getMe names it, active, with the application role app-user", async () => {
      const me = await serviceBundle().apiClient.call<unknown>("getMe");

      expect(me).toMatchObject({ username });
      expect(serviceAccountProblem(me, [username], UNKNOWN_USER_ID)).toBeNull();
    });

    it("is a Project Viewer in the test project, which getMyProjects lists", async () => {
      const bundle = serviceBundle();
      const me = (await bundle.apiClient.call<{ id: number | string }>("getMe")).id;

      expect(await role(bundle, projectId, Number(me))).toBe("project-viewer");
      expect((await bundle.handler.getMyProjects()).map((p) => p.id)).toContain(projectId);
    });
  });

  describe("getProjectUserRole", () => {
    it.skipIf(MEMBER_ID === undefined)("a Viewer may ask for ANOTHER user, and gets that user's role", async () => {
      const answer = await role(serviceBundle(), projectId, MEMBER_ID ?? 0);

      expect(typeof answer).toBe("string");
      expect(answer).not.toBe("");
    });

    it.skipIf(GROUP_MEMBER_ID === undefined)("answers the role a user has through a group", async () => {
      const answer = await role(serviceBundle(), projectId, GROUP_MEMBER_ID ?? 0);

      expect(typeof answer).toBe("string");
      expect(answer).not.toBe("");
    });

    it.skipIf(NON_MEMBER_ID === undefined)('answers "" for a user without a role in the project', async () => {
      expect(await role(serviceBundle(), projectId, NON_MEMBER_ID ?? 0)).toBe("");
    });

    it('answers "" for a user id that does not exist', async () => {
      expect(await role(serviceBundle(), projectId, UNKNOWN_USER_ID)).toBe("");
    });

    it.skipIf(DISABLED_MEMBER_ID === undefined)(
      "does not look at is_active: a disabled user keeps its role (the documented exception, S45)",
      async () => {
        const answer = await role(serviceBundle(), projectId, DISABLED_MEMBER_ID ?? 0);

        expect(typeof answer).toBe("string");
        expect(answer).not.toBe("");
      },
    );

    it.skipIf(FOREIGN_PROJECT_ID === undefined)("is refused with 403 for a project the caller has no role in", async () => {
      const err = await rejection(role(serviceBundle(), FOREIGN_PROJECT_ID ?? 0, MEMBER_ID ?? UNKNOWN_USER_ID));

      expect(err).toBeInstanceOf(AuthError);
      expect((err as AuthError).code).toBe(403);
    });

    it("answers a whole batch item by item, each with a string", async () => {
      const bundle = serviceBundle();
      const users = [MEMBER_ID, GROUP_MEMBER_ID, NON_MEMBER_ID, UNKNOWN_USER_ID].filter((id): id is number => id !== undefined);

      const answers = await bundle.apiClient.batch(
        users.map((user, index) => ({ method: "getProjectUserRole", params: { project_id: projectId, user_id: user }, id: index + 1 })),
      );

      expect(answers).toHaveLength(users.length);
      for (const answer of answers) {
        expect(answer.ok).toBe(true);
        if (answer.ok) expect(typeof answer.result).toBe("string");
      }
    });
  });

  describe("what a person may see", () => {
    it.skipIf(MEMBER_ID === undefined)("includes the test project for its member", async () => {
      const visible = await lookupVisibleProjects(serviceBundle().apiClient, MEMBER_ID ?? 0, [username]);

      expect(visible.has(projectId)).toBe(true);
    });

    it.skipIf(NON_MEMBER_ID === undefined)("does not include the test project for a user without a role in it", async () => {
      const visible = await lookupVisibleProjects(serviceBundle().apiClient, NON_MEMBER_ID ?? 0, [username]);

      expect(visible.has(projectId)).toBe(false);
    });

    it("is empty for a user id that does not exist", async () => {
      expect((await lookupVisibleProjects(serviceBundle().apiClient, UNKNOWN_USER_ID, [username])).size).toBe(0);
    });
  });

  describe("task ids", () => {
    it.each(["getTask", "getTaskTags", "getAllComments", "getAllSubtasks"])(
      "%s answers HTTP 403 for a task id that does not exist",
      async (method) => {
        const err = await rejection(serviceBundle().apiClient.call(method, { task_id: MISSING_TASK_ID }));

        expect(err).toBeInstanceOf(AuthError);
        expect((err as AuthError).code).toBe(403);
      },
    );

    it.skipIf(FOREIGN_TASK_ID === undefined).each(["getTask", "getTaskTags", "getAllComments", "getAllSubtasks"])(
      "%s answers the same HTTP 403 for a task of a project the caller has no role in",
      async (method) => {
        const err = await rejection(serviceBundle().apiClient.call(method, { task_id: FOREIGN_TASK_ID }));

        expect(err).toBeInstanceOf(AuthError);
        expect((err as AuthError).code).toBe(403);
      },
    );

    it("a batch with a denied item releases nothing of it: the whole response is 403, or that item is an error", async () => {
      const client = serviceBundle().apiClient;
      const calls = [
        { method: "getMyProjects", params: {}, id: 1 },
        { method: "getTask", params: { task_id: MISSING_TASK_ID }, id: 2 },
      ];

      let outcome: "whole response refused" | "item refused";
      try {
        const answers = await client.batch(calls);
        const denied = answers.find((answer) => answer.index === 2);
        expect(denied?.ok).toBe(false);
        if (denied?.ok === false) expect(denied.error.code).toBe(403);
        outcome = "item refused";
      } catch (err) {
        expect(err).toBeInstanceOf(AuthError);
        expect((err as AuthError).code).toBe(403);
        outcome = "whole response refused";
      }
      // The server handles both; which one this Kanboard does is worth knowing.
      process.stderr.write(`[kanboard-mcp integration] a denied batch item: ${outcome}\n`);
    });
  });

  describe("projects by name", () => {
    it("getProjectByIdentifier and getProjectByName answer false for a project that does not exist", async () => {
      const client = serviceBundle().apiClient;

      expect(await client.call<unknown>("getProjectByIdentifier", { identifier: "NOSUCHPROJECTZZZ" })).toBe(false);
      expect(await client.call<unknown>("getProjectByName", { name: "no such project zzz 2147483000" })).toBe(false);
    });
  });

  describe("me in a search", () => {
    it("is the API caller: assignee:me returns only tasks assigned to the service account", async () => {
      const bundle = serviceBundle();
      const me = Number((await bundle.apiClient.call<{ id: number | string }>("getMe")).id);

      const rows = await bundle.handler.searchTasks({ project_id: projectId, query: "assignee:me" });

      for (const row of rows) expect(row.owner_id).toBe(me);
    });

    it.skipIf(MEMBER_ID === undefined)("a numeric value is compared with the user id", async () => {
      const rows = await serviceBundle().handler.searchTasks({ project_id: projectId, query: `assignee:${String(MEMBER_ID)}` });

      for (const row of rows) expect(row.owner_id).toBe(MEMBER_ID);
    });
  });
});
