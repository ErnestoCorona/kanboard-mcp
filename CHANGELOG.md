# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.6.2] — 2026-12-26

### Fixed

- **A write whose answer is dropped by the answer limits of the HTTP transport says that it may be stored.** Its error said `Repeat the call in a moment` or `Narrow the request`, although Kanboard had answered, so repeating a create could make a duplicate. Both texts now end with `The write may be stored: check before a retry` for a write. The texts of a read, the error code (`UPSTREAM_ERROR`) and the limits are unchanged ([Errors](./docs/reference/errors.md#codes)).
- **Refusals no longer make their own pause longer** (stdio). Requests that were under way when the pause after 6 refusals (HTTP 400, 401, 403, 404) began, and were refused too, each started that minute again. Now the pause lasts 1 minute from its beginning, as it already was for failures ([The pace over stdio](./docs/explanation/retry-and-redaction.md#the-pace-over-stdio)).
- **A `move_task_position` that was not sent keeps the columns and swimlanes the server remembers** (stdio). When the tool call was cancelled while its move waited, or the move was refused with `RATE_LIMITED`, the next call that needed these lists read them again: up to two more requests, just when Kanboard is to be spared. After a move that was sent and failed they are read again, as before.

## [0.6.1] — 2026-12-26

### Fixed

- **An answer with a PHP message in front of it is read.** When PHP shows its messages (`display_errors`), Kanboard can write a warning before the JSON of an answer, for example when a plugin fails on two requests at the same time. Such a call failed with `Server returned non-JSON response` although Kanboard had executed it, so repeating a create made a duplicate, and five of them in a row started a pause. Now the answer after the message is used, if it is complete and has the id of the request. The log says that something was skipped, without its text. Applies to stdio and HTTP ([Errors](./docs/reference/errors.md#codes)).
- **A write whose answer cannot be read says that it may be stored**: `The write may be stored: check before a retry` follows `Server returned non-JSON response` and the errors of an answer that does not belong to the request. Not added to a timeout, a network error, HTTP 5xx or the answer limits of the HTTP transport. The error code is unchanged (`UPSTREAM_ERROR`).

## [0.6.0] — 2026-12-24

### Added

- **Over stdio the server asks Kanboard at a pace that spares it.** At most 4 requests at a time, each until its answer has been read; 20 without waiting, then one per second. Nothing is sent for 1 minute after 5 failures in a row (no connection, timeout, HTTP 5xx) or 6 refusals in a short time (HTTP 400, 401, 403, 404), and after an HTTP 429 for as long as `Retry-After` says; pauses for failures double, and no pause is longer than 10 minutes. A request waits for its turn for up to 30 seconds. After that, or at once when it is known to take that long, it is refused with the new error code `RATE_LIMITED` and never sent, also not later; the message names the reason and how long to wait. A write that still waits when its client cancels the tool call is not sent either. When only the retry of a read is not sent, the call fails with what Kanboard answered to the try before. Many calls in a row take longer than before: 30 `get_task`, two requests each, about 40 seconds. The pace is per process, has no settings, and does not apply to the HTTP transport, which is unchanged ([The pace over stdio](./docs/explanation/retry-and-redaction.md#the-pace-over-stdio), [Errors](./docs/reference/errors.md#codes)).
- **`list_overdue_tasks` keeps its list when the pace stops it half-way** (stdio). While it reads the projects of a page one by one because Kanboard refused some of them, the projects it no longer asks for are listed under `unenriched`, like the refused ones. When the pace stops it for another reason, such as a Kanboard that is down, the call fails.
- **The stdio server tells the agent how to spare Kanboard** (`instructions` in the `initialize` result): make few calls at the same time, and stop after several errors.

## [0.5.1] — 2026-12-22

### Fixed

- **One failed answer of Kanboard no longer blocks a project until the server is restarted** (stdio). When the lookup of a project failed once, for example with `Server returned non-JSON response`, that error was cached with the project, and every tool that needs the project (`create_task`, `list_columns`, `list_project_users` and others) repeated it although Kanboard answered again. Such failures are not cached any more.
- **`create_comment`, `list_my_tasks` and the other tools that need the caller's id recover in the same way** when Kanboard was not reachable at the start of the server. Refused credentials (HTTP 401) stay cached in both cases, because Kanboard counts every try as a failed login.

## [0.5.0] — 2026-12-22

### Added

- **`list_tags`** — the tags defined in a project: `{ tags, total, limit, offset }` with `id`, `name`, `project_id` and `color_id` (`null` without a color). Input, paging, errors and delegated mode are those of `list_categories`; Kanboard's global tags are not listed. Read-only, so it is also registered with `--read-only`: 42 tools, 14 of them read tools. Tasks are filtered by a tag with the `search_tasks` query `tag:<name>` and tagged with `tags` in `update_task`, as before.

### Fixed

- **`date_due` and `date_started` of `create_task`, `create_tasks_batch` and `update_task` are stored** (GitHub issue #9). They were sent as epoch seconds, which Kanboard 1.2.x refuses for a task (`updateTask failed (Kanboard returned false …)`), so no task with a date could be written. They are now sent in Kanboard's own format. A date without an offset is local time, and one without a time is midnight, in the timezone of the Kanboard user, else of the application: the one Kanboard shows its dates in. Because Kanboard reads the dates of a lone call in the application's timezone and only those of later batch items in the user's, a write with a date goes in one batch that starts with `getTimezone`. A date with `Z` or an offset, and epoch seconds, are an exact moment: for these the server also asks for the timezone before the write, to convert them. Calls without a date, or that only clear dates, are sent without `getTimezone`. Limits: seconds are dropped, and in the hour that is repeated when clocks go back an exact moment can be stored an hour off ([Task dates](./docs/reference/tools.md#task-dates)).
- **`null` clears a date in `update_task`**, as its description says. It was dropped from the request, so a date could never be removed. On create it still means no date.
- **A task date that is not in the calendar is a `VALIDATION_ERROR`** (`2026-02-30` was read as 2 March), and so are other formats than `YYYY-MM-DD` and `YYYY-MM-DDTHH:MM[:SS]` with or without `Z` or an offset (`11/30/2026` was read in the timezone of this server), a date before 1970 and an epoch in milliseconds.
- **`start_date` and `end_date` of a project are stored and returned as days** (`YYYY-MM-DD`). They were sent as epoch seconds: `create_project` stored that number as text, `update_project` could store the day before, and `get_project` and `list_projects` returned `null` for a date set in Kanboard. A time is dropped; a date with `Z` or an offset, and epoch seconds, are stored as their day in the timezone of the Kanboard user, else of the application. `null` now clears the date in `update_project` (it was dropped from the request) and is accepted by `create_project`. Invalid dates are refused as for tasks. What earlier versions stored as epoch seconds is returned as its day; for these the results had an ISO 8601 time before ([Project dates](./docs/reference/tools.md#project-dates)).
- **`create_tasks_batch` names the tasks that failed** also when it answers that the dates of the created ones may be off, by index, title and error ([Errors](./docs/reference/errors.md#codes)).
- **`create_comment` and `list_my_tasks` work for a user without a timezone or language.** Kanboard answers `null` for what a user has never set, and `getMe` refused that answer (`getMe: response schema mismatch`), so every call that needs the caller's id failed.
- **The defaults of `.kanboard.yaml` apply to the project of that file only.** With a `project_id` or `project_identifier` of another project, `create_task`, `create_tasks_batch` and `move_task_position` still used its `default_column_id`, `default_swimlane_id`, `default_owner_id` and `default_category_id`: Kanboard then created nothing (`Task 0 created` was reported), or a task that no board shows. Now such a call leaves them out, and Kanboard picks the first column and swimlane of the project.
- **An answer of `0` is an error**: Kanboard gives it when it has created nothing.

## [0.4.1] — 2026-12-18

### Added

- **`list_my_tasks` without a project over HTTP** (personal token and delegated mode) — the open tasks assigned to the caller in every project the caller may see, in one call: the caller's active projects, in delegated mode the projects the person shares with the service account. One `searchTasks(<project>, "status:open assignee:<user id>")` per project, all in one JSON-RPC batch; the user id comes from `getMe` (asked at the same time as the projects) or, in delegated mode, from the header, and Kanboard's `me` is never sent. Every row must be assigned to that id and carry the project of its search, and every search must succeed, or the call fails without any task. The result is the one of 0.4.0, `{ tasks, total, limit, offset }`, with the tasks of all projects sorted by id, `total` over all of them and the first 25 without `limit`. Cost for 36 projects (measured against the fake Kanboard of the tests): 3 round trips with a personal token (63 JSON-RPC calls), in delegated mode 3 with the person's projects cached (88 calls) and 5 on a cache miss (126 calls); in memory, one call whose batch of searches is a 5.5 MiB answer peaked at about 62 MiB of heap above idle before collection and held 1.3 MiB once answered. With a project the tool behaves as before; over stdio a call without a project still takes the project of `.kanboard.yaml`.
- **`KANBOARD_MCP_ALL_PROJECTS_MAX`** (HTTP only; 1 to 200, default 50, written plainly) — the most projects one search over all of a caller's projects covers: `list_my_tasks` without a project and `search_tasks` with `all_projects: true`, which had a fixed limit of 20. A caller with more gets `VALIDATION_ERROR` naming the variable and both numbers (`… searches at most 50 projects (KANBOARD_MCP_ALL_PROJECTS_MAX); you are a member of 51. Pass project_id or project_identifier instead.`) before any search; in delegated mode the projects counted are the person's visible ones. All the searches of one call are one answer of Kanboard and must fit the cap of one answer (6 MiB with the default budget). The listening line names it (`all_projects_max`); `createHttpServer` takes it as `allProjectsMax`. Over stdio the limit stays 20.

### Fixed

- **Delegated mode: a failed search inside a batch of searches answered `INTERNAL_ERROR`.** When one search of `search_tasks` with `all_projects` (and now `list_my_tasks` without a project) failed and a later one succeeded, the delegated handler stumbled over the missing answer (`TypeError: rows is not iterable`) instead of reporting Kanboard's error. No task was returned either way; the call now fails with the error of the search, `UPSTREAM_ERROR [searchTasks]: …`, as with a personal token.

## [0.4.0] — 2026-12-18

### Added

- **HTTP transport** — `kanboard-mcp --transport http` (or `KANBOARD_MCP_TRANSPORT=http`) serves MCP over Streamable HTTP for a shared, multi-user server. stdio stays the default.
  - `POST /mcp`: stateless, always `application/json`, no SSE, no session id, exactly one JSON-RPC message per request (a batch answers `400`); `GET`/`DELETE /mcp` answer `405`. `GET /healthz` answers `{"status":"ok","name":"kanboard-mcp","version":"<x.y.z>"}` without credentials and without calling Kanboard. Both paths are matched exactly against the request target as it was sent; anything else answers `404`.
  - Credentials per request, never per process: `Authorization: Basic base64(<username>:<api_token>)`, the pair Kanboard's own JSON-RPC uses. A missing or malformed header answers `401` with `WWW-Authenticate`; `initialize` and `tools/list` make no call to Kanboard, and wrong credentials show up at the first tool call as `AUTH_FAILED`. `KANBOARD_USERNAME`, `KANBOARD_API_TOKEN` and `KANBOARD_AUTH_MODE` are not read (warning at start when set).
  - Each request gets its own Kanboard client, handler, MCP server and transport: no `getMe()` result, project context or cache is shared between callers.
  - Over HTTP `.kanboard.yaml` is not read (tools need `project_id` or `project_identifier`, else `VALIDATION_ERROR: Cannot resolve project context: project_id or project_identifier is required.`), and `attach_file_to_task`, which reads a path on the server's disk, is not registered.
  - Variables: `KANBOARD_MCP_HTTP_HOST` (default `127.0.0.1`), `KANBOARD_MCP_HTTP_PORT` (default `3001`), `KANBOARD_MCP_HTTP_ALLOWED_ORIGINS` (default none), `KANBOARD_MCP_HTTP_ALLOW_APP_MODE` (default `false`), `KANBOARD_MCP_HTTP_MAX_IN_FLIGHT` (1 to 256, default 32), `KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB` (8 to 4096, default 24). Every variable is checked before the port opens; an invalid value stops the start and is named, never repeated. The two numbers are written plainly: `05` or `64MB` stops the start.
  - Limits: 1 MiB per body, 10 s for the request head, 30 s for the whole request, 256 connections, 32 requests in flight (one more answers `503` with `Retry-After: 1`), 30 s for a client to take its answer, 24 MiB of Kanboard answers held by all requests together and 6 MiB in one answer. The heap in use is at most about requests in flight × 5.0 MiB + budget × 6.1 + 22 MiB, 328 MiB with the defaults (measured on Node.js 24.12, macOS, arm64: at most 307 MiB after a collection). A container limit has to cover the resident memory, not the heap: with the defaults and a 512 MiB heap it reached 1,039 MiB, so such a container needs at least 1.25 GiB. A small profile (8 requests in flight, budget 8 MiB, heap 192 MiB) was measured in a 384 MiB container on Linux with Node.js 22: a container peak of at most 192 MiB without a flood of request bodies, which no setting bounds, so only for a port that the trusted consumer alone can reach. The deploy how-to sizes heap and container. Details under Security.
  - Graceful shutdown on `SIGINT`/`SIGTERM`: requests in flight get 5 s, answers carry `Connection: close`, a second signal cuts every connection. The Kanboard calls of a request end with it: when its client disconnects or the grace period ends, the pending call is cancelled, not retried, and no further one is made.
  - One access line per request (`req_id`, `method`, `path`, `status`, `duration_ms`, `user`, `user_verified`; in delegated mode `on_behalf_of`, `delegated`, `refused`). `user` is the name the request claims; `user_verified` is `true` once Kanboard answered a call made with those credentials with HTTP 2xx in that request, `false` otherwise. Never a token, a header value or a body.
  - The listening line names `host`, `port`, `kanboard_url`, `allowed_origins`, `allow_app_mode`, `read_only`, `delegation`, `max_in_flight` and `upstream_budget_mb`.
- **Delegated mode ("on behalf of")** — with `KANBOARD_MCP_HTTP_DELEGATION=true`, a service account listed in `KANBOARD_MCP_HTTP_DELEGATE_USERS` sends its own `Authorization` and `X-Kanboard-On-Behalf-Of-User-Id: <numeric Kanboard user id>`; the server answers only what that person may see. Off by default.
  - What the person sees: the active projects of the service account in which Kanboard reports a role for the person (`getProjectUserRole`, direct or through a group). Looked up with the service account's token (one batch `[getMe, getMyProjects]`, one batch of `getProjectUserRole` per 500 projects) and remembered for at most `KANBOARD_MCP_HTTP_DELEGATION_CACHE_SECONDS` (0 to 60, default 60) per credentials and person.
  - Only the 13 read tools are registered for such a request, whatever `KANBOARD_MCP_READ_ONLY` says. Every read goes through one handler with an explicit allow-list of read calls, each with its check; anything else is refused. Data reached by a task id is released only when a lookup made after the read places the task in a visible project, and so are the errors of what was read by that id (Kanboard's error for a list, a row the schema refuses, a missing answer). Every item asked for in a batch must have its answer, or the call fails: a missing answer is never an empty list.
  - Not visible answers like does not exist: `NOT_FOUND: Task <id> not found.` / `NOT_FOUND: Project not found.`, the same bytes for a missing id, a project the person is not in and one the service account is not in. A 403 of one item of a batch is mapped by that item. An answer above the cap of one answer about one task, or about a project looked up by identifier or name, is `NOT_FOUND` too, also for one the person may see: the operator raises the budget when that hits tasks people work with (the server logs the cause). A person who shares no project with the service account (or an unknown id) gets `FORBIDDEN: the delegated user has no access to any project available to this server.` on every call.
  - "Me" is the person: `list_my_tasks` searches `status:open assignee:<person id>`, `assigned_to_me` filters by the person's id, and a search query that uses `me` (`assignee:`, `creator:`, `subtask:assignee:`, in every spelling Kanboard could read as `me`, including quoted values that start with the word `me`) is refused with `VALIDATION_ERROR`.
  - Fails closed: if the person's projects cannot be determined, the call fails; nothing falls back to the service account's view. The service account must be confirmed by Kanboard as active, listed exactly, with the application role `app-user`, and not the person itself.
  - Refused before any Kanboard call: the header while delegation is off (`403`) or from an account that is not listed (`403`), a listed account without the header (`403`), another spelling of a listed account in case, accents, trailing blanks or invisible format characters such as a soft hyphen, a zero-width space, a word joiner, a byte order mark or a bidirectional mark (`403`, `delegate_spelling`, with or without the header), the old header `X-Kanboard-On-Behalf-Of` and a value that is not one positive integer (`400`, `VALIDATION_ERROR`). The start is refused for a list that names `jsonrpc` in any such spelling, two accounts that differ only that way, or the same account twice.
- **Read-only mode** — `--read-only` or `KANBOARD_MCP_READ_ONLY=true` registers only the tools annotated `readOnlyHint: true`, for both transports. Any value other than `true`, `false` or empty stops the start, also in degraded mode, so a typo never leaves the write tools on.
- **`search_tasks`** — Kanboard's search syntax (`status:open`, `assignee:<name>`, `due:<today`, `column:<name>`, free text, …) in one project, or in all your projects with `all_projects: true` (at most 20, in one JSON-RPC batch); `assigned_to_me: true` keeps the tasks whose `owner_id` is yours; `query` 1 to 500 characters.
- **`list_comments`** — the comments of a task, oldest first: id, author's user id, username and display name, dates (ISO 8601) and text; never an e-mail address or avatar path. Kanboard's filter by the caller's application role applies.
- **Richer task results** — `get_task`, `list_tasks`, `list_my_tasks`, `list_overdue_tasks` and `search_tasks` return the names next to the ids (`project_name`, `column_name`, `swimlane_name`, `category_name`, `owner_username`, `owner_name`, `creator_username`, `creator_name`), the counters `nb_comments`, `nb_subtasks`, `nb_completed_subtasks`, `time_estimated`, `time_spent`, the task's tags and an absolute `url`, with one extra JSON-RPC batch per call (at most 100 ids per search and 500 items per batch). `creator_username` is `null` unless the creator is also the assignee of a task in the same result (no non-admin API gives another user's login). `get_task` takes `include: ["comments", "subtasks"]` to return the first 25 comments and 100 subtasks in the same call.
- **Paging on every list** — `limit` (1 to 100) and `offset`, and `total`, `limit`, `offset` in the result. Over HTTP a list without `limit` returns its first page (25 tasks or comments, 100 of anything else); over stdio it returns the whole list from `offset`, as in 0.3.6, with `limit: null`. Task lists are sorted by task id.
- **Absolute URLs** — task `url` and project `url.board` / `url.list` are always absolute: Kanboard's own value when it is an absolute http(s) URL, otherwise built from `KANBOARD_URL`.
- **MCP annotations on every tool** — `title`, `readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint: false`. Registration fails for a tool without annotations, and a test pins the annotations of each tool.
- **Registration options** — `registerTools(server, deps, { localFiles, readOnly })` chooses which tools are mounted; `ToolDeps.localConfig: false` turns off the `.kanboard.yaml` lookup and the process-wide project cache, `ToolDeps.pageByDefault` turns on default pages, `ToolDeps.actingUserId` names who "me" is.
- **Dockerfile** — `EXPOSE 3001`. The entrypoint and the stdio default are unchanged; start the HTTP transport by appending `--transport http`. No image `HEALTHCHECK` (it would fail for stdio users); the deploy how-to shows one for Compose.

### Changed

- **Breaking for clients that parse error text: stable error codes in tool results.** Every tool failure is now returned as a result with `isError: true` and a text `<CODE> [<method>]: <message>`, where `<CODE>` is one of `AUTH_FAILED`, `FORBIDDEN`, `NOT_FOUND`, `VALIDATION_ERROR`, `UPSTREAM_ERROR`, `TIMEOUT`, `CONFIG_ERROR` or `INTERNAL_ERROR`. The error classes' own code names changed with it: `API_ERROR` → `UPSTREAM_ERROR`, `AUTH_ERROR` → `AUTH_FAILED` or `FORBIDDEN`, `TIMEOUT_ERROR` → `TIMEOUT` (`NOT_FOUND`, `VALIDATION_ERROR`, `CONFIG_ERROR` unchanged). Until 0.3.6 a failed tool reached the client as the bare error message, through the MCP SDK's generic handling, without any code. A missing project context is now `VALIDATION_ERROR` and an unknown project `NOT_FOUND` (both were configuration errors). A Kanboard answer that does not match the expected shape is `UPSTREAM_ERROR`, not a validation error of the caller's input. An unexpected error is `INTERNAL_ERROR` with a fixed text; its details are only logged. See [Errors reference](./docs/reference/errors.md).
- **Breaking for clients that read project fields: `token` and the token-bearing URLs are gone.** Project results (`list_projects`, `get_project`) no longer contain the project's public-access `token`, and `url` is always `{ board, list }` (both absolute), without `public_board`, `rss_feed` or `ical_feed`. A plain string `url` of an older Kanboard becomes `url.board`.
- **Kanboard HTTP 401 and 403 are told apart.** The API client keeps the HTTP status on the `AuthError`: 401 is reported as `AUTH_FAILED`, 403 as `FORBIDDEN`. When `getMe()` fails because of a timeout or another Kanboard failure, that cause's code is reported instead of `AUTH_FAILED`. With a personal token Kanboard answers 403 also for a task or project id that does not exist, so that is `FORBIDDEN` (documented in the errors reference).
- **List results gain fields.** Every list result carries `total`, `limit` and `offset` next to its items; task results carry the names, counters and tags above. `limit` has no JSON-schema default any more: the default depends on the transport.
- **More Kanboard calls per read tool**: the enrichment batch (`searchTasks` by ids, `getTaskTags` per task, `getProjectUsers` when needed), one round trip per call up to 500 items. A stdio list without `limit` is still read whole and enriched in batches of 500 items.
- **Command line** — the arguments are parsed now (`--transport`, `--read-only`). An unknown argument is still ignored for stdio, as before, but reported on stderr (`Ignoring unknown argument: "<arg>".`); for HTTP it is refused with exit code 1.

### Fixed

- **Tags are read** (Kanboard task 6513). Task rows carry no tags, so `tags` was always `[]`; it now holds the task's tag names from `getTaskTags`.
- **`list_overdue_tasks` returns the overdue tasks.** Kanboard's overdue calls answer short rows (id, title, due date, project and people ids), which the task schema dropped one by one, so the list was always empty. The rows are now read in full by id, with names, tags and an absolute `url`. Kanboard's overdue list can name tasks of projects the caller cannot read in full (an administrator's `scope: "all"`, an assignment kept after leaving a project): instead of failing the whole list, each project is then read on its own, and the tasks of a project that cannot be read are returned under the new field `unenriched` with Kanboard's overdue fields only (`id`, `project_id`, `title`, `date_due`, `owner_id`, `creator_id`). In delegated mode such a task fails the call.
- **A task without description, colour or reference is returned.** Kanboard stores these as `NULL`; such a task was dropped from every list and failed `get_task`. `null` is now read as `""`.
- **A project looked up by identifier or name that Kanboard answers with `false` is `NOT_FOUND [<method>]: Project not found or not accessible.`** in every mode (`get_project` with `project_identifier` / `project_name`, and every tool that takes `project_identifier`). Kanboard gives that answer both for an unknown project and for one the caller may not access. Before, it was reported as a schema mismatch.
- **A date outside the range of a JavaScript `Date` no longer fails the whole answer.** A date column above 8,640,000,000,000 seconds made the date conversion throw (`RangeError: Invalid time value`): a tool that read such a task failed with an internal error, and one such task failed the whole list of its project. Such a value is now read as no date (`null`), like a negative one. The fault was in 0.3.6 as well, in both transports.
- **An empty or unknown `LOG_LEVEL` no longer ends the process with a stack trace of the logger library** (`default level:<value> must be included in custom levels`). The logger created while the modules load read the variable unchecked; it now falls back to `info` for such a value, and the configuration check reports it: over HTTP an empty `LOG_LEVEL` counts as unset and an unknown one stops the start with `[kanboard-mcp] fatal: Environment configuration is invalid:` naming `LOG_LEVEL`; over stdio either starts the server in degraded mode, and every tool call answers `CONFIG_ERROR` naming `LOG_LEVEL`. The fault was in 0.3.6 as well.
- **A malformed Kanboard answer no longer floods the log.** One warning was logged per dropped row, tag or member entry, and an answer can hold millions of them. Now at most 5 per decoded answer are logged one by one, followed by one line with how many were dropped in all. The fault was in 0.3.6 as well.

### Security

- **No server credentials over HTTP, no request-chosen target.** The Kanboard URL is fixed by `KANBOARD_URL`; no header changes where calls or credentials go. A redirect of the Kanboard endpoint is not followed over HTTP: the call fails with `UPSTREAM_ERROR … Kanboard answered with a redirect (HTTP <status>), which is not followed. KANBOARD_URL must be the final URL of the Kanboard instance.`, and the target is only logged (stdio still follows redirects).
- **The application API user `jsonrpc` is refused** over HTTP with `403` unless `KANBOARD_MCP_HTTP_ALLOW_APP_MODE=true`. **A request with an `Origin` header is refused** with `403` unless that origin is in `KANBOARD_MCP_HTTP_ALLOWED_ORIGINS`; no CORS headers are sent.
- **Strict Basic credentials**: canonical standard base64 only, valid UTF-8, no control characters and no U+FEFF anywhere (a leading byte order mark is no longer stripped), a non-empty username and token.
- **Bounded cost for callers with made-up credentials.** A body may hold at most 5,000 JSON values nested at most 64 levels; it is measured as text before it is parsed (`400`, code `-32600`), so 1 MiB of nested empty arrays (13.4 MiB of heap per request before) is never parsed. A string `id` longer than 256 characters answers `400`, and the answer does not repeat it. A request takes its place among the requests in flight before its body is measured and parsed; above the cap it answers `503` with its body unparsed, so there are never more parsed messages than requests in flight. The parsed message is emptied when its response closes.
- **Error texts are cut at 4,096 characters** (`… (truncated)`): the `message` of a JSON-RPC error (and its `data`) and each text of a tool result with `isError: true`. The MCP SDK repeats the value it refuses; a megabyte of escaped quotes as the `status` of `create_subtask` took 13.7 MiB of heap per request before. Successful results are never cut.
- **One request in flight per connection.** A pipelined request is not executed, and its connection is closed after the answer in flight; the 17th that arrives while that answer is still not out cuts the connection at once. A request that arrives when the previous answer is written but not out yet is served once it is out. Keep-alive clients that send one request after another are unaffected.
- **What Kanboard answers is bounded over HTTP.** Answers are read as a stream and counted byte by byte for the request that caused them, until its response closes: at most 6 MiB in one answer and 24 MiB for all requests in flight (`KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB`). Above either the tool call fails with `UPSTREAM_ERROR` (`Kanboard's answer is larger than this server reads (limit: 6 MiB per answer). Narrow the request: use a search, or a smaller project scope.` / `This server is holding too much Kanboard data for other requests right now. Repeat the call in a moment; narrow it (a search, a smaller project scope) if it keeps failing.`), and is not retried. Batches and the lookup of delegated mode are counted too. An answer is collected in one buffer that grows with it, never as one object per piece that arrives, so an answer sent a byte at a time does not cost far more heap than its size. An answer that stops arriving fails like one that never came: after `KANBOARD_TIMEOUT_MS` as `TIMEOUT`, when the connection breaks as a network error that a read retries. The default budget of 24 MiB is set by the costliest answer found, comments of escaped quotes with one character outside Latin-1: up to 6.1 MiB of heap per MiB held. Before, 32 calls of `list_comments` for a task with 100 comments of 65,000 characters, their answers not taken, ended a server with a 512 MB heap in under two seconds. stdio is unchanged.
- **No secrets or e-mail addresses in read results**: the project token and the URLs that carry it are dropped, and no result contains an e-mail address.
- **Logs**: the `Authorization` header is never passed to the logger, and the logger also redacts `authorization` fields (`req.headers.authorization` included).
- **Delegated mode only narrows** what the service account's token reads, never widens it, and a listed account never gets its own, unfiltered view through the server: see Added.

### Docs

- New: [HTTP transport reference](./docs/reference/http-transport.md), [Deploy the HTTP transport](./docs/how-to/deploy-http-transport.md) (npx, node, Docker, Compose with a `/healthz` healthcheck, memory sizing measured for the defaults and for a small profile in a 384 MiB container, TLS proxy, read-only for assistants, curl checks, troubleshooting), [Delegated mode reference](./docs/reference/delegated-mode.md), [Delegated identity](./docs/explanation/delegated-identity.md), [Serve an assistant on behalf of users](./docs/how-to/serve-an-assistant-on-behalf-of-users.md).
- [Configuration](./docs/reference/configuration.md): every variable of both transports with its default, range and the transport that reads it; validation timing per transport.
- [Errors reference](./docs/reference/errors.md) rewritten for the stable codes, with the answer-limit, redirect and delegated-mode texts, and what a missing task or project id answers per token.
- [Tools reference](./docs/reference/tools.md): read or write for each tool, paging per transport, task result fields, Kanboard calls per tool, delegated mode per read tool; required and optional inputs corrected (`add_project_user`, `update_project`, `update_swimlane`, `move_swimlane`, `update_task`, `move_task_position`, `delete_subtask`, `create_comment`, `attach_file_to_task`).
- Tool descriptions say that over HTTP a project needs `project_id` or `project_identifier`, and what "me" means in app and delegated mode.
- [Authentication modes](./docs/explanation/authentication-modes.md), [The access-control model](./docs/explanation/access-control.md), [Use application mode](./docs/how-to/use-app-mode-for-bots-and-ci.md): HTTP, delegated mode, `getMe()` that never stops the server, and the tools Kanboard refuses to the application token.
- README and the tutorial: the quick start no longer runs `npx @ernestocorona/kanboard-mcp selftest` (no such command; `npm run selftest` works in a checkout); `confirm: true` instead of `confirmation: true`; degraded mode instead of an exit on missing credentials; HTTP and delegated mode sections; test count.

## [0.3.6] — 2026-06-08

### Added

- **`close_task` and `reopen_task` tools** — close (archive, is_active=0) an active task off the board without deleting it, and reopen (is_active=1) a closed task. Reversible, so neither requires `confirm: true`. Tool count is now 39.

### Fixed

- **The server no longer crashes during credential-less introspection when placeholder credentials are _present but unreachable_.** The `KanboardHandler` constructor fires `getMe()` eagerly ("eager-but-non-fatal"): the failure is meant to surface lazily on the first `await getMe()`. But a registry that runs the server for introspection only (`initialize` + `tools/list`, never a tool call) never awaits it, so the rejected background promise was _unhandled_ — and Node ≥15 terminates the process by default. This is why Glama's Docker introspection failed with `Not connected`: with present-but-unreachable placeholder credentials (`KANBOARD_URL` → `ENOTFOUND`), `bootstrap()` takes the full path (degraded mode only triggers on _absent_ credentials), `getMe()` fires and rejects, and the server died mid-introspect. v0.3.5's lazy credential validation covered only the missing-creds path. The constructor now attaches a no-op `.catch()` to the stored promise so the background rejection is handled (no crash) while `getMe()` callers still receive the same promise and get the `AuthError` lazily. A regression test asserts no `unhandledRejection` fires when a failed `getMe()` is never awaited.

### Docs

- Clarified tool descriptions, routing hints, and accurate return shapes across 21 tools (round 2): `create_*`, `update_*`, `delete_*`, `move_*`, `add_project_user`, `list_my_tasks`, and others. No runtime behavior change.

## [0.3.5] — 2026-06-07

### Changed

- **The server now serves `initialize` and `tools/list` without requiring valid Kanboard credentials (lazy credential validation).** MCP registries and inspectors (e.g. Glama) enumerate a server's tools by running it *without* the operator's secrets; previously the server exited at startup before registering any tool, so credential-less enumeration captured zero tools (Glama's API returned `tools: []`). Now, when credentials are missing or invalid, `bootstrap()` enters a degraded mode: it emits a prominent stderr warning, registers all 37 tools so `tools/list` works, and fails every tool **call** with a clear `CONFIG_ERROR` until the environment is fixed. Operators running with valid credentials see no change. (`BootstrapResult` gains `parsedEnv: ParsedEnv | null` and `configError: ConfigError | null`.)

### Docs

- Clarified the tool descriptions for `update_project`, `update_task`, and `update_subtask`: partial-update semantics (only the fields you pass change; validation runs before any write), routing to the correct tool for out-of-scope operations (e.g. `move_task_position`, `add_project_user` / `remove_project_user`, `create_column` / `move_column`, `delete_project`), and accurate return shapes (`{ ok: true, project_id }`, `{ ok: true, task_id }`, `{ subtask_id, task_id }`). No runtime behavior change.

### Meta

- Added `glama.json` declaring the repository maintainer, enabling Glama MCP registry ownership.

Tool count remains 37. Test count is now 1002 (up from 982) with new degraded-mode coverage.

## [0.3.4] — 2026-05-19

### Fixed

- **Eight MCP tools were exporting empty JSON Schemas to clients via `tools/list`** (`update_task`, `update_project`, `update_swimlane`, `update_column`, `update_subtask`, `attach_file_to_task`, `move_task_position`, `get_project`). Root cause: a top-level Zod `.refine()` on each `inputSchema` wraps the `ZodObject` in `ZodEffects`, and the MCP SDK's `normalizeObjectSchema()` only unwraps `ZodObject.shape`. Clients without schema info would serialize numeric arguments as strings, which then failed server-side Zod validation. Cross-field predicates moved to handler-side `ValidationError` throws with byte-identical message text. A regression guard in `tests/unit/tools/index.test.ts` asserts `inputSchema._def.typeName === "ZodObject"` for all eight tools so the anti-pattern cannot silently return.

## [0.3.3] — 2026-05-11

### Added

- **Multi-arch Docker image** published to `ghcr.io/ernestocorona/kanboard-mcp`. Built for `linux/amd64` and `linux/arm64` via a dedicated `.github/workflows/docker.yml` (independent from the npm release pipeline — failures in one do not block the other). Runtime is `node:22-alpine` and runs as the non-root `node` user. Stdio transport remains the same — clients invoke `docker run -i --rm` with env vars passed through.

### Docs

- New how-to: [Debug with MCP Inspector](./docs/how-to/debug-with-mcp-inspector.md) — recipes for launching the [official MCP Inspector](https://github.com/modelcontextprotocol/inspector) against npm, Docker, and a local checkout. Covers the mandatory `--` flag-separator (the Inspector CLI consumes `-e` and `-y` for its own use and must be told where its args end), app-mode setup, and a Common-Issues table mapping symptoms to fixes.
- New explanation: [The access-control model](./docs/explanation/access-control.md) — why authorization is delegated entirely to Kanboard's project ACL, what that means in practice for single-user setups vs the v0.4 multi-tenant story, and a Common-Confusions Q&A (no per-tool restrictions at the MCP layer, no in-protocol privilege escalation, token rotation = process restart).
- README — new "Why Kanboard MCP" bullets for hard per-request timeouts (`AbortSignal.timeout()` configurable via `KANBOARD_TIMEOUT_MS`) and out-of-the-box MCP Inspector support. New Security bullet on Kanboard-ACL delegation linking to the explanation doc.
- README — new "Debugging with MCP Inspector" subsection inside Development, with the ready-to-paste launch command (including the required `--`).
- README — new Docker row in the Installation methods table and a "Run with Docker" subsection with the MCP-client JSON config snippet for the GHCR image.
- README — two new reproducible GIFs (`assets/demo.gif`, `assets/setup.gif`), generated via VHS tape scripts committed alongside (`assets/*.tape` + `assets/*.sh`). Demo GIF anchors the "What it looks like" section; setup GIF anchors the "60-second quick start" section.
- README — `npx` prominence: step 2 of the quick start now leads with "Recommended path: `npx`", a new "Why `npx`?" blockquote explains the fetch-cache-run model, and the Installation methods table is prefaced with a "Just want it working?" callout pointing at the `npx` row.
- Roadmap — Docker image moved from v0.4 to v0.3.x (now shipped). v0.4 retains HTTP/SSE transport and multi-tenant per-user authentication via headers.

No functional changes to the runtime MCP server. Tool count remains 37, test count remains 982/982.

## [0.3.2] — 2026-05-08

### Internal

- Switch release pipeline from static `NPM_TOKEN` to npm OIDC trusted publisher (`release.yml`). The workflow now requests a short-lived OIDC token from GitHub Actions and authenticates via npm's trusted-publisher registry — no static auth secrets in CI. Future releases require only `git tag vX.Y.Z && git push --tags`.
- Replace `gitleaks/gitleaks-action@v2` in `ci.yml` with a direct `gitleaks detect` install + run. The action's `<first-commit>^..HEAD` revision range fails on initial-push events ("unknown revision" since the first commit has no parent). Direct invocation scans full history regardless of push event shape.

No functional changes to the runtime MCP server. Tool count remains 37, test count remains 982/982.

## [0.3.1] — 2026-05-06

### Added

- `delete_column` — destructive MCP tool for permanent column removal. Confirm-gated via `confirm: z.literal(true)` + `assertConfirmed("delete_column", ...)`. Resolves `project_id` via `getColumn` for resolver invalidation (NFR-9). Mirrors the `delete_swimlane` pattern.
- `KanboardHandler.removeColumn(column_id)` — JSON-RPC wrapper for Kanboard's `removeColumn` method (wire param `column_id`). Closes the column-deletion gap that left v0.3.0's integration tracker drain warn-only.

### Changed

- `tests/integration/_helpers/cleanup.ts` columns tier now actually deletes via `handler.removeColumn` (was warn-only in v0.3.0). The `afterAll` drain in `kanboard.int.test.ts` integrates columns into the FK-ordered tier sequence (comments → files → subtasks → tasks → swimlanes → columns → projects) using the standard `drainTier` helper.
- Total registered MCP tools 36 → 37 (`allTools` array in `src/tools/index.ts`). Tool-count assertions in `tests/unit/tools/index.test.ts` and `tests/unit/transports/bootstrap.test.ts` updated.

### Fixed

- Closes the warn-only branch in the integration `afterAll` cleanup (verify-report SUGGESTION 1 from v0.3.0). Spec scenario "afterAll calls delete_task × N and delete_column × M" now fully exercised — no more deferred column-cleanup branch.

### Docs

- README — new "Troubleshooting" section documents the pre-existing `tsx`/`npx` exit-code propagation quirk (`process.exit(1)` may not propagate through the tsx wrapper, so `scripts/preflight.sh` may report exit 0 even when `npm run selftest` failed internally). Workaround: re-run preflight 2–3 times before publish, or check the script output explicitly for `selftest pass`. Not specific to kanboard-mcp (verify-report SUGGESTION 2 from v0.3.0).

### Reference

SDD change: `mcp-kanboard-v0.3.1-removecolumn-patch` (engram topic family `sdd/mcp-kanboard-v0.3.1-removecolumn-patch/*`). Condensed mini-cycle — single-batch apply addressing v0.3.0 verify-report suggestions.

## [0.3.0] — 2026-05-06

### Breaking changes — input renames (no aliases)

- `update_task` — input field `id` removed; replaced by `task_id`. Strict-mode Zod rejects the legacy `id` as an unknown property. The Kanboard wire param remains `id`; the handler remaps `task_id → id` at the transport boundary.
- `update_subtask` — input field `id` removed; replaced by `subtask_id`. Same wire remap pattern as `update_task`.
- `add_comment` → `create_comment`. The tool registry now exposes only `create_comment`. Internal exports renamed `addCommentTool → createCommentTool`, `AddCommentInput → CreateCommentInput`. `add_project_user` is retained intentionally (relationship-creation semantics, not entity-creation).

Pre-publish window with zero external users — no deprecation period, no alias layer.

### Added — 11 new tools (25 → 36)

- **Destructive (6, all confirm-gated via `confirm: z.literal(true)`):** `delete_task`, `delete_project`, `delete_subtask`, `delete_comment`, `delete_task_file`, `remove_project_user`. Each refuses to act without explicit `confirm: true`. `delete_project` and `remove_project_user` invalidate the project resolver cache on success.
- **Swimlane CRUD (4):** `create_swimlane`, `update_swimlane`, `move_swimlane`, `delete_swimlane`. Mirrors the column tool pattern: project resolution via `.kanboard.yaml`, at-least-one-field refine on update, project-scoped resolver invalidation on success. `delete_swimlane` is confirm-gated.
- **Comment symmetry (1):** `update_comment` — input `{comment_id, content}`. Handler remaps `comment_id → id` for the Kanboard wire.

### Changed

- `create_tasks_batch` — each item now accepts the full `create_task` field set. Added optional `creator_id`, `score`, `date_started`, `tags`, `reference` (mirrors `create_task` types and nullability). `date_started` flows through `isoToEpoch` exactly like `date_due`. Forwarded as-is to the handler — no coercion.
- `list_overdue_tasks` — vestigial `.refine(() => true)` no-op removed. Behavior identical for all valid inputs (`scope: mine | all | project`).

### Internal

- `assertConfirmed(toolName, confirm)` helper centralizes confirm gating for all 7 destructive tools (`src/shared/confirm.ts`). Throws `ValidationError` when `confirm !== true`. Belt-and-suspenders defence against direct handler calls bypassing Zod.
- `KanboardHandler` gains 13 typed methods: `removeTask`, `removeProject`, `removeSubtask`, `removeComment`, `removeTaskFile`, `removeProjectUser`, `getSwimlane`, `addSwimlane`, `updateSwimlane`, `changeSwimlanePosition`, `removeSwimlane`, `updateComment`, `closeTask` (Phase 9 board-hygiene helper).
- `tests/integration/_helpers/cleanup.ts` — per-suite tracker (`CreatedResources` Sets for tasks/subtasks/comments/files/columns/swimlanes/projects) + `drainTier(label, ids, deleteFn)` helper. File-level `afterAll(60_000)` in `kanboard.int.test.ts` drains each FK tier concurrently via `Promise.allSettled` (subtasks → tasks → comments → files → swimlanes → columns → projects). Failures are logged warn-only and never re-throw.
- `scripts/cleanup-sandbox.ts` — repo-resident sandbox drain script. Dual safety gate (project name matches `/sandbox|test/i` AND each entity name starts with `[TEST-`). Idempotent. Drains `[TEST-` tasks (active + closed). Columns require manual cleanup (no `removeColumn` handler in v0.3.0).
- `scripts/preflight.sh` — pre-publish gate: `rm -rf node_modules package-lock.json && npm install && npm run selftest`.
- `.npmignore` extended defensively (`scripts/`, `tests/`, `.kanboard.yaml`, `.env`). The `package.json` `files` whitelist already restricts the published bundle to `dist/`, `README.md`, `LICENSE`, `CHANGELOG.md`, and the two `.example` files.
- Total registered MCP tools 25 → 36 (`allTools` array in `src/tools/index.ts`).
- Unit test suite expanded by 100+ cases across the new tools, helper, schema edits, and tracker. Tool-count assertion bumped to 36 in `tests/unit/tools/index.test.ts` and `tests/unit/transports/bootstrap.test.ts`.

### Reference

SDD change: `mcp-kanboard-v0.3.0-public-ready` (engram topic family `sdd/mcp-kanboard-v0.3.0-public-ready/*`).

## [0.2.6] — 2026-05-05

### Added

- `create_project` — input gains optional `start_date`, `end_date`, and `email` fields (W9 / FR-05). Dates accept ISO 8601 strings or Unix epoch seconds (converted via the existing `isoToEpoch` helper); emails are validated via Zod. Tool description updated.

### Changed

- **BREAKING**: `list_users` tool removed and replaced with `list_project_users` (W14 / FR-W14). The previous tool called Kanboard's admin-only `getAllUsers`, returning HTTP 403 for `app-manager` and `app-user` roles. The new tool calls the user-scoped `getProjectUsers(project_id)`, accepts `project_id` / `project_identifier` / `.kanboard.yaml` fallback (matches the `list_columns` pattern), and works for non-admin roles. Output shape: `{ user_id: number; username: string }[]` sorted by `user_id`.
- `move_task_position` — when `column_name` matches multiple columns with the same title, the resolver now throws `API_ERROR` listing the matched column IDs so callers can disambiguate by `column_id` (W10 / FR-11). Previously a silent first-match was returned, which could move a task to the wrong column on boards with duplicate titles.
- `move_task_position` — when `column_name` does not match any column in the project, the resolver now throws `NOT_FOUND` instead of `VALIDATION_ERROR` (W11 / FR-11). The error code now correctly distinguishes "your input is malformed" from "your input is well-formed but the column doesn't exist on the server".

### Fixed

- `.kanboard.yaml` walk-up resolver now stops at the git root (a directory containing `.git`, file or directory — handles git worktrees and submodules) in addition to `$HOME` and the filesystem root (W7 / FR-02). Prevents the resolver from picking up an unrelated yaml in a parent repo in monorepo or nested-repo setups. Yaml-existence check still runs first at every level, so a yaml colocated with `.git` at the repo root is still picked up correctly.
- `selftest` no longer calls the admin-only `getAllProjects()` method — switched to `getMyProjects()` (same method as the production `list_projects` tool). Selftest now passes for `app-manager` and `app-user` roles (W15).

### Security

- Logger `redactionPaths` extended with `password` (top-level / flat) and `*.password` (any 1-level nested key) (W13 / NFR-Logging). Closes the gap where flat `{ password: "..." }` payloads or non-`auth`/`credentials`-prefixed nested passwords would have leaked verbatim. Existing `auth.password` and `credentials.password` paths kept for explicit clarity.

### Internal

- `Resolvers.resolveColumnIdByName` reworked: `Array.find` → `Array.filter`, now branches into 1-match (return) / >1-match (`KanboardApiError`) / 0-match (`NotFoundError`) paths.
- `KanboardHandler.createProject` signature extended with the 3 new optional input fields.
- 27 new unit test cases across `logger`, `kanboard-yaml`, `resolvers`, `create-project`, `move-task-position`. Total unit test suite: 834 → 861.

## [0.2.5] — 2026-05-05

### Added

- `update_project` — rename, change description, owner, start/end dates, or email after project creation.
- `create_column` — add a column to a project board with optional WIP limit and description.
- `update_column` — update a column's title, WIP limit, or description (at least one field required).
- `move_column` — reorder a column to a new 1-based position on the project board.

### Changed

- `move_task_position` — `position` is now optional (defaults to `1` = top of column). Callers that always pass `position` are unaffected (backward compatible).

### Internal

- `KanboardHandler` gains 5 new methods: `updateProject`, `getColumn`, `addColumn`, `updateColumn`, `changeColumnPosition`. Total typed methods 27 → 31.
- Total registered MCP tools 21 → 25 (`allTools` array in `src/tools/index.ts`).
- 51 new unit test cases (handler + tool layers). Total unit test suite: 783 → 834.
- Resolver invalidation contract (NFR-9): `create_column`, `update_column`, and `move_column` all invalidate the project resolver cache on the success path via `deps.resolvers.invalidate(project_id)`.

## [0.1.0] — 2026-05-01

### Added

- **21 MCP tools** covering 7 functional groups:
  - Projects: `list_projects`, `get_project`, `create_project`, `add_project_user`
  - Task CRUD: `list_tasks`, `get_task`, `create_task`, `update_task`, `move_task_position`
  - Personal workflow: `list_my_tasks`, `list_overdue_tasks`
  - Batch creation: `create_tasks_batch` (JSON-RPC 2.0 batch, up to 100 tasks per call)
  - Attachments: `attach_file_to_task` (file path or raw base64, max 5 MB)
  - Comments/subtasks: `add_comment`, `create_subtask`, `update_subtask`, `list_subtasks`
  - Lookups: `list_columns`, `list_categories`, `list_users`, `list_swimlanes`
- **Dual auth mode**: `personal` (acts as the authenticated Kanboard user) and `app` (global service token using the `jsonrpc` system user). Mode selected via `KANBOARD_AUTH_MODE` env var (defaults to `personal`).
- **`.kanboard.yaml` walk-up resolver**: walks from `process.cwd()` to `$HOME`, picks up the first `.kanboard.yaml` found. Supports `project_id` (numeric) XOR `project_identifier` (string) plus optional default column, swimlane, owner, and category IDs. Config is cached for the process lifetime.
- **Lazy project existence validation** (FR-30): the first tool call that consumes a project ID resolves and validates the project via `getProjectById`. Result cached for the process lifetime. Non-existent project returns `NOT_FOUND` with a hint pointing at the config source.
- **`getMe()` identity cache** (FR-29): populated once per process on first need. Used by `add_comment` to inject `user_id` automatically. Cache failure surfaces as `AuthError` — no silent fallback.
- **Retry policy for idempotent reads**: up to 2 retries on HTTP 429/502/503/504 and network errors. Exponential backoff: 300 ms then 900 ms. Mutations are never retried.
- **Configurable request timeout**: 15 s default via `AbortSignal.timeout()`. Override with `KANBOARD_TIMEOUT_MS` (positive integer ms). Timeout surfaces as `TIMEOUT_ERROR`.
- **Stable error codes**: `NOT_FOUND`, `VALIDATION_ERROR`, `AUTH_ERROR`, `API_ERROR`, `TIMEOUT_ERROR`, `CONFIG_ERROR` — consistent across all tools.
- **Date normalization**: all Unix-epoch-seconds fields in Kanboard responses (`date_creation`, `date_due`, etc.) are converted to ISO 8601 strings at the handler boundary. Tool inputs accepting dates (`date_due`, `date_started`) convert ISO 8601 to epoch seconds before sending.
- **Type coercion**: integer IDs coerced from string-or-number; FK fields where Kanboard returns `"0"` or `""` coerced to `null`; boolean-ish `"0"`/`"1"` fields coerced to `boolean`.
- **Pino structured logging**: all output to stderr only. Token redaction covers `apiToken`, `req.headers.authorization`, `*.token`, `*.secret`, `credentials.apiToken`. A dedicated unit test verifies the token literal never appears verbatim in any emitted log line.
- **`npm run selftest`**: smoke-tests credentials and connectivity without starting the full MCP server. Checks `getVersion()`, `getMe()` (personal mode only), and `getAllProjects()`. All output to stderr; exit code 0 = pass.
- **Integration test harness**: gated behind `RUN_INTEGRATION=1` + `KANBOARD_TEST_PROJECT_ID`. Aborts before any mutation if the target project's name does not contain `"sandbox"` or `"test"`. Created entities prefixed `[TEST-{ISO-timestamp}]`; cleanup in `try/finally`.
- **Unit test suite**: 708 tests covering handler methods, tool layers, api-client retry/timeout/redaction/error-mapping, config loading, YAML resolution, and constants.
- **TypeScript strict mode**, `tsup` ESM bundle, target Node 22, shebang injected into output bundle. Binary name: `kanboard-mcp`.

### Changed

- `list_overdue_tasks` now accepts a `scope` parameter (`mine` | `all` | `project`); the literal 4th branch from spec FR-13 (`getOverdueTasksByUser`) is omitted because that JSON-RPC method does not exist in the Kanboard API.
- `attach_file_to_task` accepts `content_base64` as an alternative to `file_path` (Zod XOR refine). The `filename` field is now required (no basename fallback).
- `create_task`, `update_task`, `create_tasks_batch` now accept dates as ISO 8601 strings or Unix epoch seconds; conversion to epoch happens at the tool layer before the API call.
- `.kanboard.yaml` resolution now eagerly validates that the project exists, returning a friendly `ConfigError` with a source-aware hint instead of an opaque API error.

### Security

- API token is never included in any error message or log output — only the env var name is referenced.
- No destructive tools (`delete_*`, `remove_*`) in v1 — all write operations are additive or in-place updates only.
- Integration test suite refuses to run against a project that does not have `"sandbox"` or `"test"` in its name.
- Logger redaction expanded to cover `*.secret` and `credentials.apiToken` paths.

### Known Limitations

- Integration tests against a live Kanboard instance have not been executed; OQ-01 (JSON-RPC batch support) is verified by harness but pending real-instance confirmation.
- 7 backlog items deferred to v0.2 — see `v0.2-backlog.md`.

[0.6.2]: https://github.com/ErnestoCorona/kanboard-mcp/releases/tag/v0.6.2
[0.6.1]: https://github.com/ErnestoCorona/kanboard-mcp/releases/tag/v0.6.1
[0.6.0]: https://github.com/ErnestoCorona/kanboard-mcp/releases/tag/v0.6.0
[0.5.1]: https://github.com/ErnestoCorona/kanboard-mcp/releases/tag/v0.5.1
[0.5.0]: https://github.com/ErnestoCorona/kanboard-mcp/releases/tag/v0.5.0
[0.4.1]: https://github.com/ErnestoCorona/kanboard-mcp/releases/tag/v0.4.1
[0.4.0]: https://github.com/ErnestoCorona/kanboard-mcp/releases/tag/v0.4.0
[0.3.1]: https://github.com/ErnestoCorona/kanboard-mcp/releases/tag/v0.3.1
[0.3.0]: https://github.com/ErnestoCorona/kanboard-mcp/releases/tag/v0.3.0
[0.2.6]: https://github.com/ErnestoCorona/kanboard-mcp/releases/tag/v0.2.6
[0.2.5]: https://github.com/ErnestoCorona/kanboard-mcp/releases/tag/v0.2.5
[0.1.0]: https://github.com/ErnestoCorona/kanboard-mcp/releases/tag/v0.1.0
