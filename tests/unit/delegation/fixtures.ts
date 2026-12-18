/**
 * The Kanboard of the delegated-mode tests (spec S37), for the fake with ACL
 * (`./fake-kanboard-acl.ts`).
 *
 * Projects:
 * - P1 "Alpha": the service account, Anna (direct member), Dora (disabled,
 *   direct member), Paula (an ordinary account with its own token).
 * - P2 "Beta": the service account, Bert (only through a group), Paula.
 * - P3 "Gamma": the service account only.
 * - P4 "Delta": Anna and Carla, WITHOUT the service account.
 * - P5 "Epsilon": closed; the service account and Anna.
 *
 * So Anna may see P1 through this server (never P4: the service account is not
 * in it; never P5: it is closed), Bert P2, Carla nothing.
 *
 * Every text of a project carries a marker, so that one pattern proves that
 * nothing of another project is in a result: `ALPHA-OPEN`, `BETA-SECRET`,
 * `GAMMA-SECRET`, `DELTA-SECRET`, `CLOSED-SECRET`. Comments above the
 * application role "User" carry `MANAGER-ONLY` / `ADMIN-ONLY`.
 *
 * Not a test file itself (no `.test.ts`).
 */

import type { AclData, AclTask, AclUser } from "./fake-kanboard-acl.js";

export const SERVICE: AclUser = { id: 90, username: "lotse-svc", token: "svc-token-never-log-0123456789", name: "Lotse Service" };

/** Listed as delegates, and refused by what Kanboard says about them. */
export const MANAGER_SERVICE: AclUser = { id: 92, username: "manager-svc", token: "manager-token-never-log-0001", name: "Manager Service", role: "app-manager" };
export const ADMIN_SERVICE: AclUser = { id: 93, username: "admin-svc", token: "admin-token-never-log-0002", name: "Admin Service", role: "app-admin" };
export const NO_ROLE_SERVICE: AclUser = {
  id: 94,
  username: "norole-svc",
  token: "norole-token-never-log-0003",
  name: "No Role Service",
  getMe: ({ role: _role, ...rest }) => rest,
};
export const INACTIVE_FLAG_SERVICE: AclUser = {
  id: 95,
  username: "flag-svc",
  token: "flag-token-never-log-0004",
  name: "Flag Service",
  getMe: (raw) => ({ ...raw, is_active: "0" }),
};
export const RENAMED_SERVICE: AclUser = {
  id: 96,
  username: "renamed-svc",
  token: "renamed-token-never-log-0005",
  name: "Renamed Service",
  getMe: (raw) => ({ ...raw, username: "someone-else" }),
};

/** Every account the operator listed in `KANBOARD_MCP_HTTP_DELEGATE_USERS`. */
export const DELEGATES = [SERVICE, MANAGER_SERVICE, ADMIN_SERVICE, NO_ROLE_SERVICE, INACTIVE_FLAG_SERVICE, RENAMED_SERVICE].map(
  (user) => user.username,
);

/** An ordinary Kanboard user with a token of its own: not a delegate. */
export const PAULA: AclUser = { id: 12, username: "paula", token: "paula-token-never-log-9876543210", name: "Paula Plain" };

export const ANNA: AclUser = { id: 11, username: "anna", token: "anna-token-never-used-here", name: "Anna Alpha" };
export const BERT: AclUser = { id: 22, username: "bert", token: "bert-token-never-used-here", name: "Bert Beta" };
export const CARLA: AclUser = { id: 33, username: "carla", token: "carla-token-never-used-here", name: "Carla Delta" };
export const DORA: AclUser = { id: 44, username: "dora", token: "dora-token-never-used-here", name: "Dora Disabled", active: false };

/** A user id Kanboard does not know. */
export const UNKNOWN_PERSON = 999_999;

export const P1 = 1;
export const P2 = 2;
export const P3 = 3;
export const P4 = 4;
export const P5 = 5;

export const ALPHA_NAME = "Alpha ALPHA-OPEN";
export const BETA_NAME = "Beta BETA-SECRET";
export const GAMMA_NAME = "Gamma GAMMA-SECRET";
export const DELTA_NAME = "Delta DELTA-SECRET";
export const EPSILON_NAME = "Epsilon CLOSED-SECRET";

/** Nothing of this may ever be in a result for Anna. */
export const NOT_FOR_ANNA = /BETA-SECRET|GAMMA-SECRET|DELTA-SECRET|CLOSED-SECRET|MANAGER-ONLY|ADMIN-ONLY/;

/** Nothing of this may ever be in a result for Bert. */
export const NOT_FOR_BERT = /ALPHA-OPEN|GAMMA-SECRET|DELTA-SECRET|CLOSED-SECRET|MANAGER-ONLY|ADMIN-ONLY/;

/** Any project data at all: for callers who may see nothing. */
export const ANY_PROJECT_DATA = /ALPHA-OPEN|BETA-SECRET|GAMMA-SECRET|DELTA-SECRET|CLOSED-SECRET|MANAGER-ONLY|ADMIN-ONLY/;

/** Long ago: a due date that makes an open task overdue. */
const PAST = 1_600_000_000;

function fullTask(id: number, projectId: number, marker: string, extra: Partial<AclTask>): AclTask {
  return {
    id,
    projectId,
    title: `task ${String(id)} ${marker}`,
    tags: [`tag-${String(id)}-${marker}`],
    comments: [{ id: id * 10 + 1, userId: extra.ownerId ?? ANNA.id, text: `comment on ${String(id)} ${marker}` }],
    subtasks: [{ id: id * 10 + 5, title: `step of ${String(id)} ${marker}`, userId: extra.ownerId ?? ANNA.id }],
    ...extra,
  };
}

/** A fresh copy of the data: tests change it freely. */
export function dataset(): AclData {
  const viewer = "project-viewer";
  const member = "project-member";
  const services = Object.fromEntries(
    [MANAGER_SERVICE, ADMIN_SERVICE, NO_ROLE_SERVICE, INACTIVE_FLAG_SERVICE, RENAMED_SERVICE].map((u) => [u.id, viewer]),
  );
  return {
    users: [
      { ...SERVICE },
      { ...MANAGER_SERVICE },
      { ...ADMIN_SERVICE },
      { ...NO_ROLE_SERVICE },
      { ...INACTIVE_FLAG_SERVICE },
      { ...RENAMED_SERVICE },
      { ...PAULA },
      { ...ANNA },
      { ...BERT },
      { ...CARLA },
      { ...DORA },
    ],
    groups: [{ id: 7, members: [BERT.id] }],
    projects: [
      { id: P1, name: ALPHA_NAME, identifier: "ALPHA", users: { [SERVICE.id]: viewer, [ANNA.id]: member, [DORA.id]: member, [PAULA.id]: member, ...services } },
      { id: P2, name: BETA_NAME, identifier: "BETA", users: { [SERVICE.id]: viewer, [PAULA.id]: member }, groups: { 7: member } },
      { id: P3, name: GAMMA_NAME, identifier: "GAMMA", users: { [SERVICE.id]: viewer } },
      { id: P4, name: DELTA_NAME, identifier: "DELTA", users: { [ANNA.id]: member, [CARLA.id]: member } },
      { id: P5, name: EPSILON_NAME, identifier: "EPSILON", active: false, users: { [SERVICE.id]: viewer, [ANNA.id]: member } },
    ],
    tasks: [
      {
        ...fullTask(101, P1, "ALPHA-OPEN", { ownerId: ANNA.id, creatorId: ANNA.id, due: PAST }),
        comments: [
          { id: 1011, userId: ANNA.id, text: "comment on 101 ALPHA-OPEN" },
          { id: 1012, userId: PAULA.id, text: "note for managers MANAGER-ONLY", visibility: "app-manager" },
          { id: 1013, userId: PAULA.id, text: "note for administrators ADMIN-ONLY", visibility: "app-admin" },
        ],
      },
      // Assigned to the service account: what "me" would return if Kanboard resolved it.
      fullTask(102, P1, "ALPHA-OPEN", { ownerId: SERVICE.id, creatorId: SERVICE.id, due: PAST }),
      fullTask(103, P1, "ALPHA-OPEN", { ownerId: BERT.id, creatorId: ANNA.id }),
      fullTask(104, P1, "ALPHA-OPEN", { ownerId: ANNA.id, closed: true }),
      fullTask(201, P2, "BETA-SECRET", { ownerId: BERT.id, creatorId: BERT.id, due: PAST }),
      // Anna's own task, in a project she may not see through this server.
      fullTask(202, P2, "BETA-SECRET", { ownerId: ANNA.id, creatorId: BERT.id, due: PAST }),
      fullTask(301, P3, "GAMMA-SECRET", { ownerId: ANNA.id, due: PAST }),
      fullTask(401, P4, "DELTA-SECRET", { ownerId: ANNA.id, due: PAST }),
      fullTask(501, P5, "CLOSED-SECRET", { ownerId: ANNA.id, due: PAST }),
    ],
  };
}
