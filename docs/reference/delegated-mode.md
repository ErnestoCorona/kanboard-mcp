# Delegated mode reference

Exact behaviour of the HTTP transport's delegated mode ("on behalf of"): a service account that the operator lists sends requests for a person, named by that person's numeric Kanboard user id, and the server answers only what that person may see. New in 0.4.0, off by default. Source: `admit()` in `src/transports/http-shared.ts`, `checkDelegation()` and `warnAboutDelegation()` in `src/transports/http.ts`, `src/delegation/` and `src/config/http-env.ts`.

Why it works this way: [Delegated identity](../explanation/delegated-identity.md). Step by step: [Serve an assistant on behalf of users](../how-to/serve-an-assistant-on-behalf-of-users.md). Everything else about the transport: [HTTP transport reference](./http-transport.md).

---

## At a glance

| Topic | Rule |
|-------|------|
| Turned on by | `KANBOARD_MCP_HTTP_DELEGATION=true` and `KANBOARD_MCP_HTTP_DELEGATE_USERS=<usernames>` |
| Who may delegate | Only the usernames in `KANBOARD_MCP_HTTP_DELEGATE_USERS`, in exactly that spelling. Kanboard must confirm each as an active user with the application role "User" (`app-user`). |
| The request | The service account's own `Authorization: Basic base64(<username>:<api_token>)` plus `X-Kanboard-On-Behalf-Of-User-Id: <user id>` |
| Tools | The 14 read tools only, whatever `KANBOARD_MCP_READ_ONLY` says |
| What the person sees | The active projects of the service account in which Kanboard reports a role for the person (direct or through a group) |
| Not visible | Answers exactly like "does not exist" (`NOT_FOUND`) |
| No common project | `FORBIDDEN` on every tool call, never an empty list |
| Failure while looking up the projects | The tool call fails; nothing falls back to the service account's own view |
| Cache | The person's projects, at most 60 s, per credentials and person |
| A listed account without the header | `403`: a listed account never gets its own, unfiltered view |
| Modes 1 and 2 | Unchanged. Every account that is not listed is served as before. |

## Configuration

| Variable | Default | Rule |
|----------|---------|------|
| `KANBOARD_MCP_HTTP_DELEGATION` | `false` | Exactly `true` or `false`. Anything else stops the start. |
| `KANBOARD_MCP_HTTP_DELEGATE_USERS` | none | Comma-separated Kanboard usernames of the service accounts that may delegate. Blanks around each name are trimmed; nothing else is changed (no lower-casing). Required when delegation is on. Never `jsonrpc`. |
| `KANBOARD_MCP_HTTP_DELEGATION_CACHE_SECONDS` | `60` | Integer from `0` to `60`: how long the projects of a person are remembered. `0` turns the cache off. It can only lower the 60 s. |

An empty variable counts as not set. Only the HTTP transport reads them.

### Start refusals

The process prints `[kanboard-mcp] fatal: <message>` and exits with code 1:

| Configuration | Message |
|---------------|---------|
| `KANBOARD_MCP_HTTP_DELEGATION=true` without any account | `Environment configuration is invalid:` / `• KANBOARD_MCP_HTTP_DELEGATE_USERS: is required when KANBOARD_MCP_HTTP_DELEGATION is "true": name the Kanboard usernames of the service accounts that may delegate, separated by commas` |
| The list contains `jsonrpc` (also while delegation is off) | `Environment configuration is invalid:` / `• KANBOARD_MCP_HTTP_DELEGATE_USERS: must not contain "jsonrpc": the application API user acts with administrator rights and can never delegate` |
| A cache outside 0 to 60, or not an integer | `• KANBOARD_MCP_HTTP_DELEGATION_CACHE_SECONDS: KANBOARD_MCP_HTTP_DELEGATION_CACHE_SECONDS must be an integer between 0 and 60 (seconds; 0 turns the cache off)` |
| A value of `KANBOARD_MCP_HTTP_DELEGATION` other than `true` / `false` | `• KANBOARD_MCP_HTTP_DELEGATION: KANBOARD_MCP_HTTP_DELEGATION must be "true" or "false"` |

While delegation is on, the list is also checked for names that Kanboard may take for one account. Two names are such a pair when they are equal after Unicode compatibility decomposition (NFKD), removal of combining marks, removal of invisible format characters (Unicode category Cf: soft hyphen, zero-width space, joiner and non-joiner, word joiner, byte order mark, the bidirectional marks, embeddings and isolates), lower-casing and removal of trailing blanks (the *fold*). A Kanboard on MySQL compares usernames that way: its default collations ignore case, accents and trailing spaces, and give many format characters no weight at all. The messages below name case, accents and trailing blanks; they are given for an invisible character too.

| Configuration | Message |
|---------------|---------|
| A name that folds to `jsonrpc` (`JSONRPC`, `jsönrpc`, …) | `delegation (KANBOARD_MCP_HTTP_DELEGATE_USERS): the service account "<name>" differs from the application API user "jsonrpc" only in case, accents, invisible characters or trailing blanks. Kanboard may take it for that user, which acts with administrator rights and can never delegate` |
| The same name twice | `delegation (KANBOARD_MCP_HTTP_DELEGATE_USERS): the service account "<name>" is listed twice` |
| Two names with the same fold (`svc`, `Svc`) | `delegation (KANBOARD_MCP_HTTP_DELEGATE_USERS): the service accounts "<a>" and "<b>" differ only in case, accents, invisible characters or trailing blanks. Kanboard may take them for one account: list each account once, exactly as Kanboard writes it` |

### Start warnings

- Delegation on: one warning (`delegate_users`, `cache_seconds`) that names the accounts: `KANBOARD_MCP_HTTP_DELEGATION=true: <users> may read on behalf of any Kanboard user whose id the request names (read tools only, within the projects that user shares with the account). Each of these accounts must be an ordinary Kanboard user and is refused without the X-Kanboard-On-Behalf-Of-User-Id header`.
- Accounts listed while delegation is off: `KANBOARD_MCP_HTTP_DELEGATE_USERS is set but KANBOARD_MCP_HTTP_DELEGATION is not "true": delegation is off, and every request on behalf of another user is refused`.
- The listening line carries `"delegation": true` or `false`.

## The request

```text
Authorization: Basic base64(<service username>:<service api_token>)
X-Kanboard-On-Behalf-Of-User-Id: <numeric Kanboard user id of the person>
```

- The value is one positive integer in ASCII digits: no sign, no leading zero, nothing around it, at most `2147483647` (`^[1-9][0-9]{0,9}$`). A username is never accepted, also not one made only of digits.
- The header is read on every request to `/mcp`, including `initialize` and `tools/list`.
- Everything else (endpoints, body, limits) is as in the [HTTP transport reference](./http-transport.md).

```bash
curl -s -X POST http://127.0.0.1:3001/mcp \
  -H "Authorization: Basic $(printf '%s:%s' 'assistant-svc' "$SERVICE_TOKEN" | base64 | tr -d '\n')" \
  -H 'X-Kanboard-On-Behalf-Of-User-Id: 42' \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_projects","arguments":{}}}'
```

## Refusals before Kanboard is called

Checked from the request head only, before the body is read and whatever the JSON-RPC method is. A client that sends `Expect: 100-continue` gets the refusal instead of `100 Continue`. Order: `Origin` → `Authorization` → the application API user → the rules below.

| # | Case | Status | `code` | `refused` (log) | `error.message` |
|---|------|--------|--------|-----------------|-----------------|
| 1 | Delegation on, and the username is not a listed one but has the fold of one (`Svc`, `svc `, `s<U+200B>vc` for `svc`); with or without the header | `403` | `-32000` | `delegate_spelling` | `Forbidden: this username is another spelling of an account that may only send requests on behalf of a Kanboard user. Write the username of the account exactly as it is configured on this server.` |
| 2 | A listed account without the header | `403` | `-32000` | `on_behalf_of_missing` | `Forbidden: this account may only send requests on behalf of a Kanboard user. Send X-Kanboard-On-Behalf-Of-User-Id with that user's numeric id.` |
| 3 | The header (new or old name) while delegation is off | `403` | `-32000` | `delegation_disabled` | `Forbidden: requests on behalf of another user are not enabled on this server.` |
| 4 | The header (new or old name) from an account that is not listed, `jsonrpc` included | `403` | `-32000` | `not_a_delegate` | `Forbidden: this account may not send requests on behalf of another user.` |
| 5 | A listed account with the old header `X-Kanboard-On-Behalf-Of` | `400` | `-32600` | `on_behalf_of_legacy_header` | `VALIDATION_ERROR: the header X-Kanboard-On-Behalf-Of is not supported. Send X-Kanboard-On-Behalf-Of-User-Id with the numeric Kanboard user id, and nothing else.` |
| 6 | A listed account with a value that is not one positive integer, or with the header sent twice | `400` | `-32600` | `on_behalf_of_invalid` | `VALIDATION_ERROR: X-Kanboard-On-Behalf-Of-User-Id must be one positive integer, the numeric Kanboard user id, sent once.` |

- The body is `{"jsonrpc":"2.0","error":{"code":<code>,"message":"<message>"},"id":null}`.
- The header is never silently ignored: a client that sends it believes the answer is filtered.
- Earlier checks win: a request as `jsonrpc` while app mode is off gets the app-mode `403` of the [HTTP transport reference](./http-transport.md#refusals); a bad `Authorization` gets `401`.
- An account that is not listed and sends no header is served in mode 2, with its own token and Kanboard's ACL, as without delegation.

## Refusals at the first tool call

`initialize` and `tools/list` make no call to Kanboard. The first tool call that needs the person's projects looks them up (once per request). Every tool result below is `isError: true` with exactly this text: no Kanboard message, no method name.

| Case | Tool result |
|------|-------------|
| Kanboard's `getMe` for the credentials does not show an active user, whose username is exactly one of `KANBOARD_MCP_HTTP_DELEGATE_USERS`, with the application role exactly `app-user` (a missing `role` or `is_active` counts as a failure) | `FORBIDDEN: this account is not accepted for delegated requests: it must be an active Kanboard user with the application role "User" (app-user), listed in KANBOARD_MCP_HTTP_DELEGATE_USERS.` |
| The id in the header is the service account's own | `FORBIDDEN: a service account cannot send requests on behalf of itself.` |
| The person shares no project with the service account, or the id belongs to nobody | `FORBIDDEN: the delegated user has no access to any project available to this server.` |
| A handler call outside the allow-list (no read tool makes one) | `FORBIDDEN: this operation is not available in delegated mode.` |
| Kanboard refuses the credentials (HTTP 401) while the person's projects are looked up | `AUTH_FAILED [getMe]: HTTP 401 Unauthorized/Forbidden` (on a cache hit, the 401 of whichever call comes first) |

- **Unknown id and no common project give the same `FORBIDDEN` text.** The server cannot tell them apart (a Project Viewer cannot ask Kanboard whether a user exists), and must not. It is `FORBIDDEN`, not `NOT_FOUND`: the request itself cannot be served, whatever it asks for.
- The server logs why it refused the account, at level `warn`: `delegated request refused: Kanboard does not confirm the account as a delegate for this user`, with `reason` (`getme_malformed`, `username_not_listed`, `inactive`, `role_missing`, `role_not_app_user`, `on_behalf_of_itself`) and `on_behalf_of`.

### The lookup fails closed

Any answer that is not what Kanboard documents fails the tool call, and nothing is cached:

| Cause | Tool result |
|-------|-------------|
| Timeout | `TIMEOUT [<method>]: Request timed out after <ms>ms` |
| Kanboard refuses a call of the lookup, or the whole batch, with 403 (the service account lost a project between the two batches) | `UPSTREAM_ERROR [<method>]: <method>: Kanboard refused the call, the project membership could not be determined` |
| Any other error for a call of the lookup, or no answer for it | `UPSTREAM_ERROR [<method>]: <Kanboard's message>` (no answer: `No response for call id <n>`) |
| `getMyProjects` is not a list, or a project without a positive integer id | `UPSTREAM_ERROR [getMyProjects]: getMyProjects: expected a list of projects` / `… a project without a positive integer id` |
| A role that is not a string | `UPSTREAM_ERROR [getProjectUserRole]: getProjectUserRole: expected a role name or an empty string` |
| The answers exceed the limits of the server | The `UPSTREAM_ERROR` texts of [HTTP transport, Limits](./http-transport.md#limits) |

A network error is retried like every read (see [Errors reference](./errors.md#retry-policy-summary)). A role that Kanboard reports as the empty string means "not visible".

## What the person can see

```text
visible = getMyProjects(service account)  ∩  { p : getProjectUserRole(p, person) ≠ "" }
```

| Part | What Kanboard answers (v1.2.59 source) |
|------|-----------------------------------------|
| `getMyProjects` of the service account | The **active** projects in which the service account has a role, directly or through a group. Closed projects are not in it. |
| `getProjectUserRole(p, person)` | The person's direct role in `p`, else their highest role through a group, else `""`. Any role counts, a custom project role too. It does not look at whether the user is active. |

What follows from it, compared with the Kanboard web interface:

| Person | Sees in delegated mode |
|--------|------------------------|
| Member of a project (directly or through a group) that the service account is also in | That project, all of it: Kanboard has no per-task read permission |
| Application administrator | Only the projects they are a member of and the service account is in. In the web interface they see every project: **less** here. |
| Member of a closed project | Not that project: **less** |
| Owner of a private project | Only if the service account is a member of it too |
| A disabled Kanboard user | **Their projects as before**: Kanboard keeps their roles, and a Viewer cannot see that a user is disabled. The client's own sign-in is the gate. This is the one case where the person sees more than in the web interface (where they cannot log in). |
| Anyone, on comments | Only comments with visibility `app-user`, whatever their own application role: Kanboard filters comments by the caller's application role, and the service account is `app-user`. **Less** for managers and administrators. |
| Anyone, on creators | `creator_username` is `null` unless the creator is also the assignee of a task in the same result (as in modes 1 and 2) |

Why each of these: [Delegated identity](../explanation/delegated-identity.md#what-the-person-sees-less-than-in-the-web-interface).

## Tools in delegated mode

A delegated request registers only the 14 read tools, whatever `KANBOARD_MCP_READ_ONLY` says. A call to any other tool answers `MCP error -32602: Tool <name> not found`, and nothing reaches Kanboard. `total`, paging and `all_projects` are computed after the filter, from visible projects only. Without `limit`, a list returns its HTTP default page.

| Tool | In delegated mode |
|------|-------------------|
| `list_projects` | The service account's projects that are in `visible` |
| `get_project` | By `project_id`: a project outside `visible` is not found without asking Kanboard. By `project_identifier` / `project_name`: Kanboard is asked, then the project must be in `visible`. Anything else is `NOT_FOUND: Project not found.` |
| `list_columns`, `list_swimlanes`, `list_categories`, `list_tags` | The project must be in `visible`; every returned row must carry that project id, or the call fails |
| `list_project_users` | The project must be in `visible` (its rows carry no project id) |
| `list_tasks` | The project must be in `visible`; every row must carry that project id |
| `search_tasks` | One project: it must be in `visible`. `all_projects: true`: the visible projects, at most `KANBOARD_MCP_ALL_PROJECTS_MAX` (default 50; counted after the filter). A query that uses `me` is refused (see [Me](#me)). `assigned_to_me: true` keeps the tasks whose `owner_id` is the person's id |
| `list_my_tasks` | With a project (it must be in `visible`): searches `status:open assignee:<person id>` in it. Without a project (0.4.1): the same search in every visible project, at most `KANBOARD_MCP_ALL_PROJECTS_MAX` (default 50; counted after the filter, else `VALIDATION_ERROR` before any search), all in one batch whose items are each checked like any `searchTasks`. Every row must have `owner_id` = the person's id and the project of its search, and every search must succeed, or the call fails and returns no task |
| `list_overdue_tasks` | `scope: "mine"`: the overdue tasks of the visible projects whose `owner_id` is the person. `scope: "all"`: the overdue tasks of the visible projects (no administrator token needed). `scope: "project"`: that project, if it is in `visible`. Never an `unenriched` list: a task that cannot be read in full fails the call |
| `get_task` | The task's project must be in `visible`, else `NOT_FOUND: Task <id> not found.` Its tags, and with `include` its comments and subtasks, are read in one batch whose last item looks the task up again; they are released only when that lookup still places the task in a visible project, and so are their errors |
| `list_comments`, `list_subtasks` | The list and a `getTask` for the task in one batch, the `getTask` last; the list, or its error, is released only when the task is then in a visible project. Every row must belong to the task |

### A task that moves

- The project of a task is never remembered: it is read in the same tool call, after the data.
- Moved out of a visible project: not found from the next call on (the cache holds projects, not tasks).
- Moved into a visible project: readable at once, with its older comments, as in the web interface.
- Moved during a call: the lookup after the read decides. A result over several tasks never says which task left or where it went: `UPSTREAM_ERROR: Kanboard's data changed while this result was read; repeat the call.`

## Me

"Me" is the person, never the service account.

- `list_my_tasks` and `assigned_to_me: true` use the person's id from the header; no Kanboard call asks who "me" is.
- In a query of `search_tasks`, `me` would be resolved by Kanboard to the API caller, the service account. A query that uses it is refused before any Kanboard call:

  ```text
  VALIDATION_ERROR: "me" is not available in a delegated search; use assigned_to_me: true or assignee:<username>.
  ```

- The check refuses a superset of what Kanboard reads as `me`. It looks at every occurrence of `assignee:` and `creator:` (this covers `subtask:assignee:`), in any case and wherever it stands, and refuses when the value after it is `me` in any case by either of Kanboard's two value rules: the quoted value, or the run up to the next whitespace with every `"` removed. Blanks between the colon and the value are skipped first.

| Query | Delegated mode |
|-------|----------------|
| `assignee:me`, `Assignee:ME`, `creator:me`, `subtask:assignee:me` | refused |
| `assignee:"me"`, `assignee:m"e`, `assignee:"me"x`, `assignee:me"`, `assignee: me` | refused |
| `assignee:"me too"`, `assignee:"m"e` (a quoted value that starts with the word `me`) | refused, although Kanboard would not read `me`; search by another part of the name, or by the user id |
| `assignee:melanie`, `assignee:4711`, `status:open me`, `title:me` | allowed |

A spelling this check missed would give a wrong answer (the service account's tasks), not a leak: the search runs inside one visible project, and every task of that project is one the person may read.

## Not visible = does not exist

| Text | Covers, byte for byte the same |
|------|--------------------------------|
| `NOT_FOUND: Task <id> not found.` | The id does not exist; the task is in a project of the service account the person has no role in; the task is in a project the service account is not in (Kanboard answers 403); Kanboard's row for it is malformed and cannot be placed in a visible project; Kanboard's answer about it is larger than this server reads (see below) |
| `NOT_FOUND: Project not found.` | The same causes for a project, by id, identifier or name (the size of the answer only by identifier or name) |
| `UPSTREAM_ERROR: Kanboard's data changed while this result was read; repeat the call.` | A result over several tasks (or several projects, for overdue tasks) in which one of them is no longer visible at the check after the read |

- Each cause costs the same Kanboard calls, so their number does not tell them apart. What Kanboard's own response time reveals is outside this server.
- A 401 (wrong service token) stays `AUTH_FAILED`.
- **An answer above the cap of one answer** (a quarter of `KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB`, [HTTP transport, Limits](./http-transport.md#limits)) about one task, or about a project looked up by identifier or name, answers `NOT_FOUND`, **also when the person may see it**: the row of a hidden task can be that large, the 403 of a missing one never is. The server's log names the cause (level `error`, `json-rpc call failed` or `json-rpc batch failed`, `message` `Kanboard's answer is larger than this server reads …`). When that happens for tasks people work with, raise the budget, together with the heap and container limits ([Size the memory](../how-to/deploy-http-transport.md#size-the-memory)). A result over several tasks fails with the size `UPSTREAM_ERROR` instead.
- **What is read by task id is released only after the lookup, its errors too:** Kanboard's error for one of its lists, `false`, a row the schema refuses, a missing answer. A task the lookup does not place in a visible project is not found, whatever went wrong with its lists.
- **Every item asked for in a batch has its answer, or the call fails** (`UPSTREAM_ERROR [<method>]: <method>: no answer in the batch response`): a missing answer never stands for an empty list.
- **A 403 of one item of a batch is mapped by that item:** for a call that names a project, the project is not found; for the lookup of a task, the task. A 403 of the whole batch does not say which item it was, and is mapped by what the batch held.
- **One case tells them apart, and it needs a full budget.** While the requests in flight hold all of `KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB`, a task in a project of the service account that the person has no role in answers `UPSTREAM_ERROR [<method>]: This server is holding too much Kanboard data for other requests right now. …` (Kanboard answers it, and the answer does not fit), while a missing id still answers `NOT_FOUND` (Kanboard's 403 needs no room). Filling the budget takes callers Kanboard accepts, holding large answers at the same moment.
- In modes 1 and 2 the texts differ by cause: see [Errors reference](./errors.md#a-task-or-project-that-does-not-exist).

## Cost per request

| When | Kanboard calls for the person's projects |
|------|-------------------------------------------|
| `initialize`, `tools/list` | none |
| First tool call, cache miss | One batch `[getMe, getMyProjects]`, then one batch of `getProjectUserRole(p, person)` per 500 projects of the service account: **2 HTTP round trips and 2 + N JSON-RPC calls** for up to 500 projects |
| Cache hit | none |

What each tool then costs, in HTTP round trips to Kanboard:

| Tool | Round trips |
|------|-------------|
| `list_projects`, `get_project`, `list_comments`, `list_subtasks` | 1 |
| `list_columns`, `list_swimlanes`, `list_categories`, `list_tags`, `list_project_users`, `get_task` | 2 |
| `list_overdue_tasks` (`mine`, `all`) | 1 per 500 visible projects + 1 for the names of the page |
| `list_tasks`, `search_tasks`, `list_my_tasks`, `list_overdue_tasks` (`project`) | 3 (2 for an empty page) |
| `search_tasks` with `all_projects`, `list_my_tasks` without a project | 3 (2 for an empty page): `getMyProjects`, one batch with a `searchTasks` per visible project, the names of the page. Measured for 36 visible projects and a page of 25: 88 JSON-RPC calls on a cache hit (1 + 36 searches + 25 tags + 25 task lookups + 1 project's people), 126 on a miss (5 round trips); see [Tools reference, `list_my_tasks`](./tools.md#list_my_tasks) |

In the name batch of a task list, every task that was not read by an `id:` search is looked up with a `getTask` in the same batch: more JSON-RPC calls, the same round trips.

## Cache

- **What:** the set of visible project ids, nothing else: never a tool result, never a task's project.
- **Key:** `HMAC-SHA256(random per-process key, username NUL token)` and the person id. An entry is reachable only with the same username, the same token and the same person; the key reveals none of them.
- **Lifetime:** `KANBOARD_MCP_HTTP_DELEGATION_CACHE_SECONDS` (at most 60 s), counted from the moment the lookup **started**. A removal from a project, and a new project of the service account, take effect within that time.
- **Failures** are not stored; the next call looks up again.
- **Concurrent lookups** for the same key share one; if the request that started it goes away, a waiting request looks up for itself.
- **Size:** at most 10 000 entries; with one more, the oldest is dropped. In memory, per process: a restart empties it.
- `0` turns it off: every request looks up, and nothing is shared.

## Logs

- The access line of a delegated request adds `"on_behalf_of": <person id>` and `"delegated": true` to `user` (the service account) and `user_verified`. `user_verified` is `true` once Kanboard answered a call made with the service account's credentials with HTTP 2xx in that request: the lookup of the person's projects, or any call of the tool. A request that made no such call logs `false`: `initialize`, `tools/list`, a refusal, and a tool call answered from the person's remembered projects alone (for example `get_project` of a project outside them):

  ```json
  {"level":30,"req_id":"<uuid>","method":"POST","path":"/mcp","status":200,"duration_ms":6,"user":"assistant-svc","user_verified":true,"on_behalf_of":42,"delegated":true,"msg":"http request"}
  ```

- `on_behalf_of` is the id the header names. Kanboard is never asked who that person is; the server only learns which projects the id has a role in.

- A request refused by the rules above adds `"refused": "<reason>"` (the codes of the [refusal table](#refusals-before-kanboard-is-called)).
- Never logged: the token, the `Authorization` header, any other header value, a body.
- `warn`: the start warnings above, and each refusal of the service account by Kanboard's answer (`reason`, `on_behalf_of`).

## See also

- [Delegated identity](../explanation/delegated-identity.md): the trust model and what the person sees
- [Serve an assistant on behalf of users](../how-to/serve-an-assistant-on-behalf-of-users.md)
- [HTTP transport reference](./http-transport.md)
- [Errors reference](./errors.md)
- [Tools reference](./tools.md)
