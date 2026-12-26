# Errors reference

Every tool call either succeeds with a typed result or fails with an error result that starts with a stable code. This page documents the error result, the codes, and which failures are retried.

---

## The error result

When a tool fails, it returns the standard MCP tool result with `isError: true` and one text item:

```json
{
  "isError": true,
  "content": [
    { "type": "text", "text": "<CODE> [<method>]: <message>" }
  ]
}
```

- `<CODE>` is one of the codes below. It is stable across versions: branch on it, not on the message.
- `[<method>]` names the Kanboard JSON-RPC method (for example `getTask`) or the tool (for example `delete_task`) that failed. It is left out when there is none: `<CODE>: <message>`.
- `<message>` is for people and agents to read. Its wording may change.

To read the code, match `^([A-Z_]+)(?: \[[^\]]*\])?: ` against the text.

There is no `structuredContent` on an error result.

## Codes

| Code | When | Retry? |
|------|------|--------|
| `AUTH_FAILED` | Kanboard rejected the credentials (HTTP 401: wrong username or token), or the server's `getMe` call failed for them. | No: fix the credentials. |
| `FORBIDDEN` | Kanboard refused the operation for an authenticated user (HTTP 403: no access to that project or procedure). With a personal token also a task or project id that does not exist: see [below](#a-task-or-project-that-does-not-exist). In [delegated mode](#delegated-mode): the account may not delegate, or the person shares no project with it. | No. |
| `NOT_FOUND` | The entity does not exist, as far as Kanboard says so: a column name, a project identifier or name (which also covers a project the caller has no access to: see the note below), and with the application token a task or project id. In [delegated mode](#delegated-mode) also anything the person may not see. | No. |
| `VALIDATION_ERROR` | The input was rejected before or by a tool check: a missing `project_id` / `project_identifier`, `confirm: true` missing on a destructive tool, mutually exclusive fields, a file over the size cap, a date that cannot be parsed, `all_projects` (and, over HTTP, `list_my_tasks` without a project) over more projects than `KANBOARD_MCP_ALL_PROJECTS_MAX` (default 50; 20 over stdio), `me` in a search in delegated mode. | No: fix the input. |
| `UPSTREAM_ERROR` | Any other Kanboard failure: a JSON-RPC error response, a write that Kanboard answered with `false`, HTTP 404 of the JSON-RPC endpoint (wrong `KANBOARD_URL`), HTTP 429 (Kanboard's own answer, not `RATE_LIMITED`), HTTP 5xx, a network error, a malformed response. Over HTTP also a redirect of the Kanboard endpoint and an answer above the limits of the server (see the notes below). In delegated mode also a failed lookup of the person's projects, and a list whose tasks changed while it was read. | Reads are already retried (see below); after that, maybe later. |
| `TIMEOUT` | The request to Kanboard took longer than `KANBOARD_TIMEOUT_MS` (default 15 000 ms). Over HTTP also an answer that is still arriving when that time has passed. | Maybe later. |
| `RATE_LIMITED` | Over stdio only: this server did **not** send the request, to spare Kanboard ([below](#codes), "A request that was not sent"). The request wrote nothing. | Yes, but only after the time the message says, and then with fewer calls at the same time. |
| `CONFIG_ERROR` | The server is misconfigured: it started without valid credentials (degraded mode: every tool call fails with this code until the environment is fixed), or a `.kanboard.yaml` is unreadable or invalid. A few tool conditions still use it too: a project without an active swimlane, and an `attach_file_to_task` path that cannot be read. | No: fix the configuration. |
| `INTERNAL_ERROR` | An unexpected error inside the server. The text is always `INTERNAL_ERROR: An unexpected error occurred.`: no original message, no stack. The server logs the tool name and the error. | No. |

**`FORBIDDEN` and HTTP 401 / 403.** The API client keeps the HTTP status of a 401 or 403 response on the error: 401 is reported as `AUTH_FAILED`, 403 as `FORBIDDEN`.

**A request that was not sent (stdio only).** Over stdio all requests to Kanboard share one [pace](../explanation/retry-and-redaction.md#the-pace-over-stdio). A request that would have to wait 30 seconds or longer for its turn is refused, and is not sent later either:

```text
RATE_LIMITED [<method>]: This request was not sent: <reason>. Going on could get this whole network locked out of the server. Wait <n> seconds before the next call, then make fewer calls at the same time.
```

| `<reason>` | When |
|------------|------|
| `Kanboard asked for fewer requests` | Kanboard answered a request with HTTP 429 |
| `Kanboard did not answer, or failed, several times in a row` | 5 requests in a row failed: no connection, no answer in time, HTTP 5xx, or an answer that broke off or is not JSON |
| `Kanboard refused too many requests in a short time (HTTP 400, 401, 403 or 404)` | 6 such answers in a short time |
| `too many requests are waiting already` | Too many calls at the same time, or the answers before it are slow |

Wait `<n>` seconds, and make no other call in the meantime. No tool sends another request after its write, so a tool call that fails with `RATE_LIMITED` has changed nothing and can be repeated then. While the server shuts down the text is `RATE_LIMITED [<method>]: This request was not sent: the server is shutting down.`

An HTTP 429 of Kanboard itself is something else: that request was sent, and fails with `UPSTREAM_ERROR [<method>]: Rate limited`. It starts a pause, so the requests after it can be `RATE_LIMITED`. A read that got the 429 keeps its own error also when its retry is not sent.

**A task that was written, with a date that may be off.** `UPSTREAM_ERROR [createTask]: Task 101 was written, but Kanboard did not confirm the timezone the dates were converted to, so a date may be off. …` (also `[updateTask]`, and for `create_tasks_batch`, see below) means that Kanboard's timezone changed between the question and the write of a [date with an offset](./tools.md#task-dates). The write went through: do not repeat the call, read the task and correct its date.

For `create_tasks_batch` the text has the ids of the created tasks and, when others failed, ends with those: `1 of 3 tasks were written (id 101), but … Failed: index 1 "Second": createTask returned false (pre-validate inputs); index 2 "Third": Forbidden.` The index is the position in `tasks`, from 0, as in `failed[].index`; create only these again, and those that `may be stored` only after a look at the project. At most 20 failures are named, then `and <n> more`; titles are cut at 50 characters and messages at 80.

**A project by identifier or name.** Kanboard gives the same answer (`false`) when no project has that identifier or name and when one exists but the caller has no access to it. The server cannot tell the two apart and reports both as `NOT_FOUND [getProjectByIdentifier]: Project not found or not accessible.` (or `[getProjectByName]`). This applies to `get_project` with `project_identifier` or `project_name`, and to every tool that takes `project_identifier`.

**An answer of Kanboard that is too large (HTTP transport only).** Over HTTP the server bounds what Kanboard may answer; both failures are `UPSTREAM_ERROR`, and neither is retried by the server. The limits and how to set them: [HTTP transport, Limits](./http-transport.md#limits). For a read:

| Text | When | Retry? |
|------|------|--------|
| `UPSTREAM_ERROR [<method>]: Kanboard's answer is larger than this server reads (limit: 6 MiB per answer). Narrow the request: use a search, or a smaller project scope.` | One answer of Kanboard is larger than a quarter of `KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB` (6 MiB with the default of 24). The limit in the text is the one of the server that answered; it is given in bytes when it is not a whole number of MiB. In delegated mode an answer about one task, or about a project looked up by identifier or name, answers `NOT_FOUND` instead ([below](#delegated-mode)). | No: the same answer would come back. Narrow the call (`search_tasks` with a query, a smaller project). |
| `UPSTREAM_ERROR [<method>]: This server is holding too much Kanboard data for other requests right now. Repeat the call in a moment; narrow it (a search, a smaller project scope) if it keeps failing.` | The requests in flight together hold as many bytes of Kanboard answers as the budget allows, and this answer did not fit. | Yes, a moment later: room is made when another response is closed. |

For a write the causes are the same, but Kanboard has answered it and may have stored it, so the texts do not say to repeat it. Look for the change first:

```text
UPSTREAM_ERROR [<method>]: Kanboard's answer is larger than this server reads (limit: 6 MiB per answer). The write may be stored: check before a retry
UPSTREAM_ERROR [<method>]: This server is holding too much Kanboard data for other requests right now. The write may be stored: check before a retry
```

`[<method>]` is the Kanboard method whose answer it was (for a batch, its first method). When it is `getMe`, the result still starts with `UPSTREAM_ERROR`, as for every other `getMe` failure (below). The stdio transport has no such limit.

**An answer that stops arriving (HTTP transport only).** Over HTTP an answer is read as it arrives. One that stops half-way fails like a request that got no answer at all: once `KANBOARD_TIMEOUT_MS` has passed, `TIMEOUT [<method>]: Request timed out after <ms>ms` (not retried); when the connection breaks off, `UPSTREAM_ERROR [<method>]: Network error: <reason>`, which a read retries (see [Retry policy](#retry-policy-summary)). Over stdio such an answer is `UPSTREAM_ERROR [<method>]: Server returned non-JSON response` (for a write, with the sentence below).

**A write whose answer cannot be read.** Kanboard answered with HTTP 200, but the answer is not JSON, broke off (stdio), or is not the answer to this request. Kanboard may have executed the write all the same, so the text says so:

```text
UPSTREAM_ERROR [<method>]: Server returned non-JSON response. The write may be stored: check before a retry
```

Look for the task, comment or change first; repeating a create that was stored makes a duplicate. The sentence also follows `Mismatched request id`, `Response shape mismatch: …`, and `No response for call id <n>` and `Malformed batch response item` for a write inside a batch, and over HTTP the two texts for an answer above the limits of the server (above). It is not added to other failures of a write after which Kanboard may have stored it as well: a `TIMEOUT`, a network error and HTTP 5xx ([why writes are not retried](../explanation/retry-and-redaction.md#the-problem-with-retrying-writes)).

**A PHP message in front of the answer** is no error. When PHP shows its messages (`display_errors`), Kanboard's answer can start with one, for example `<b>Warning</b>: unlink(…)` from a plugin. The server skips what comes before the JSON-RPC answer and uses the answer, which must be complete and have the id of the request. The log has a `warn` line without the text of the message. Switch `display_errors` off in the PHP of Kanboard.

**A redirect of the Kanboard endpoint (HTTP transport only).** Over HTTP the server does not follow a redirect of `KANBOARD_URL/jsonrpc.php`; following it would send the caller's request, and to the same origin its credentials, wherever the answer points:

```text
UPSTREAM_ERROR [<method>]: Kanboard answered with a redirect (HTTP <status>), which is not followed. KANBOARD_URL must be the final URL of the Kanboard instance.
```

Not retried. The target is only in the server's log (level `warn`, `location`). Set `KANBOARD_URL` to the final address. The stdio transport follows redirects.

**`getMe` failures.** The server calls `getMe` once to learn who the credentials belong to. If that call fails because of a timeout or another Kanboard failure, the result reports that cause (`TIMEOUT`, `UPSTREAM_ERROR`), not `AUTH_FAILED`.

### Not covered by these codes

- **Arguments that do not match the tool's input schema** (wrong type, unknown field, value out of range) are rejected by the MCP SDK before the tool runs. That result is also `isError: true`, but its text starts with `MCP error -32602: Input validation error: Invalid arguments for tool <name>:` followed by the schema issues, not with a code from the table.
- **`create_tasks_batch`** reports per-task failures inside a successful result (`failed[].error.code`), not as an error result. The one exception is the write whose dates may be off ([above](#codes)).

## A task or project that does not exist

Kanboard checks a user's access to a task or a project before it looks the id up. For a user (a personal token, in stdio or over HTTP) an id that does not exist has no project the user has a role in, so Kanboard answers HTTP 403, exactly as for a task or project the user may not see. The server cannot tell the two apart. The application user `jsonrpc` is not checked, and gets Kanboard's `null`.

| Token | Task id that does not exist (`get_task`) | `project_id` that does not exist (`list_tasks` and every tool that resolves a project) |
|-------|------------------------------------------|--------------------------------------------|
| Personal | `FORBIDDEN [getTask]: HTTP 403 Unauthorized/Forbidden` | `FORBIDDEN [getProjectById]: HTTP 403 Unauthorized/Forbidden` |
| Application (`jsonrpc`) | `NOT_FOUND [getTask]: getTask: entity not found` | `NOT_FOUND: Project ID <id> (passed as project_id argument) does not exist on the Kanboard server. Check the project_id.` (stdio adds `or update your .kanboard.yaml`) |
| Delegated mode | `NOT_FOUND: Task <id> not found.` | `NOT_FOUND: Project not found.` |

`get_project` with `project_id` reports `getProjectById` the same way (`NOT_FOUND [getProjectById]: getProjectById: entity not found` with the application token).

## Delegated mode

In [delegated mode](./delegated-mode.md) these texts are fixed: they carry no Kanboard message and no method name, so that two causes that must look alike give the same bytes.

| Text | When |
|------|------|
| `NOT_FOUND: Task <id> not found.` | The task does not exist, or the person may not see it (wherever it is). Also when Kanboard's answer about the task is larger than the server reads, even for a task the person may see: if that happens for tasks people work with, the operator raises `KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB` together with the memory ([Delegated mode reference](./delegated-mode.md#not-visible--does-not-exist)) |
| `NOT_FOUND: Project not found.` | The project does not exist, or the person may not see it. Also when the answer about a project looked up by identifier or name is larger than the server reads |
| `FORBIDDEN: the delegated user has no access to any project available to this server.` | The person shares no project with the service account, or the id belongs to nobody. `FORBIDDEN`, not `NOT_FOUND`, and the same text for both causes. |
| `FORBIDDEN: this account is not accepted for delegated requests: it must be an active Kanboard user with the application role "User" (app-user), listed in KANBOARD_MCP_HTTP_DELEGATE_USERS.` | Kanboard does not confirm the service account |
| `FORBIDDEN: a service account cannot send requests on behalf of itself.` | The header names the service account's own id |
| `FORBIDDEN: this operation is not available in delegated mode.` | A call outside the read allow-list (no read tool makes one) |
| `VALIDATION_ERROR: "me" is not available in a delegated search; use assigned_to_me: true or assignee:<username>.` | A search query that uses `me` |
| `UPSTREAM_ERROR: Kanboard's data changed while this result was read; repeat the call.` | A task of a result over several tasks (or a project, for overdue tasks) was no longer visible at the check after the read. Repeat the call. |
| `UPSTREAM_ERROR [<method>]: <method>: no answer in the batch response` | Kanboard's batch answer lacks the answer to one item. A missing answer is never read as an empty list. |

`list_my_tasks` checks Kanboard's answer in every mode in which it searches by user id (delegated mode, and over HTTP without a project); the call fails and returns no task:

| Text | When |
|------|------|
| `UPSTREAM_ERROR [searchTasks]: searchTasks returned a task that is not assigned to the user the request is made for` | A row of the search is assigned to someone else (or to nobody): Kanboard did not read the query as intended |
| `UPSTREAM_ERROR [searchTasks]: searchTasks returned a task of another project` | Over HTTP without a project: a row does not carry the project of its search (in delegated mode the check of the delegated handler answers first: `searchTasks: Kanboard returned a row of another project`) |
| `VALIDATION_ERROR [list_my_tasks]: without project_id or project_identifier, list_my_tasks searches at most <n> projects (KANBOARD_MCP_ALL_PROJECTS_MAX); you are a member of <m>. Pass project_id or project_identifier instead.` | The caller (in delegated mode: the person, through the service account) may see more projects than `KANBOARD_MCP_ALL_PROJECTS_MAX`. `search_tasks` with `all_projects` answers the same with `[search_tasks]: all_projects searches at most …` |

The person's projects are looked up with the service account's token; a failure there is reported with its own code (`UPSTREAM_ERROR`, `TIMEOUT`, `AUTH_FAILED`), and the tool call returns nothing. The refusals at HTTP level (`403`, `400`) are not tool results: see [Delegated mode reference](./delegated-mode.md#refusals-before-kanboard-is-called).

## Project context

Tools that work on a project (`list_tasks`, `create_task`, `list_columns`, ...) take `project_id` or `project_identifier`. In stdio mode they fall back to a `.kanboard.yaml` found from the working directory upwards. When the server serves remote callers (HTTP transport) that file is not read, so one of the two arguments is required:

```text
VALIDATION_ERROR: Cannot resolve project context: project_id or project_identifier is required.
```

A `project_id` that does not exist, with the application token (with a personal token Kanboard answers `FORBIDDEN [getProjectById]: HTTP 403 Unauthorized/Forbidden`, see [above](#a-task-or-project-that-does-not-exist)):

```text
NOT_FOUND: Project ID 9999 (passed as project_id argument) does not exist on the Kanboard server. Check the project_id.
```

A `project_identifier` that no project has, or whose project the caller may not access:

```text
NOT_FOUND [getProjectByIdentifier]: Project not found or not accessible.
```

## Retry policy summary

The server retries some failed Kanboard calls itself before it returns an error:

| Cause | Read methods (`get*`, `search*`, `find*`) | Write methods |
|-------|-------------------------------------------|---------------|
| Network error (over HTTP also a connection that breaks while the answer arrives) | Retried | **Not retried** |
| 429 Too Many Requests | Retried with backoff; over stdio only after the pause the 429 starts, or not at all when that is 30 seconds or longer (see below) | **Not retried** |
| 502 / 503 / 504 | Retried with backoff | **Not retried** |
| Timeout (over HTTP also while the answer arrives) | Not retried | Not retried |
| 4xx (other) | Not retried | Not retried |
| 401 / 403 | Not retried | Not retried |
| 5xx (other) | Not retried | Not retried |

A read is retried at most twice (after 300 ms and 900 ms). Writes are never retried: a successful write whose response was lost in transit looks identical to a failed write, so the server returns the error and lets the caller decide. Reads are idempotent, so retrying them is safe.

Over stdio every try, retries included, also waits for its turn in the [pace](../explanation/retry-and-redaction.md#the-pace-over-stdio). A retry can therefore come later than that, or not be sent: the call then fails with the error of the try before, not with `RATE_LIMITED`.

See [Retry and redaction](../explanation/retry-and-redaction.md) for the design rationale.

## Examples

### Wrong credentials

```json
{
  "isError": true,
  "content": [{ "type": "text", "text": "AUTH_FAILED [getMyProjects]: HTTP 401 Unauthorized/Forbidden" }]
}
```

### Task not found, or not accessible, with a personal token

```json
{
  "isError": true,
  "content": [{ "type": "text", "text": "FORBIDDEN [getTask]: HTTP 403 Unauthorized/Forbidden" }]
}
```

### Task not found with the application token

```json
{
  "isError": true,
  "content": [{ "type": "text", "text": "NOT_FOUND [getTask]: getTask: entity not found" }]
}
```

### Kanboard timed out

```json
{
  "isError": true,
  "content": [{ "type": "text", "text": "TIMEOUT [getAllTasks]: Request timed out after 15000ms" }]
}
```

### Request not sent, to spare Kanboard (stdio)

```json
{
  "isError": true,
  "content": [{ "type": "text", "text": "RATE_LIMITED [getTask]: This request was not sent: Kanboard did not answer, or failed, several times in a row. Going on could get this whole network locked out of the server. Wait 60 seconds before the next call, then make fewer calls at the same time." }]
}
```

### Server started without credentials (stdio)

```json
{
  "isError": true,
  "content": [{ "type": "text", "text": "CONFIG_ERROR: KANBOARD_URL is required but was not set. ..." }]
}
```

### An error text that was cut (HTTP transport)

Over HTTP every error text is cut at 4 096 characters and ends with `… (truncated)`: see [HTTP transport, Limits](./http-transport.md#limits).

## See also

- [Tools reference](./tools.md) for tool input/output contracts.
- [Delegated mode reference](./delegated-mode.md) for the refusals of delegated mode.
- [Retry and redaction](../explanation/retry-and-redaction.md) for the rationale of the retry policy and of the pace over stdio.
