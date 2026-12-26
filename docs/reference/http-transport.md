# HTTP transport reference

Exact behaviour of `kanboard-mcp --transport http`: MCP over Streamable HTTP for a shared server that many callers use, each with their own Kanboard credentials. New in 0.4.0. Source: `src/transports/http.ts`, `http-shared.ts`, `http-auth.ts`, `json-shape.ts`, `main.ts` and `src/config/http-env.ts`.

To set it up step by step, follow [Deploy the HTTP transport](../how-to/deploy-http-transport.md).

---

## Start

```bash
KANBOARD_URL=https://kanboard.example.com kanboard-mcp --transport http
```

- `--transport http`, `--transport=http` or `KANBOARD_MCP_TRANSPORT=http`. The flag wins over the variable. Without either, the server speaks stdio, exactly as before.
- `KANBOARD_URL` is the only required variable. The server listens on `127.0.0.1:3001` unless `KANBOARD_MCP_HTTP_HOST` / `KANBOARD_MCP_HTTP_PORT` say otherwise. See [Environment variables](#environment-variables).
- `--read-only` (or `KANBOARD_MCP_READ_ONLY=true`) registers only the read tools. See [Read-only mode](#read-only-mode).
- When it is ready, the server logs `kanboard-mcp listening (http transport)` on stderr with `name`, `version`, `node`, `host`, `port`, `kanboard_url`, `allowed_origins`, `allow_app_mode`, `read_only`, `delegation`, `max_in_flight` and `upstream_budget_mb`.
- The tool registration is checked once at start, without any call to Kanboard. If it fails, the process exits instead of answering every request with `500`.
- The server speaks plain HTTP. TLS is the job of a reverse proxy.

### Command-line arguments

| Argument | Effect |
|----------|--------|
| `--transport <stdio\|http>`, `--transport=<stdio\|http>` | Picks the transport. Overrides `KANBOARD_MCP_TRANSPORT`. Default: `stdio`. |
| `--read-only` | Same as `KANBOARD_MCP_READ_ONLY=true`, and wins over it. Works for both transports. |

These usage errors print `[kanboard-mcp] <message>` on stderr and exit with code 1:

| Situation | Message |
|-----------|---------|
| `--transport` without a value, or followed by another option | `--transport requires a value: stdio or http.` |
| `--transport` with any other value | `--transport must be "stdio" or "http", not "<value>".` |
| `KANBOARD_MCP_TRANSPORT` with any other value (and no `--transport`) | `KANBOARD_MCP_TRANSPORT must be "stdio" or "http", not "<value>".` |
| An unknown argument, when the transport is HTTP | `Unknown argument: "<arg>". Valid: --transport <stdio\|http>, --read-only.` |

**Unknown arguments depend on the transport.** For HTTP they are refused, so that a mistyped option never starts a network server other than the one that was asked for, or one with its write tools on. For stdio they are ignored as in 0.3.6, so no existing client configuration stops working; the server prints `[kanboard-mcp] Ignoring unknown argument: "<arg>".` on stderr and starts.

A failed start (invalid configuration, port already in use, failed tool registration) prints `[kanboard-mcp] fatal: <message>` and exits with code 1. An invalid configuration lists every failing variable and never repeats a value:

```text
[kanboard-mcp] fatal: Environment configuration is invalid:
  • KANBOARD_URL: KANBOARD_URL is required (the base URL of your Kanboard instance)
```

## Endpoints

| Path | Method | Credentials | Answer |
|------|--------|-------------|--------|
| `/mcp` | `POST` | `Authorization` header, required | The MCP JSON-RPC response, as JSON |
| `/healthz` | `GET` | none | `200` `{"status":"ok","name":"kanboard-mcp","version":"<x.y.z>"}`; makes no call to Kanboard |

Any other path answers `404` `{"error":"Not found."}`, including `/mcp/` with a trailing slash. The query string is ignored.

**The path is matched exactly, as the client sent it.** The server compares the request target up to the first `?` with `/mcp` and `/healthz`, byte for byte. Nothing is decoded, resolved or normalised: `/healthz/../mcp`, `/./mcp`, `/%6dcp`, `//host/mcp` and an absolute target such as `http://host/mcp` all answer `404`. A rule of a reverse proxy that allows `/healthz` therefore never reaches `/mcp` through a crafted path.

### Stateless, JSON only

- **No session.** The server neither sends nor expects `Mcp-Session-Id`. Every request to `/mcp` gets its own Kanboard client, MCP server and transport, built from that request's credentials and thrown away after it. Nothing is shared with another request: no `getMe()` result, no project lookup, no resolver cache.
- **No `initialize` needed first.** Each request stands alone, so a `tools/call` works without a preceding `initialize`.
- **No SSE.** Answers are always `Content-Type: application/json`. `GET /mcp` (open an SSE stream) and `DELETE /mcp` (end a session) answer `405`. The MCP SDK client sends a `GET /mcp` after `initialize`, gets the `405` and carries on.
- **Notifications.** A message without `id` (for example `notifications/initialized`) answers `202` with an empty body.

### Request rules for `POST /mcp`

Checked in this order: method → `Origin` → `Authorization` → application API user → the rules of [delegated mode](#delegated-identity-on-behalf-of) → body size → requests in flight (`503`) → JSON values and nesting → JSON → one message object → length of the `id` → the MCP SDK (`Accept`, `Content-Type`, message shape, protocol version). Everything up to the body size is decided from the request head. A body is only turned into text, measured and parsed once its request has a place among the requests in flight.

- **Exactly one message per request.** The body is one JSON-RPC message object. A batch (an array, even with one element or none) or any other JSON value answers `400` with code `-32600`. Reason: one request, with credentials nobody has checked yet, could otherwise start as many Kanboard calls as fit into the body.
- **`Content-Type: application/json`**, otherwise `415`.
- **`Accept: application/json, text/event-stream`**: both media types must be listed, otherwise `406`, although the answer is always JSON. `415` and `406` come from the MCP SDK.
- **Body at most 1 MiB** (1 048 576 bytes). See [Limits](#limits).
- **At most 5 000 JSON values, nested at most 64 levels deep.** A body above either limit answers `400` with code `-32600` and is not parsed. Text does not count, however long it is. See [Limits](#limits).
- **An `id` that is a string has at most 256 characters.** A longer one answers `400` with code `-32600`; the answer carries `"id": null` and does not repeat it. An `id` that is a number is not limited. See [Limits](#limits).
- **One request at a time per connection.** Send the next request of a connection after the answer to the previous one has arrived, as every HTTP client does by default. HTTP pipelining is not supported: a request sent while the previous one is still being executed is dropped, and the connection is closed. See [Limits](#limits).

## Authentication

```text
Authorization: Basic base64(<username>:<api_token>)
```

- `<username>` is the caller's Kanboard login and `<api_token>` that user's personal API token (Kanboard: **Profile → API**). It is the same pair Kanboard's own JSON-RPC API takes, and the server sends it to Kanboard on every call it makes for that request.
- **Use the API token, not the password.** Kanboard's JSON-RPC API also accepts the account's password in place of the token, unless two-factor authentication is on for that account (then only API tokens are accepted). The server passes on whatever it gets, so a client that sends a password works, and its password then travels with every request. Hand out API tokens; they can be revoked one by one.
- No other scheme or header carries credentials: `Bearer`, `Token`, or credentials in `X-Kanboard-*` headers, answer `401`. (`X-Kanboard-On-Behalf-Of-User-Id` names a person in [delegated mode](#delegated-identity-on-behalf-of); it is no credential.)
- **The server holds no credentials of its own.** `KANBOARD_USERNAME`, `KANBOARD_API_TOKEN` and `KANBOARD_AUTH_MODE` are not read in HTTP mode. If any of them is set, the server logs a warning at start naming the variables (never their values).
- **The Kanboard address is fixed** by `KANBOARD_URL`. No header or argument can change where a request, or its credentials, are sent.
- **A redirect from Kanboard is not followed.** If the JSON-RPC endpoint under `KANBOARD_URL` answers with a redirect (`301`, `302`, `303`, `307`, `308`), the call fails with `UPSTREAM_ERROR`: `Kanboard answered with a redirect (HTTP <status>), which is not followed. KANBOARD_URL must be the final URL of the Kanboard instance.` Following it would send the request, and to the same origin the caller's credentials, wherever the answer points. The target is not shown to the caller; the server logs it at level `warn` (`status`, `location`). Typical cause: `KANBOARD_URL` says `http://` and Kanboard redirects to `https://`. (The stdio transport still follows redirects, as before.)
- **Credentials are parsed, not checked up front.** A well-formed header with a wrong token passes `initialize` and `tools/list`, which make no call to Kanboard. The first tool call returns `AUTH_FAILED`.

### Parsing rules

The header is malformed, and answered with `401`, unless all of these hold:

1. The scheme is `Basic`, in any case, followed by one or more spaces and one base64 value. Spaces before and after are allowed; a tab or any other separator is not.
2. The value is standard base64 (RFC 4648 §4: `A–Z`, `a–z`, `0–9`, `+`, `/`) with its `=` padding, canonical (it encodes back to exactly itself), and at most 1024 characters long. base64url (`-`, `_`) is refused.
3. It decodes to valid UTF-8 without control characters (U+0000–U+001F, U+007F–U+009F) and without U+FEFF (byte order mark), wherever it stands. A leading byte order mark is not stripped: `<U+FEFF>jsonrpc` is malformed, not `jsonrpc`.
4. It contains a colon with a non-empty username before it and a non-empty token after it. The username ends at the first colon, so the token may contain colons.

### The application API user (`jsonrpc`)

- The username `jsonrpc` (exactly, lower case) is Kanboard's application API user. Its token acts with administrator rights on every project.
- Over HTTP it is **refused with `403` by default**, before the body is read and before any call to Kanboard.
- `KANBOARD_MCP_HTTP_ALLOW_APP_MODE=true` accepts it; such a request runs in app mode. The server logs a warning at start while the variable is on.
- Every other username runs in personal mode: Kanboard's own ACL for that user decides what the request may see and do. The exception: an account listed for [delegated mode](#delegated-identity-on-behalf-of) is served only on behalf of a person, never with its own view.

### Refusals

| Status | When | `error.message` | Header |
|--------|------|-----------------|--------|
| `401` | `Authorization` missing or malformed | `Unauthorized. Send your Kanboard username and API token as Authorization: Basic base64(<username>:<api_token>).` | `WWW-Authenticate: Basic realm="kanboard-mcp", charset="UTF-8"` |
| `403` | username `jsonrpc` while app mode is not allowed | `Forbidden: the application API user "jsonrpc" is not accepted by this server. Use the personal API token of a Kanboard user.` | — |
| `403` | an `Origin` that is not allowed | `Forbidden: this Origin is not allowed.` | — |

The body is `{"jsonrpc":"2.0","error":{"code":-32000,"message":"<message>"},"id":null}`.

Delegated mode adds four `403` and two `400` refusals of its own, checked after these: see [Delegated mode reference](./delegated-mode.md#refusals-before-kanboard-is-called).

## `Origin` and `KANBOARD_MCP_HTTP_ALLOWED_ORIGINS`

- A request to `/mcp` that carries an `Origin` header is refused with `403`, even with valid credentials, unless the value is exactly one of `KANBOARD_MCP_HTTP_ALLOWED_ORIGINS`. Default: none, so every request with `Origin` is refused. Browsers send `Origin`; server-to-server clients do not and are not affected. This keeps a web page from driving a server on `localhost` through a user's browser.
- `Origin` is checked before `Authorization`: a refused origin gets `403`, not `401`.
- Format: a comma-separated list of `scheme://host[:port]` (`http` or `https`), in lower case, without path or trailing slash, exactly as a browser sends it. An invalid entry stops the server at start.
- **Allowing an origin only lifts this refusal.** The server sends no CORS headers and answers no preflight (`OPTIONS /mcp` → `405`), so a page of another origin still cannot call it through a browser by that alone.
- `/healthz` does not look at `Origin`.

## Delegated identity (on behalf of)

Off by default. With `KANBOARD_MCP_HTTP_DELEGATION=true`, a service account named in `KANBOARD_MCP_HTTP_DELEGATE_USERS` sends its own `Authorization` and the header `X-Kanboard-On-Behalf-Of-User-Id: <numeric Kanboard user id>`. The server then answers with the read tools only, and only about the active projects that the service account and that person share in Kanboard. Something the person may not see answers like something that does not exist.

- The header is never ignored: it is refused with `403` while delegation is off and from any account that is not listed, and a listed account is refused with `403` **without** it.
- An account that is not listed and sends no header is served as before (mode 2), unless its username differs from a listed one only in case, accents, trailing blanks or invisible format characters such as a zero-width space (`403`: Kanboard may take it for that account).
- The full contract (variables, refusals, what is visible, cost, cache, logs): [Delegated mode reference](./delegated-mode.md). Setup: [Serve an assistant on behalf of users](../how-to/serve-an-assistant-on-behalf-of-users.md).

## Environment variables

| Variable | Default | Rule |
|----------|---------|------|
| `KANBOARD_URL` | — (required) | `http` or `https` base URL of your Kanboard; a path prefix is allowed; no credentials, query or fragment. Trailing slashes are stripped. The error message never repeats the value. |
| `KANBOARD_MCP_TRANSPORT` | `stdio` | `stdio` or `http`. `--transport` wins. |
| `KANBOARD_MCP_HTTP_HOST` | `127.0.0.1` | Address to bind. In a container: `0.0.0.0`. |
| `KANBOARD_MCP_HTTP_PORT` | `3001` | Integer from 1 to 65535. |
| `KANBOARD_MCP_HTTP_ALLOWED_ORIGINS` | none | Comma-separated origins; see [`Origin`](#origin-and-kanboard_mcp_http_allowed_origins). |
| `KANBOARD_MCP_HTTP_ALLOW_APP_MODE` | `false` | `true` or `false`. |
| `KANBOARD_MCP_HTTP_MAX_IN_FLIGHT` | `32` | Integer from 1 to 256: requests to `/mcp` in flight at the same time; one more answers `503`. It is one of the two numbers the memory of the server scales with: see [Limits](#limits). |
| `KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB` | `24` | Integer from 8 to 4096: MiB of Kanboard answers that all requests in flight may hold together. One answer may have a quarter of it (6 MiB with the default). A larger answer, and one there is no room for, fails its tool call with `UPSTREAM_ERROR`. The other number the memory scales with: see [Limits](#limits). |
| `KANBOARD_MCP_ALL_PROJECTS_MAX` | `50` | Integer from 1 to 200: most projects one search over all of a caller's projects covers (`search_tasks` with `all_projects: true`, `list_my_tasks` without a project). A caller with more gets `VALIDATION_ERROR` naming the variable and both numbers, before any search. All the searches of one call are one batch and one answer of Kanboard, bounded by the cap of one answer. Cost: [Tools reference, `list_my_tasks`](./tools.md#list_my_tasks). |
| `KANBOARD_MCP_HTTP_DELEGATION` | `false` | `true` or `false`: [delegated mode](./delegated-mode.md). |
| `KANBOARD_MCP_HTTP_DELEGATE_USERS` | none | Comma-separated usernames of the service accounts that may delegate; required when delegation is on; never `jsonrpc`. |
| `KANBOARD_MCP_HTTP_DELEGATION_CACHE_SECONDS` | `60` | Integer from 0 to 60: how long a person's projects are remembered in delegated mode; `0` turns the cache off. |
| `KANBOARD_MCP_READ_ONLY` | `false` | `true` or `false`. `--read-only` wins. |
| `KANBOARD_TIMEOUT_MS` | `15000` | Positive integer: timeout of each Kanboard call, in milliseconds. |
| `LOG_LEVEL` | `info` | `trace`, `debug`, `info`, `warn`, `error` or `fatal`. Unset or empty means `info`. |

- An empty optional variable counts as not set, `LOG_LEVEL` included. A compose file that forwards `${VAR:-}` produces exactly that.
- The boolean variables accept exactly `true` or `false`. Anything else stops the start, so a typo never silently turns a protection off.
- `KANBOARD_MCP_HTTP_MAX_IN_FLIGHT`, `KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB` and `KANBOARD_MCP_ALL_PROJECTS_MAX` are written as plain integers: no sign, no blanks, no unit and no leading zero. `05` or `64MB` stops the start with a message that names the variable, its range and its default.
- **Not read in HTTP mode:** `KANBOARD_USERNAME`, `KANBOARD_API_TOKEN`, `KANBOARD_AUTH_MODE`. When any is set, the server warns at start, for example: `KANBOARD_USERNAME / KANBOARD_API_TOKEN are set but ignored by the http transport: every request must send its own Authorization header`.

Every variable, for both transports: [Configuration reference](./configuration.md).

## Read-only mode

- With `--read-only` or `KANBOARD_MCP_READ_ONLY=true` only the tools annotated `readOnlyHint: true` are registered, and `tools/list` shows only those. It works the same for stdio and HTTP. Which tools read and which write: [Tools reference](./tools.md).
- A call to a tool that is not registered is answered by the MCP SDK as a tool result with `isError: true` and the text `MCP error -32602: Tool <name> not found`. Nothing reaches Kanboard.
- A request in [delegated mode](#delegated-identity-on-behalf-of) always gets the read tools only, whatever this setting says.

## What HTTP mode turns off

- **`.kanboard.yaml`.** It is not read: a file in the server's working directory has no effect, and there is no process-wide project cache. A tool that works on a project needs `project_id` or `project_identifier` in its arguments, otherwise:

  ```text
  VALIDATION_ERROR: Cannot resolve project context: project_id or project_identifier is required.
  ```

- **`attach_file_to_task`.** It is not registered: it reads a path on the disk of the machine the server runs on, which over HTTP is the server's disk, not the caller's. `delete_task_file` stays.
- **Credentials from the environment.** See [Authentication](#authentication).
- **The `getMe()` call at construction.** It is not made in advance. The first tool that needs the caller's identity calls it, at most once per request.

## Limits

Anyone who reaches the port can open a connection and start a request without valid credentials. What that may cost the server is bounded, and so is what a caller with valid credentials can make Kanboard send back:

| Limit | Value |
|-------|-------|
| Request head complete | within 10 s |
| Whole request (head and body) received | within 30 s after the head has arrived |
| Request body on `/mcp` | 1 MiB (1 048 576 bytes) |
| JSON values in a request body | 5 000 |
| Nesting of arrays and objects in a request body | 64 levels |
| JSON-RPC `id` that is a string | 256 characters |
| Text of an error answer | 4 096 characters; the rest is cut |
| Open connections at the same time | 256; further ones are dropped |
| Requests in flight per connection | one; the next is served when the answer is out, a pipelined one never |
| Pipelined requests dropped per connection | 16; one more while an answer is still in flight cuts the connection |
| Requests to `/mcp` in flight at the same time | 32 (`KANBOARD_MCP_HTTP_MAX_IN_FLIGHT`, 1 to 256), on all connections together; one more answers `503` |
| Kanboard answers held by all requests in flight together | 24 MiB (`KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB`, 8 to 4096); an answer there is no room for fails its tool call |
| One answer of Kanboard | a quarter of that: 6 MiB; a larger one fails its tool call |
| Answer taken by the client | within 30 s after the server has written it |
| Messages per request | one (no batch) |
| Each Kanboard call | `KANBOARD_TIMEOUT_MS` (default 15 s) |
| Redirects of the Kanboard endpoint | not followed |
| Requests in flight at shutdown | 5 s to finish |

These values are built in, except two: the number of requests in flight (`KANBOARD_MCP_HTTP_MAX_IN_FLIGHT`) and the budget for Kanboard's answers (`KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB`).

- The 10 s for the head are checked every second; the 30 s run as a timer per request. When one expires the client gets `408` and the connection is closed. They bound how long a client may take to *send* its request; once it has arrived, the answer is bounded by the Kanboard calls it makes.
- **What the limits add up to.** At any moment the server holds at most:
  - 256 request bodies that are still arriving, 1 MiB each, as bytes outside the JavaScript heap. A body stays bytes until its request has a place among the requests in flight; a request that finds none is answered `503` and its bytes are dropped, neither measured nor parsed.
  - 32 requests in flight (`KANBOARD_MCP_HTTP_MAX_IN_FLIGHT`), each with its own Kanboard client, MCP server, answer and parsed message. There are never more parsed messages than requests in flight.
  - Per connection one written answer, for at most 30 s, plus one request that waits for it and up to 16 pipelined requests that are never served. An answer that reports an error repeats at most 4 096 characters of its request.
  - 24 MiB of Kanboard answers (`KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB`), held by the requests in flight together, at most 6 MiB in one answer. This is the only part that needs a caller Kanboard accepts.

  The 256 connections alone do not bound the work: the cap on requests in flight does. The price of the connection limit: whoever reaches the port directly can occupy every slot with silent connections for up to 10 s at a time.
- **How much memory that is.** Measured on Node.js 24.12, macOS, arm64, with `--max-old-space-size=512`, the server started from source. "Heap" is the JavaScript heap in use after a full garbage collection; the idle server takes 22.5 MiB. Two things add up: what the requests in flight hold of their own bodies, and what they hold of Kanboard's answers.

  What a request holds of its body, measured with the costliest 1 MiB bodies found that the limits allow:

  | Request in flight | Heap per request |
  |---|---|
  | 4 980 values spent on objects whose member names are array indices (1.0 MiB from 41 KiB of text), the rest of the megabyte one string with a character outside Latin-1 (two bytes per character in memory), in the `_meta` of a tool call that waits for Kanboard | 3.1 MiB |
  | The same objects, and the megabyte as the `content` of `create_comment`, while Kanboard holds that call: the text is held a second time in the call to Kanboard | 5.0 MiB |

  What the requests hold of Kanboard's answers, measured with the budget full and clients that do not take their answers:

  | Kanboard answers held | Heap per MiB of answer |
  |---|---|
  | Answers to `list_comments` whose comments are text of escaped quotes and backslashes with one character outside Latin-1. The tool returns them whole | up to 6.1 MiB |
  | Answers to `list_comments` whose comments are plain text with one character outside Latin-1 (two bytes per character in memory) | 4.1 MiB |
  | Answers to `list_tasks` whose task titles are such text, read a second time for the names of the page | 2.1 MiB |

  So the heap in use is at most about **requests in flight × 5.0 MiB + budget × 6.1 + 22 MiB**:

  | `KANBOARD_MCP_HTTP_MAX_IN_FLIGHT` | `KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB` | Heap in use by that formula |
  |---|---|---|
  | 16 | 24 | 248 MiB |
  | 32 (default) | 24 (default) | 328 MiB (measured: 307 MiB) |
  | 64 | 24 | 488 MiB |
  | 32 | 64 | 572 MiB (with a 512 MB heap, a budget of 64 MiB ended the server: measured) |

  Only the rows that say so were measured; the others are the formula. The formula is what the requests hold once their answers are built. While an answer is parsed and written out it exists several times over, so the result has to stay well below the heap limit: with the defaults it is 328 MiB, 64 % of a 512 MiB heap, and the worst case measured held 307 MiB (60 %).

  What was measured with the defaults (—: not recorded in that run):

  | Case | Heap in use | Heap before a collection, peak | Resident memory, peak |
  |---|---|---|---|
  | **Both at once:** 28 `create_comment` calls with the costliest bodies, held by Kanboard, and 4 `list_comments` answers of escaped quotes just below the 6 MiB cap that fill the budget and are not taken | 307 MiB | 326–361 MiB | 783–826 MiB |
  | 32 `create_comment` calls with the costliest bodies, held by Kanboard | 184 MiB | — | — |
  | 32 `list_comments` calls with answers of escaped quotes just below the cap, not taken: some are served and fill the budget, the others are told to repeat the call | 168 MiB (6.07 MiB per MiB of budget) | — | 640 MiB |
  | The 28 `create_comment` calls of the first row, and 32 clients that take answers of escaped quotes just below the cap as fast as they come | — | 435 MiB (85 % of the heap limit) | 1,039 MiB |
  | 32 `list_comments` calls whose answers are 13 MB each (100 comments of 65 000 characters), above the cap, not taken: every one refused, no answer read to its end | 24 MiB | — | 258–280 MiB |

  - **Bodies and answers add up.** With a budget of 64 MiB a milder form of the first case (answers of 15.9 MiB without quotes) ended a server with a 512 MB heap within three seconds, twice out of two. With a budget of 32 MiB the first case took 355 MiB (69 %). With the default budget it stays at 307 MiB, 60 % of the heap.
  - The second row of the first table, and everything about Kanboard's answers, needs a caller Kanboard accepts. A caller with made-up credentials reaches the first row: 121 MiB measured with 32 in flight.
  - 250 connections at once with such bodies and made-up credentials, whether the answers were read or not: at most 36 MiB of heap in use after a collection and 152 MiB before one, the server alive and `/healthz` answering, for `tools/list`, `ping`, an unknown tool and arguments that a tool refuses. What such a flood holds outside the heap is bounded by no setting: in a Linux container (Node.js 22) 250 connections that each send a 1 MiB body took 250 to 423 MiB of container memory, whatever the requests in flight, the budget and the heap limit were ([Small deployment](../how-to/deploy-http-transport.md#small-deployment)).
  - **Resident memory (RSS) is what a container limit has to cover, not the heap**, and it is far more than the heap in use. Kanboard's answers are bytes outside the heap while they arrive, and again on their way out to the client; so are the bodies that are still arriving (up to 256 MiB). And the heap is allowed to grow towards its limit before it is collected: clients that simply take large answers quickly drive resident memory higher (1,039 MiB) than clients that hold them (826 MiB).
  - Node.js sizes its heap from the memory of the machine or the container. Give the process a heap limit that holds the worst case of your settings (`--max-old-space-size`, in MiB), and the container a memory limit well above the heap limit: with the defaults and a heap of 512 MiB the most measured was 1,039 MiB of resident memory, so a container of 1 GiB is not enough: give it at least 1.25 GiB. Or lower the two variables: a profile for a container of 384 MiB is in [Deploy the HTTP transport, Small deployment](../how-to/deploy-http-transport.md#small-deployment).
  - The defaults were measured on one platform, macOS, with the server started from source; the small profile of the deploy how-to on Linux, in a container with Node.js 22. Not measured: a real Kanboard, the defaults on Linux. Measure on yours before you raise a setting far above its default.
- **5 000 JSON values, 64 levels.** The size of a body does not bound what it parses into: 1 MiB of `[[],[],…]` is 350 000 arrays and took 13.4 MiB of memory per request. So a body is measured as text before it is parsed, and one above a limit answers `400` with code `-32600` (`Invalid request: the message has too many JSON values (limit: 5000).` or `Invalid request: the message is nested too deeply (limit: 64 levels).`) without being parsed. The check comes after the `Authorization` header is parsed, but Kanboard has not checked the credentials at that point, so it is what bounds a caller with made-up ones.
  - **How values are counted:** every `{` and `[`, every `,`, plus one, outside of strings. That is each object, array, string, number, `true`, `false` and `null` once, and each empty object or array twice. The name of a member is not a value. Whatever stands inside a string is not counted: a comment of 900 KiB full of commas, brackets and quotes is one value.
  - **Depth:** the message itself is level 1, `params` level 2, the `arguments` of a tool call level 3.
  - No registered tool comes near either limit: the largest call a tool accepts, a `create_tasks_batch` of 100 tasks with 12 fields each, is 1 309 values.
  - What a value costs depends on what it is. The costliest found is an object whose member names are array indices: up to 216 bytes per value. With 20 000 values such a body took 5.9 MiB per request; that is why the limit is 5 000.
  - The parsed message is emptied as soon as its response is closed.
- **An `id` of at most 256 characters.** The `id` of a message comes back in its answer, whatever the method is. A megabyte of `id` was therefore held twice per request, and four times its size when one character was outside Latin-1. A string `id` longer than 256 characters (UTF-16 code units) answers `400` with code `-32600` and `Invalid request: the id of the message is too long (limit: 256 characters).`; the answer has `"id": null`. Numbers are not limited. An `id` that is neither a string nor an integer is refused by the MCP SDK, as before. No client in use sends more than a UUID (36 characters).
- **An error answer repeats at most 4 096 characters.** The MCP SDK writes the value it refuses into its error text: the name of an unknown tool, an argument outside the allowed values (once per alternative), the name of an argument no tool knows. A megabyte of escaped quotes as the `status` of `create_subtask` came back three times, each quote escaped twice: 13.7 MiB of heap and 6 MiB of bytes per request, which a client that does not read held for 30 s; 64 of those ended a server with a 512 MB heap. So the `message` of a JSON-RPC error (and its `data`, when that is a string), and each text of a tool result with `isError: true`, is cut to 4 096 characters followed by `… (truncated)`. A character outside the BMP is never cut in half; `data` that is an object or array is left out when it is larger than that. A successful result is never cut, and an error within the limit is byte for byte what it was. The answers the MCP SDK writes itself, past this cut, do not repeat the value either: a megabyte as `jsonrpc` gets the fixed `Parse error: Invalid JSON-RPC message` (101 bytes), as `method` the fixed `Method not found` (77 bytes), as the `method` of a notification `202` without a body.
- **One request in flight per connection; pipelining is not supported.** A request that arrives on a connection while the previous one is still being executed is not executed, not answered and not counted. The answer in flight carries `Connection: close` when its head was not sent yet, and the connection is closed as soon as that answer is out. Until then the connection is still read: Node.js resumes it after every complete request, so further pipelined requests are taken off the wire as they arrive, and dropped. Only the body of such a request stops that, because nobody reads it: Node.js buffers a bounded part of it and reads no further. At most 16 requests are dropped this way. One more that arrives while the answer in flight is still not out cuts the connection at once, together with the request in flight; once that answer is out the connection is closed in order, however many requests were behind it. The server logs one warning per such connection.
  - A request that arrives when the previous answer is already written, but has not left the server completely, waits and is served as soon as that answer is out. A client that waits for each answer can be that far ahead of the server, so it must not lose a request for it. One request can wait per connection. If another arrives behind it, the client is pipelining, and that other request is never served. The waiting one is still served when its turn comes before the server has read the request behind it, and the connection is closed after its answer. When the server reads the request behind it first, the connection is closed as soon as the answer before them is out, and the waiting request is dropped with it.
  - No MCP client in use pipelines (fetch, undici, the MCP SDK and browsers wait for each answer). A keep-alive client that sends one request after another on the same connection is served as always.
- **`503` when 32 requests are in flight** (or the number set with `KANBOARD_MCP_HTTP_MAX_IN_FLIGHT`). A request to `/mcp` counts from the moment its body has arrived completely, before the body is measured and parsed, until its response is closed. A body that is then refused with `400` gives its place back at once. While 32 are counted, one more answers `503` with `Retry-After: 1` and the message `Server busy: too many requests are being served. Retry in a moment.`: its body is not parsed, nothing is built and Kanboard is not called for it. So a request above the cap answers `503` whatever its body holds, also where the body alone would answer `400`. The checks that need no body still answer as usual (`401`, `403`, `413`). `/healthz` is never counted and never refused.
- **24 MiB of Kanboard's answers, at most 6 MiB in one** (`KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB`; one answer may have a quarter of it). The limits above bound what a request may hold. What Kanboard answers to it they do not: the task list of a large project, or the comments of one task, can be megabytes, and whoever may write to a project can make them so. Without this limit, 32 calls of `list_comments` for a task with 100 comments of 65 000 characters, their answers not taken, ended a server with a 512 MB heap in under two seconds. So the server counts every byte of a Kanboard answer as it arrives (after decompression), for the request that caused it, and collects it in one buffer that grows with it, never as one object per piece that arrives (an answer sent a byte at a time would otherwise cost far more heap than its size).
  - **One answer above 6 MiB** is not read: when it declares its length, not at all; otherwise up to the byte that passes the limit. Its tool call fails with `UPSTREAM_ERROR [<method>]: Kanboard's answer is larger than this server reads (limit: 6 MiB per answer). Narrow the request: use a search, or a smaller project scope.` In [delegated mode](./delegated-mode.md#not-visible--does-not-exist) such an answer about one task, or about a project looked up by identifier or name, answers `NOT_FOUND` instead.
  - **All answers together above 24 MiB.** The bytes of a request stay counted until its response is closed: what was parsed from them, and the answer built from that, live until then. While the requests in flight hold 24 MiB together, an answer that does not fit is dropped where the budget ends, and its tool call fails with `UPSTREAM_ERROR [<method>]: This server is holding too much Kanboard data for other requests right now. Repeat the call in a moment; narrow it (a search, a smaller project scope) if it keeps failing.` What was read of the dropped answer is given back at once; the request keeps none of it.
  - Neither failure is retried by the server, although reads are otherwise: the same answer would come back. The second one is worth repeating by the caller, the first is not. That is for a read: for a write both texts end with `The write may be stored: check before a retry` instead of the advice, because Kanboard has answered it.
  - An answer that stops arriving fails like a request that got no answer: once `KANBOARD_TIMEOUT_MS` has passed, with `TIMEOUT` (not retried); when the connection breaks off, as a network error (`UPSTREAM_ERROR [<method>]: Network error: …`), which a read retries.
  - Every Kanboard call of a request is counted: single calls, batches, and in delegated mode the lookup of the person's projects. A lookup that fails this way fails the request; nothing is released without it.
  - It is the size of the list in Kanboard that counts, not the page a tool returns: `list_tasks` reads every task of the project and `list_comments` every comment of the task before it pages. `search_tasks` with a query that narrows, or a smaller project, is what "narrow the request" means.
  - It also limits how many large answers are served at the same time: the budget divided by their size. With the default, four requests whose answers are 6 MiB each; a fifth is told to repeat the call until one of the four responses is closed. A client that does not take its answer holds its share for up to 30 s.
  - stdio is not limited: there the process serves one user, and reads whatever Kanboard answers.
- **30 s to take an answer.** From the moment the server writes an answer, the client has 30 s to take all of it; after that the connection is closed. An answer nobody reads would otherwise keep its memory, its connection and its place among the requests in flight for as long as the client likes.
- **A request ends with its client.** When the client closes the connection before it has its answer, the Kanboard call that is pending for it is cancelled, it is not retried, and no further Kanboard call is made for that request. A write that Kanboard had already received may still have happened.
- There is no rate limiting. That is the reverse proxy's job. The [pace of stdio](../explanation/retry-and-redaction.md#the-pace-over-stdio) does not apply to HTTP.
- **`413`.** A declared `Content-Length` above 1 MiB is refused without reading the body; a body without a declared length as soon as it passes the limit. The server then reads and discards the rest of the body for a bounded time (at most another 1 MiB, at most 5 s, and only while the client keeps sending) before it answers, so that the answer reaches the client. If the body ended within those bounds the connection stays open; otherwise the answer says `Connection: close` and the connection is cut.
- **`Expect: 100-continue`** (curl sends it for a large body): the server sends `100 Continue` only after the method, `Origin`, `Authorization`, app-mode and delegation checks have passed. A refusal comes at once, before the client sends its body.

## Status codes

Errors the server writes on `/mcp` have the form `{"jsonrpc":"2.0","error":{"code":<code>,"message":"<message>"},"id":null}`.

| Status | When | `code` | `message` or body |
|--------|------|--------|-------------------|
| `200` | An MCP response, including a failed tool (`isError: true`) | — | JSON-RPC result. An error text longer than 4 096 characters ends with `… (truncated)` |
| `202` | A notification | — | empty |
| `400` | The body is not valid JSON | `-32700` | `Parse error: the body is not valid JSON.` |
| `400` | The body holds more than 5 000 JSON values | `-32600` | `Invalid request: the message has too many JSON values (limit: 5000).` |
| `400` | The body nests arrays and objects more than 64 levels deep | `-32600` | `Invalid request: the message is nested too deeply (limit: 64 levels).` |
| `400` | The body is a batch (array) or not a JSON object | `-32600` | `Invalid request: send exactly one JSON-RPC message object per HTTP request. Batches are not accepted.` |
| `400` | The `id` of the message is a string longer than 256 characters | `-32600` | `Invalid request: the id of the message is too long (limit: 256 characters).` |
| `400` | A JSON object that is not a JSON-RPC message; an unsupported `Mcp-Protocol-Version` header | `-32700` / `-32000` | Message of the MCP SDK |
| `400` | Delegated mode: the old header `X-Kanboard-On-Behalf-Of`, or an `X-Kanboard-On-Behalf-Of-User-Id` that is not one positive integer. Decided from the head, so before every other `400` | `-32600` | `VALIDATION_ERROR: …`; see [Delegated mode](./delegated-mode.md#refusals-before-kanboard-is-called) |
| `401` | `Authorization` missing or malformed (header `WWW-Authenticate`) | `-32000` | See [Refusals](#refusals) |
| `403` | `Origin` not allowed, or the `jsonrpc` user while app mode is off | `-32000` | See [Refusals](#refusals) |
| `403` | Delegated mode: the header while delegation is off or from an account that is not listed; a listed account without it; another spelling of a listed account | `-32000` | See [Delegated mode](./delegated-mode.md#refusals-before-kanboard-is-called) |
| `404` | Unknown path | — | `{"error":"Not found."}` |
| `405` | `/mcp` with any method other than `POST`, including `GET`, `DELETE` and `OPTIONS` (header `Allow: POST`) | `-32000` | `Method not allowed. Use POST.` |
| `405` | `/healthz` with any method other than `GET` (header `Allow: GET`) | — | `{"error":"Method not allowed. Use GET."}` |
| `406` | `Accept` does not list both media types | `-32000` | Message of the MCP SDK |
| `408` | The request head did not arrive within 10 s | — | answered by Node.js, connection closed |
| `408` | The request body did not arrive within 30 s (header `Connection: close`) | — | `{"error":"Request timeout."}` |
| `413` | The body is larger than 1 MiB | `-32000` | `Request body too large.` |
| `415` | `Content-Type` is not `application/json` | `-32000` | Message of the MCP SDK |
| `500` | An unexpected error in the server | `-32603` | `Internal server error.` |
| `503` | 32 requests to `/mcp` (`KANBOARD_MCP_HTTP_MAX_IN_FLIGHT`) are in flight already (header `Retry-After: 1`). The body is not parsed, so this comes before every `400` of the body | `-32000` | `Server busy: too many requests are being served. Retry in a moment.` |
| `503` | A request that arrives on an open connection after shutdown began (header `Connection: close`) | — | `{"error":"The server is shutting down."}` |

Every answer the server writes itself, and every MCP response, carries `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.

## Tool errors

A tool that fails still answers HTTP `200`: the JSON-RPC result is a tool result with `isError: true` and a text that starts with a stable code (`AUTH_FAILED`, `FORBIDDEN`, `NOT_FOUND`, `VALIDATION_ERROR`, `UPSTREAM_ERROR`, `TIMEOUT`, `CONFIG_ERROR`, `INTERNAL_ERROR`). The codes, their meaning and the retry policy: [Errors reference](./errors.md).

Three that matter over HTTP:

- **`AUTH_FAILED`** — Kanboard answered HTTP 401: the username or the token of this request is wrong. Shows up at the first tool call, not at `initialize`.
- **`FORBIDDEN`** — Kanboard answered HTTP 403: the user is authenticated, but may not do this. Kanboard answers 403 also for a task or project id that does not exist, so with a personal token a missing id is `FORBIDDEN`, not `NOT_FOUND` ([Errors reference](./errors.md#a-task-or-project-that-does-not-exist)). In delegated mode the texts are fixed: [Delegated mode reference](./delegated-mode.md#not-visible--does-not-exist).
- **`UPSTREAM_ERROR`** with `Kanboard's answer is larger than this server reads …` or `This server is holding too much Kanboard data for other requests right now. …` — the answer of Kanboard passed a limit of this server: see [Limits](#limits). Narrow the first; repeat the second. A write may be stored, and its text says so: check before you repeat it.

**Known gap: arguments that do not match a tool's input schema** (wrong type, unknown field, value out of range) are rejected by the MCP SDK before any code of this server runs. The answer is a tool result with `isError: true` whose text starts with `MCP error -32602: Input validation error: Invalid arguments for tool <name>:`, not with one of the codes above. Branch on `isError`, and treat a text that starts with `MCP error -32602` as invalid input.

## Logging

All logs are JSON lines on stderr.

- **One access line per request**, message `http request`, with `req_id`, `method`, `path` (without the query string), `status`, `duration_ms` and, once the `Authorization` header has been parsed, `user` (the Kanboard username) and `user_verified`:

  ```json
  {"level":30,"req_id":"<uuid>","method":"POST","path":"/mcp","status":200,"duration_ms":18,"user":"alice","user_verified":true,"msg":"http request"}
  ```

  (Pino's own `time`, `pid` and `hostname` fields are left out here.)

- A refused `jsonrpc` request still names `user`; a `401` has none.
- A request in delegated mode adds `on_behalf_of` (the person's Kanboard user id) and `"delegated": true`; a request refused by the rules of delegated mode adds `refused` with the reason code ([Delegated mode, Logs](./delegated-mode.md#logs)).
- `user` is the username the request **claims**. `user_verified` is `true` once Kanboard answered a call made with those credentials with an HTTP 2xx status in that request (it answers 401 to wrong ones); only then has Kanboard accepted the name with its token. Otherwise it is `false`, and `user` is the claimed name only: so for `initialize` and `tools/list` (no Kanboard call), for every refusal, for a request whose Kanboard calls got no 2xx answer, and in delegated mode for a tool call answered from the person's remembered projects alone, without a Kanboard call (for example `get_project` of a project outside them).
- `path` is the parsed, normalised path of the request target, without host and query string. Requests are routed by the exact target instead, so a `404` line can show `/mcp`: the target was then something that only normalises to it, such as `/x/../mcp`.
- A request the client gave up before it was answered is logged with `"status": null` and `"aborted": true`. An answer that was written but never taken completely (the client went away, or the 30 s passed) is logged with its `status` and `"aborted": true`.
- A pipelined request is not executed and gets no access line. The server logs one warning per connection instead, without any part of the request. A request that waited for the previous answer to go out is logged like any other, from the moment it is served.
- `/healthz` requests are logged at level `debug` only.
- **Never logged:** the token, the `Authorization` header, the encoded credentials, any other request header, the query string, a request body or a response body. The logger also redacts `authorization` / `Authorization` fields (including `req.headers.authorization`) as a second line of defence.
- **Warnings while running:** a pipelined request (once per connection); a redirect answered by Kanboard (`method`, `status`, `location`).
- **Warnings at start:** stdio credentials set but ignored; `LOG_LEVEL` `debug` or `trace` (they log details of the Kanboard calls of every caller — do not use them on a shared production server); a non-loopback `KANBOARD_MCP_HTTP_HOST` (credentials travel unencrypted unless a TLS proxy or a trusted network is in front); `KANBOARD_MCP_HTTP_ALLOW_APP_MODE=true`; `KANBOARD_MCP_HTTP_DELEGATION=true` (naming the delegating accounts); `KANBOARD_MCP_HTTP_DELEGATE_USERS` set while delegation is off.

## Shutdown

- On `SIGINT` or `SIGTERM` the server stops accepting connections. A connection that owes no answer (idle keep-alive, never used, or still sending a request head) is closed at once. A connection with a request in flight is closed as soon as its answer is out completely, never in the middle of it. Whatever is still open after 5 s is cut. The process then ends with exit code 0. The 5 s stay below the 10 s Docker waits on `docker stop`.
- A request that is cut after the 5 s has its pending Kanboard call cancelled and makes no further one, so a slow Kanboard does not keep the process running past the grace period. A write that Kanboard had already received may still have happened.
- An answer written during shutdown carries `Connection: close`. A request that arrives on an open connection after shutdown began is not executed: one that arrives while an answer is still owed is dropped with its connection, which is closed after that answer; any other gets `503`. Either way the client sees a closed connection or a `503` it can retry.
- Known edge: when an answer was sent before its request body had fully arrived (a `401`, for example), closing can reset the connection and the client may not see the answer. The request was refused either way.
- A second signal during shutdown, `SIGINT` or `SIGTERM`, cuts every open connection at once. This also works in a container, where the server runs as PID 1.

## Not included

TLS, rate limiting, sessions, SSE (no fallback to the old HTTP+SSE transport either), JSON-RPC batches, HTTP pipelining, CORS, metrics, `attach_file_to_task`, `.kanboard.yaml`, writes in delegated mode.

## See also

- [Deploy the HTTP transport](../how-to/deploy-http-transport.md)
- [Configuration reference](./configuration.md)
- [Errors reference](./errors.md)
- [Tools reference](./tools.md)
- [Delegated mode reference](./delegated-mode.md)
- [Authentication modes](../explanation/authentication-modes.md)
