# Tools reference

Kanboard MCP exposes **42 tools across 9 groups**: 14 read-only, 28 writing. Over HTTP 41 are registered (`attach_file_to_task` is not); with `--read-only`, and always in [delegated mode](#delegated-mode), the 14 read tools. Every tool input is validated by a strict Zod schema before any HTTP call. Every output is parsed and reshaped into a stable, type-safe contract — Kanboard's per-version response shape variations are absorbed at the boundary.

This page lists every tool, its required inputs, the optional inputs you'll actually use, and any special semantics. For the canonical schema (every optional field, every refinement), see `src/tools/<tool-name>.ts` — those files are the source of truth.

## Conventions

- **Access** — `read-only`: the tool only reads from Kanboard (MCP annotation `readOnlyHint: true`); these are the only tools registered with `KANBOARD_MCP_READ_ONLY=true` / `--read-only`. `writing`: the tool changes Kanboard. `writing, destructive`: it removes or overwrites something (`destructiveHint: true`).
- **Required** — must be present, otherwise validation fails before any HTTP call.
- **Common optional** — the optional fields you'll actually reach for. Most tools accept additional Kanboard-specific fields; check the source for the full list.
- **Confirm-gated** — tools that delete or remove data refuse to execute without `confirm: true` in the input. This is enforced at the schema layer.
- **Project context** — for tools that accept `project_id`, the value can be omitted if `.kanboard.yaml` resolves it via walk-up (stdio only; over HTTP `project_id` or `project_identifier` is required). Explicit input always wins.
- **Paging** — every list tool takes `limit` and `offset` and returns `total`. Without `limit`, a list returns its default page over HTTP and the whole list over stdio; see [Read results](#read-results).
- **Delegated mode** — over HTTP a service account may read on behalf of a person; what changes for each read tool is in [Delegated mode](#delegated-mode).

---

## Project Management (8 tools)

| Tool | Access | Required | Common optional | Notes |
|------|--------|----------|-----------------|-------|
| `list_projects` | read-only | — | `limit` (default 100 over HTTP; all over stdio), `offset` | The **active** projects in which the caller has a role, directly or through a group (Kanboard's `getMyProjects`; closed projects are not listed): `{ projects, total, limit, offset }`. Kanboard refuses `getMyProjects` to the application token: `FORBIDDEN` in app mode |
| `get_project` | read-only | exactly one of `project_id`, `project_identifier`, `project_name` | — | `{ project }`. By identifier or name, a missing and an inaccessible project are both `NOT_FOUND`; by `project_id` with a personal token both are `FORBIDDEN` ([Errors](./errors.md#a-task-or-project-that-does-not-exist)) |
| `create_project` | writing | `name` | `identifier`, `description`, `owner_id`, `start_date`, `end_date`, `email` | Dates: see [below](#project-dates) |
| `update_project` | writing, destructive | `project_id` | `name`, `description`, `identifier`, `owner_id`, `start_date`, `end_date`, `email` | Partial update — only fields you pass are changed. Dates: see [below](#project-dates) |
| `delete_project` | writing, destructive | `project_id`, `confirm: true` | — | Confirm-gated |
| `add_project_user` | writing | `project_id`, `user_id` | `role` | `role` ∈ `project-manager`, `project-member` (default), `project-viewer` |
| `remove_project_user` | writing, destructive | `project_id`, `user_id`, `confirm: true` | — | Confirm-gated |
| `list_project_users` | read-only | `project_id` | `limit` (default 100 over HTTP; all over stdio), `offset` | `{ users: [{ user_id, username }], total, limit, offset }`; `username` holds Kanboard's display name (full name, or the login without one) |

Project results never contain the project's public-access `token`, nor the `public_board` / feed URLs that embed it. `url` is `{ board, list }`, both absolute.

### Project dates

`start_date` and `end_date` of a project are days, without a time or a timezone. `get_project` and `list_projects` return them as `YYYY-MM-DD`, or `null`. `create_project` and `update_project` take:

| Input | Stored |
|-------|--------|
| `"2026-11-30"` | That day |
| `"2026-11-30T17:00"` | That day; the time is dropped |
| `"2026-11-30T20:59:00Z"`, `"2026-11-30T21:59:00+01:00"`, `1796072340` (epoch seconds) | The day of that moment in [your Kanboard timezone](#task-dates): 1 December in Tokyo, 30 November in New York. The server asks for the timezone first (`getTimezone`, one more call) |
| `null` | No date: `update_project` clears the field, `create_project` leaves it out. Epoch `0` means the same |

- Anything else is a `VALIDATION_ERROR`, as for [task dates](#task-dates), and nothing is written.
- Up to 0.4.1 `create_project` stored epoch seconds as text (`1795996800`). Such a date is returned as its UTC day (`2026-11-30`); any other text that is not a day is returned as `null`.

## Column Management (5 tools)

| Tool | Access | Required | Common optional | Notes |
|------|--------|----------|-----------------|-------|
| `list_columns` | read-only | `project_id` | `limit` (default 100 over HTTP; all over stdio), `offset` | `{ columns, total, limit, offset }` ordered by position |
| `create_column` | writing | `project_id`, `title` | `task_limit`, `description` | New column appends to the end |
| `update_column` | writing, destructive | `column_id` | `title`, `task_limit`, `description` | Partial update |
| `move_column` | writing | `column_id`, `position` | — | `position` is 1-based |
| `delete_column` | writing, destructive | `column_id`, `confirm: true` | — | Confirm-gated — also deletes tasks in that column on the Kanboard side |

## Swimlane Management (5 tools)

| Tool | Access | Required | Common optional | Notes |
|------|--------|----------|-----------------|-------|
| `list_swimlanes` | read-only | `project_id` | `limit` (default 100 over HTTP; all over stdio), `offset` | Active swimlanes, `{ swimlanes, total, limit, offset }` |
| `create_swimlane` | writing | `project_id`, `name` | `description` | |
| `update_swimlane` | writing, destructive | `swimlane_id` | `name`, `description` | Partial update |
| `move_swimlane` | writing | `swimlane_id`, `position` | — | `position` is 1-based |
| `delete_swimlane` | writing, destructive | `swimlane_id`, `confirm: true` | — | Confirm-gated |

## Task Management (11 tools)

| Tool | Access | Required | Common optional | Notes |
|------|--------|----------|-----------------|-------|
| `search_tasks` | read-only | `query`; `project_id` / `project_identifier`, or `all_projects: true` | `assigned_to_me`, `limit` (default 25 over HTTP; all over stdio), `offset` | Kanboard search syntax; see [below](#search_tasks) |
| `list_tasks` | read-only | `project_id` | `status_id` (default `1` = open; `0` = closed), `limit` (default 25 over HTTP; all over stdio), `offset` | `{ tasks, project_id, status_id, total, limit, offset }` |
| `get_task` | read-only | `task_id` | `include`: `["comments"]`, `["subtasks"]` or both | The task (see [Task results](#task-results)); with `include`, also `comments` (first 25, as `list_comments` returns them) and `subtasks` (first 100), in the same call. A missing task is `FORBIDDEN` with a personal token, `NOT_FOUND` with the application token and in delegated mode ([Errors](./errors.md#a-task-or-project-that-does-not-exist)) |
| `list_my_tasks` | read-only | over stdio a project: `project_id` / `project_identifier` (or `.kanboard.yaml`); over HTTP nothing | `project_id` / `project_identifier`, `limit` (default 25 over HTTP; all over stdio), `offset` | Open tasks assigned to the caller: in one project (Kanboard query `assignee:me status:open`), or over HTTP without a project in every project the caller may see; see [below](#list_my_tasks). In app mode there is no user behind `me`, and the result means nothing. In delegated mode the person's: `status:open assignee:<person id>` |
| `list_overdue_tasks` | read-only | — | `scope` (`mine` default, `all`, `project`), `project_id` / `project_identifier` (for `project`), `limit` (default 25 over HTTP; all over stdio), `offset` | Open tasks whose due date has passed: `{ tasks, total, limit, offset }`, and `unenriched` when Kanboard's overdue list names tasks the caller cannot read in full (see [below](#list_overdue_tasks)). `all` calls Kanboard's `getOverdueTasks`, which needs an administrator or the application token (`FORBIDDEN` otherwise); in delegated mode it means the person's visible projects |
| `create_task` | writing | `project_id`, `title` | `column_id`, `swimlane_id`, `owner_id`, `category_id`, `color_id`, `priority` (0–3), `description`, `date_due`, `date_started`, `tags` (array of strings), `score`, `reference` | All defaults from `.kanboard.yaml` apply when fields are omitted. Dates: see [below](#task-dates) |
| `update_task` | writing, destructive | `task_id` | `title`, `description`, `color_id`, `owner_id`, `creator_id`, `date_due`, `category_id`, `score`, `priority`, `reference`, `tags`, `date_started` | Partial update — reassigns owners, edits content. Column and swimlane: `move_task_position`; open / closed: `close_task`, `reopen_task`. Dates: see [below](#task-dates) |
| `delete_task` | writing, destructive | `task_id`, `confirm: true` | — | Confirm-gated |
| `close_task` | writing | `task_id` | — | Sets `is_active=0` — archives off the active board, preserved (not deleted). Reversible via `reopen_task` |
| `reopen_task` | writing | `task_id` | — | Sets `is_active=1` — restores a closed task to the active board. Inverse of `close_task` |
| `move_task_position` | writing | `task_id`, exactly one of `column_id` / `column_name` | `project_id` / `project_identifier`, `swimlane_id` (default: `.kanboard.yaml`, else the first active swimlane), `position` (default 1) | `position` is 1-based within the destination column; `column_name` is matched case-insensitively |

### Task dates

`date_due` and `date_started` of `create_task`, `update_task` and every entry of `create_tasks_batch`:

| Input | Meaning |
|-------|---------|
| `"2026-11-30"` | Midnight (00:00) of that day in your Kanboard timezone |
| `"2026-11-30T17:00"`, `"2026-11-30 17:00:00"` | That local time in your Kanboard timezone |
| `"2026-11-30T17:00:00+01:00"`, `"2026-11-30T16:00:00Z"`, `1796054400` (epoch seconds) | That exact moment |
| `null` | No date: `update_task` clears the field, the create tools leave it out. Epoch `0` means the same |

- **Your Kanboard timezone** is the one your Kanboard user has set, else the one of Kanboard's application settings (in app mode always the latter): the timezone in which Kanboard shows you its dates. It holds for every date without an offset, in all three tools.
- A write with a date is sent as a JSON-RPC batch that starts with `getTimezone`: Kanboard reads the dates of a lone call, and of the first item of a batch, in the application's timezone, whatever the user has set. An exact moment costs one more round trip: the server asks for the timezone before (`getTimezone`), to convert it. A write without a date, or one that only clears dates, is sent without `getTimezone`.
- Dates are stored to the minute; seconds are dropped. In the hour that is repeated when clocks go back, the local time stands for two moments, and Kanboard stores one of them (the first, with 1.2.59; the second, with 1.2.50), so an exact moment in that hour can be an hour off.
- A local time in the hour that is skipped when clocks go forward is not refused, although no clock shows it: Kanboard 1.2.50 stores it one hour later (`2027-03-28 02:30` in Europe/Berlin becomes 03:30). An exact moment never falls into that hour.
- Anything else is a `VALIDATION_ERROR`, and nothing is written, in `create_tasks_batch` none of the tasks: another format, a day that is not in the calendar or a time that is not on the clock (`2026-02-30`, `25:00`), a date before 1970 or an epoch in milliseconds.

### `search_tasks`

- `query` (required, 1–500 characters, trimmed) is sent to Kanboard's `searchTasks` unchanged: `status:open`, `status:closed`, `assignee:<name>`, `assignee:me` (not in delegated mode: see below), `creator:<name>`, `due:<today`, `column:"In progress"`, `swimlane:<name>`, `category:<name>`, `tag:<name>`, `id:<n>`, or free text matched against the title. Kanboard always restricts the search to the given project.
- One project: `project_id` or `project_identifier` (or `.kanboard.yaml` in stdio). All your projects: `all_projects: true` — searches every project returned by `getMyProjects`, all in one JSON-RPC batch, **at most `KANBOARD_MCP_ALL_PROJECTS_MAX` projects over HTTP (default 50, 1 to 200), 20 over stdio**; with more, the call fails with `VALIDATION_ERROR` before any search and asks for a project (over HTTP: `VALIDATION_ERROR [search_tasks]: all_projects searches at most 50 projects (KANBOARD_MCP_ALL_PROJECTS_MAX); you are a member of 51. Pass project_id or project_identifier instead.`). `all_projects` cannot be combined with `project_id` / `project_identifier` (`VALIDATION_ERROR`). The limit is the one of [`list_my_tasks`](#list_my_tasks) without a project, and so is the cost.
- `assigned_to_me: true` keeps the tasks whose `owner_id` is your own user id (from `getMe`; in delegated mode the person's id from the header), after the search; the query is not rewritten.
- In delegated mode a query that uses `me` (`assignee:me`, `creator:me`, `subtask:assignee:me`, in any spelling Kanboard could read as `me`) is refused with `VALIDATION_ERROR`: Kanboard would read it as the service account. Use `assigned_to_me: true`.
- Result: `{ tasks, total, limit, offset, project_id, query }` (`project_id` is `null` with `all_projects`). Without `limit`: the first 25 matches over HTTP, every match over stdio (`limit: null`), as for every other list.

### `list_my_tasks`

- With `project_id` or `project_identifier` (or, over stdio, the project of `.kanboard.yaml`): the open tasks of that project assigned to the caller, Kanboard query `assignee:me status:open` (delegated mode: `status:open assignee:<person id>`). Unchanged since 0.4.0.
- Over HTTP without a project (0.4.1): the open tasks assigned to the caller in **every project the caller may see** — the caller's active projects (`getMyProjects`); in delegated mode the projects the person shares with the service account. One `searchTasks(<project>, "status:open assignee:<user id>")` per project, all in one JSON-RPC batch. The user id is the caller's own (`getMe`, asked at the same time as the projects) or, in delegated mode, the person's from the header: Kanboard's `me` is never sent.
- The result is checked before anything is returned: every row must be assigned to that user id and carry the project of its search, and every search must succeed. Otherwise the call fails (`UPSTREAM_ERROR [searchTasks]: …`) and returns no task: never a partial list.
- At most `KANBOARD_MCP_ALL_PROJECTS_MAX` projects (default 50, 1 to 200; [Configuration](./configuration.md)), the limit of `search_tasks` with `all_projects`. With more, the call fails before any search: `VALIDATION_ERROR [list_my_tasks]: without project_id or project_identifier, list_my_tasks searches at most 50 projects (KANBOARD_MCP_ALL_PROJECTS_MAX); you are a member of 51. Pass project_id or project_identifier instead.` In delegated mode the projects counted are the visible ones.
- Over stdio a call without a project still takes the project of `.kanboard.yaml`, as before; nothing searches several projects there.
- Result: `{ tasks, total, limit, offset }`, tasks of all projects sorted by task id, `total` over all of them; without `limit` the first 25 over HTTP. Each task has its `project_id` and `project_name`.
- All the searches of one call come back as ONE answer of Kanboard, so they must fit the cap of one answer: a quarter of `KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB`, 6 MiB with the default. A row of `searchTasks` is about 1 KB plus its description; 6 MiB hold some thousands of open tasks. Above it the call fails with `UPSTREAM_ERROR … Kanboard's answer is larger than this server reads …`: pass a project, or raise the budget with the memory ([Size the memory](../how-to/deploy-http-transport.md#size-the-memory)).
- What it costs, measured against the fake Kanboard of the tests for a caller in 36 projects with an open task in each (`tests/unit/delegation/list-my-tasks.all-projects.test.ts`):

  | Mode | Round trips | Kanboard calls |
  |---|---|---|
  | 2 (personal token) | 3: `getMe` and `getMyProjects` together, 1 batch of 36 `searchTasks`, 1 enrichment batch | 63: 1 + 1 + 36 + 25 `getTaskTags` |
  | 3, membership cached | 3: `getMyProjects`, 1 batch of 36 `searchTasks`, 1 enrichment batch | 88: 1 + 36 + 25 `getTaskTags` + 25 `getTask` + 1 `getProjectUsers` |
  | 3, cache miss | 5: the membership lookup (`[getMe, getMyProjects]`, 36 `getProjectUserRole`) first | 126: 38 more |

  The enrichment is that of every task list ([below](#kanboard-calls-per-tool-call)): one `getTaskTags` per task of the page (25), in delegated mode one `getTask` per task after it, and one `getProjectUsers` per project of the page whose creator is no assignee in the result (one in this measurement). An empty result makes no enrichment call.
- What it costs in memory, measured with the defaults (24 MiB budget, 6 MiB per answer; Node.js 24.12, macOS arm64, heap limit 512 MB, idle server 22.5 MiB heap in use) for 36 projects whose batch of searches is ONE answer of 5.5 MiB (1,440 open tasks, rows of 0.7 KB with descriptions of about 3.3 KB, one character outside Latin-1; `tests/unit/transports/http.all-projects-memory.test.ts`): one call reached about 62 MiB of heap above idle before collection and held 1.3 MiB once answered (the page of 25 tasks); four such calls at the same time, their answers not taken (four answers of 5.5 MiB are what the default budget lets requests hold together; a fifth would fail with `UPSTREAM_ERROR`), reached 75 to 134 MiB above idle before collection, held 1.3 MiB after it, and the process reached at most 485 MiB of resident memory. That is inside what the limits state for the defaults ([HTTP transport, Limits](./http-transport.md#limits)): the rows are only parsed, sorted and paged; only the page stays.

### `list_overdue_tasks`

- Kanboard's overdue calls answer short rows; the tool reads every task of the page in full by id, with names, tags and an absolute `url` ([Task results](#task-results)).
- Kanboard's overdue list can name tasks of projects the caller cannot read in full: an administrator's `scope: "all"` covers every project, and an assignment stays after its user left the project. Such tasks do not fail the list: when Kanboard refuses the reading of the page with 403, or its id search does not return a task of it, each project of the page is read on its own, and the tasks of a project that cannot be read are returned under `unenriched`, with Kanboard's overdue fields only: `{ id, project_id, title, date_due, owner_id, creator_id }`. Over stdio the projects that are not asked for any more are listed there too: every refused project is an HTTP 403, and after several of them the [pace](../explanation/retry-and-redaction.md#the-pace-over-stdio) sends nothing for a while. So a task there can be one the caller may read; repeat the call later with `scope: "project"` to get it in full. Any other failure still fails the call.
- `unenriched` is present only when it has an entry. `total`, `limit` and `offset` count both lists: a page holds `tasks` and `unenriched` together. `tasks` stays sorted by task id; `unenriched` holds the rows project by project.
- In delegated mode there is no `unenriched`: a task that cannot be read in full fails the call, as every read does there.

## Batch Operations (1 tool)

| Tool | Access | Required | Common optional | Notes |
|------|--------|----------|-----------------|-------|
| `create_tasks_batch` | writing | `project_id`, `tasks` (array, 1–100) | — | All-or-nothing **input validation**; **per-task** result reporting from Kanboard. See [The batch architecture](../explanation/the-batch-architecture.md) |

Each entry in `tasks[]` accepts the same fields as `create_task` minus `project_id` (which is shared at the top level).

## Subtask Management (4 tools)

| Tool | Access | Required | Common optional | Notes |
|------|--------|----------|-----------------|-------|
| `list_subtasks` | read-only | `task_id` | `limit` (default 100 over HTTP; all over stdio), `offset` | `{ subtasks, task_id, total, limit, offset }` ordered by position |
| `create_subtask` | writing | `task_id`, `title` | `user_id`, `time_estimated`, `time_spent`, `status` | |
| `update_subtask` | writing, destructive | `subtask_id`, `task_id` | `title`, `status`, `user_id`, `time_estimated`, `time_spent` | `status` ∈ `0` (todo), `1` (in progress), `2` (done) |
| `delete_subtask` | writing, destructive | `subtask_id`, `confirm: true` | — | Confirm-gated |

## Comment Management (4 tools)

| Tool | Access | Required | Common optional | Notes |
|------|--------|----------|-----------------|-------|
| `list_comments` | read-only | `task_id` | `limit` (default 25 over HTTP; all over stdio), `offset` | `{ comments, total, limit, offset, task_id }`, oldest first; see [below](#list_comments) |
| `create_comment` | writing | `task_id`, `content` | `reference`, `visibility` (`app-user` default, `app-manager`, `app-admin`) | The author is the caller (from `getMe`); there is no `user_id` input. Kanboard refuses `getMe` to the application token, so in app mode this tool answers `FORBIDDEN [getMe]` |
| `update_comment` | writing, destructive | `comment_id`, `content` | — | Kanboard restricts edits to the comment's author |
| `delete_comment` | writing, destructive | `comment_id`, `confirm: true` | — | Confirm-gated |

### `list_comments`

Each comment: `{ id, task_id, user_id, username, name, date_creation, date_modification, comment }`. `name` is the author's display name (full name, or the username without one); `user_id`, `username` and `name` are `null` for a comment without an author. Dates are ISO 8601. The author's e-mail and avatar path are never returned.

Kanboard filters comments by your application role: an `app-user` sees only comments with visibility `app-user`, an `app-manager` all but `app-admin`. Hidden comments are not in `comments` nor in `total` (the task's `nb_comments` counts all of them). In delegated mode the caller is the service account, an `app-user`: every person sees only `app-user` comments.

## Attachment Management (2 tools)

| Tool | Access | Required | Common optional | Notes |
|------|--------|----------|-----------------|-------|
| `attach_file_to_task` | writing | `task_id`, `filename`, exactly one of `file_path` (string) or `content_base64` (string) | — | 5 MB hard cap, enforced at the schema layer before any read or upload. Not registered over HTTP (it reads the server's disk) |
| `delete_task_file` | writing, destructive | `file_id`, `confirm: true` | — | Confirm-gated |

## Lookups (2 tools)

| Tool | Access | Required | Common optional | Notes |
|------|--------|----------|-----------------|-------|
| `list_categories` | read-only | `project_id` | `limit` (default 100 over HTTP; all over stdio), `offset` | `{ categories, total, limit, offset }` |
| `list_tags` | read-only | `project_id` | `limit` (default 100 over HTTP; all over stdio), `offset` | `{ tags: [{ id, name, project_id, color_id }], total, limit, offset }`; `color_id` is `null` for a tag without a color. The tags defined in the project; Kanboard's global tags are not listed. Filter with the [`search_tasks`](#search_tasks) query `tag:<name>`; set with `tags` in `update_task`, which replaces the task's tags (`[]` removes all) |

## Delegated mode

Over HTTP, a listed service account may read on behalf of a person ([Delegated mode reference](./delegated-mode.md)). Such a request has the 14 read tools only. Each answers only about the active projects that the service account and the person share; something outside them answers `NOT_FOUND: Task <id> not found.` or `NOT_FOUND: Project not found.`, exactly like something that does not exist. A person who shares no project gets `FORBIDDEN` on every call. `total`, paging and `all_projects` count visible projects only.

| Tool | What changes |
|------|--------------|
| `list_projects` | Only the visible projects |
| `get_project` | A project outside the visible ones is `NOT_FOUND: Project not found.`, by id, identifier or name |
| `list_columns`, `list_swimlanes`, `list_categories`, `list_tags`, `list_project_users` | The project must be visible |
| `list_tasks` | The project must be visible |
| `search_tasks` | The project must be visible; `all_projects` searches the visible projects (at most `KANBOARD_MCP_ALL_PROJECTS_MAX`, default 50); `assigned_to_me` uses the person's id; `me` in the query is refused (`VALIDATION_ERROR`) |
| `list_my_tasks` | The person's open tasks: `status:open assignee:<person id>`, in the given project (it must be visible) or, without a project, in every visible project (at most `KANBOARD_MCP_ALL_PROJECTS_MAX`) |
| `list_overdue_tasks` | `mine`: the person's overdue tasks in the visible projects; `all`: every overdue task of the visible projects; `project`: that project, if visible. Never `unenriched` |
| `get_task` | The task's project must be visible, also for its tags, comments and subtasks |
| `list_comments`, `list_subtasks` | Released only when the task is in a visible project when they have been read |

---

## Read results

### Paging

Every list tool takes `limit` (1–100) and `offset` (≥ 0, default 0) and returns `total`, `limit` and `offset` next to its list. Kanboard's API has no paging: the server fetches the full list and returns a slice of it; `total` is the size of the full list. An `offset` past the end returns an empty list with the `total`. `limit` 0 or 101 is rejected. Task lists are sorted by task id, ascending.

Without `limit`, the default depends on the transport:

| Transport | List called without `limit` |
|-----------|-----------------------------|
| HTTP | One page: 25 items for task and comment lists (`search_tasks`, `list_tasks`, `list_my_tasks`, `list_overdue_tasks`, `list_comments`), 100 for every other list. The result's `limit` is that default; more pages exist while `offset + limit < total`. |
| stdio | The whole list from `offset`, as in 0.3.6 (a project with thousands of tasks comes back whole). The result's `limit` is `null`. |

With `limit`, both transports return the same page. `get_task` `include` keeps fixed caps in both transports: the first 25 comments and the first 100 subtasks.

The text content of every read tool is the JSON of its structured result.

### Task results

`get_task`, `list_tasks`, `list_my_tasks`, `list_overdue_tasks` and `search_tasks` return tasks with:

- every task field: `id`, `project_id`, `title`, `description`, `status`, `column_id`, `swimlane_id`, `owner_id`, `creator_id`, `category_id`, `color_id`, `position`, `priority`, `score`, `reference`, `tags`, `date_creation`, `date_modification`, `date_due`, `date_started`, `date_moved`, `date_completed` (ISO 8601 or `null`), `url`;
- the names next to the ids: `project_name`, `column_name`, `swimlane_name`, `category_name`, `owner_username`, `owner_name`, `creator_username`, `creator_name` (`null` when the id is unset). `*_name` is the name Kanboard displays: the full name, or the username when the user has none. `creator_username` is only known when the creator is also the assignee of a task in the same result (Kanboard's API gives a normal user no way to look up another user's login); otherwise it is `null` and `creator_name` comes from the project's member list;
- the counters `nb_comments`, `nb_subtasks`, `nb_completed_subtasks`, `time_estimated`, `time_spent`;
- `tags`: the task's tag names (from `getTaskTags`).

No result contains an e-mail address.

### Absolute URLs

`url` of a task and `url.board` / `url.list` of a project are always absolute. Kanboard's own value is kept when it is an absolute `http(s)` URL (Kanboard builds it from its `application_url` setting); when Kanboard returns none (search results, overdue rows) or a relative one, the server builds it from `KANBOARD_URL`:

- task: `<KANBOARD_URL>/?controller=TaskViewController&action=show&task_id=<id>&project_id=<project_id>`
- project: `<KANBOARD_URL>/?controller=BoardViewController&action=show&project_id=<id>` (board) and `…controller=TaskListController…` (list)

Note: a Kanboard without `application_url` builds its own URLs on `http://localhost/`; set `application_url` in Kanboard's settings.

### Kanboard calls per tool call

"Project check" is the `getProjectById` / `getProjectByIdentifier` call that validates the project (once per process in stdio, on every call over HTTP). A "batch" is one JSON-RPC batch request (one HTTP round trip); no batch is sent for an empty page.

The enrichment batch of a task list stays bounded however long the list is (an unpaged stdio list can hold thousands of tasks): one `searchTasks "id:..."` item asks for at most 100 ids, and one batch carries at most 500 items. A larger enrichment is split into `ceil(items / 500)` batches, sent one after the other; a failed item in any of them fails the tool call (`list_overdue_tasks` reads each project on its own after a 403 or a task the search did not return: see [above](#list_overdue_tasks)). For N tasks:

- tasks read by id (`get_task`, `list_tasks`, `list_overdue_tasks`): items = `ceil(N_p / 100)` `searchTasks` per project p + N `getTaskTags` + one `getProjectUsers` per project that needs it;
- `searchTasks` rows (`search_tasks`, `list_my_tasks`): items = N `getTaskTags` + one `getProjectUsers` per project that needs it.

Example: `list_tasks` over 250 tasks of one project = 3 + 250 items, 1 batch; over 1000 tasks = 10 + 1000 items, 3 batches. A page over HTTP (at most 100 tasks) is always 1 batch.

| Tool | Round trips |
|------|-------------|
| `get_task` | `getTask` + 1 batch (`searchTasks "id:<id>"`, `getTaskTags`, `getProjectUsers` when needed, the included comments / subtasks) |
| `list_tasks` | project check + `getAllTasks` + 1 batch (`searchTasks` by the page's ids, `getTaskTags` per task, `getProjectUsers` when needed) |
| `list_my_tasks` | project check + `searchTasks` + 1 batch (`getTaskTags` per task, `getProjectUsers` when needed). Over HTTP without a project: `getMyProjects` (and `getMe` at the same time, except in delegated mode) + 1 batch of `searchTasks` (one per project) + 1 batch; see [above](#list_my_tasks) |
| `list_overdue_tasks` | (project check) + the overdue call + 1 batch (`searchTasks` by ids per project, `getTaskTags` per task, `getProjectUsers` when needed) |
| `search_tasks` | project check + `searchTasks` + 1 batch; `getMe` once per handler with `assigned_to_me`. `all_projects`: `getMyProjects` + 1 batch of `searchTasks` (one per project, at most `KANBOARD_MCP_ALL_PROJECTS_MAX` over HTTP, 20 over stdio) + 1 batch |
| `list_comments`, `list_projects`, `get_project`, `list_subtasks` | 1 |
| `list_columns`, `list_categories`, `list_tags`, `list_swimlanes`, `list_project_users` | project check + 1 |

`getProjectUsers` is needed for a project when a task of the page has a creator who is not an assignee of the result.

In delegated mode the first tool call of a request may add the lookup of the person's projects (2 round trips, none on a cache hit), and the counts differ slightly: see [Delegated mode, Cost per request](./delegated-mode.md#cost-per-request).

---

## A note on `confirm: true`

Every `delete_*` tool and `remove_project_user` requires the literal value `true` in a top-level `confirm` field of the input. The Zod schema enforces it — without that field, the tool refuses to run and returns a structured error. Two reasons:

1. **Agent misfires.** LLMs occasionally misinterpret a prompt and fire a destructive call. Requiring an explicit confirmation gives the agent (and you, in the loop) a chance to catch it.
2. **No-recovery operations.** Most destructive operations are not recoverable from the API side. The schema-layer check is cheaper than a Kanboard backup.

This is a **schema-layer** check, not a runtime hint. It cannot be bypassed by setting `confirm: false` or omitting the field — both fail validation.

## See also

- [Configuration reference](./configuration.md) — for environment variables and `.kanboard.yaml`.
- [Delegated mode reference](./delegated-mode.md) — for reads on behalf of a person.
- [Errors](./errors.md) — for the shape of errors returned by tool calls.
- [The batch architecture](../explanation/the-batch-architecture.md) — for `create_tasks_batch` design rationale.
