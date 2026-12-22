# Configuration reference

Every knob the Kanboard MCP server exposes — command-line arguments, environment variables, `.kanboard.yaml` fields, defaults, and validation rules.

---

## Command-line arguments

| Argument | Default | Description |
|----------|---------|-------------|
| `--transport <stdio\|http>` (or `--transport=<stdio\|http>`) | `stdio` | Transport to start. Overrides `KANBOARD_MCP_TRANSPORT`. Any other value exits with code 1. |
| `--read-only` | off | Register only the read tools. Same as `KANBOARD_MCP_READ_ONLY=true`, and wins over it. |

An unknown argument is ignored with a warning on stderr for stdio (as in 0.3.6), and refused with exit code 1 for HTTP. Details: [HTTP transport reference](./http-transport.md#command-line-arguments).

## Environment variables

### Which transport reads what

| Variable | stdio | HTTP |
|----------|-------|------|
| `KANBOARD_URL` | required | required |
| `KANBOARD_API_TOKEN`, `KANBOARD_USERNAME`, `KANBOARD_AUTH_MODE` | read | **not read** (a warning at start names those that are set) |
| `KANBOARD_MCP_TRANSPORT`, `KANBOARD_MCP_READ_ONLY`, `KANBOARD_TIMEOUT_MS`, `LOG_LEVEL` | read | read |
| `KANBOARD_MCP_HTTP_*` (nine variables) | not read | read |

Variables that only the integration tests read are listed [at the end](#integration-test-variables).

### Both transports

| Variable | Default | Valid values | Description |
|----------|---------|--------------|-------------|
| `KANBOARD_URL` | — (required) | An `http://` or `https://` URL; HTTPS for anything beyond a local machine. Over HTTP also without credentials, query or fragment (a path prefix is allowed). Trailing slashes are stripped. | Base URL of your Kanboard instance |
| `KANBOARD_MCP_TRANSPORT` | `stdio` | `stdio` or `http`; empty counts as `stdio`. Anything else exits with code 1. | Transport to start; `--transport` wins |
| `KANBOARD_MCP_READ_ONLY` | `false` | Exactly `true` or `false`; empty counts as `false`. Anything else stops the start, in both transports. | Register only the tools annotated `readOnlyHint: true`; `--read-only` wins |
| `KANBOARD_TIMEOUT_MS` | `15000` | Positive integer; empty counts as unset | Timeout of each Kanboard call, in milliseconds |
| `LOG_LEVEL` | `info` | `trace`, `debug`, `info`, `warn`, `error` or `fatal`. Over HTTP empty counts as unset, and any other value stops the start; over stdio an empty or other value starts the server in degraded mode (see [Validation timing](#validation-timing)). | Pino log level. Over HTTP, `debug` and `trace` log details of every caller's Kanboard calls; the server warns about it at start. |

### stdio only

| Variable | Default | Valid values | Description |
|----------|---------|--------------|-------------|
| `KANBOARD_API_TOKEN` | — (required) | At least 16 characters after trimming | API token: a user's personal token, or the application token in app mode |
| `KANBOARD_AUTH_MODE` | `personal` | `personal` or `app`. Empty is invalid. | [Authentication mode](../explanation/authentication-modes.md) |
| `KANBOARD_USERNAME` | — (required in personal mode) | Non-empty after trimming | Your Kanboard login. Ignored in app mode (with a warning when set). |

### HTTP transport variables

Read only when the server runs with `--transport http` (or `KANBOARD_MCP_TRANSPORT=http`). An empty variable counts as not set.

| Variable | Default | Valid values | Description |
|----------|---------|--------------|-------------|
| `KANBOARD_MCP_HTTP_HOST` | `127.0.0.1` | Any address or host name | Address to bind. Set `0.0.0.0` in a container. |
| `KANBOARD_MCP_HTTP_PORT` | `3001` | Integer from 1 to 65535 | TCP port |
| `KANBOARD_MCP_HTTP_ALLOWED_ORIGINS` | none | Comma-separated `scheme://host[:port]`, lower case, no path, no trailing slash | `Origin` values that are not refused with `403`. It sends no CORS headers. |
| `KANBOARD_MCP_HTTP_ALLOW_APP_MODE` | `false` | Exactly `true` or `false` | Accept requests as Kanboard's application API user `jsonrpc` (administrator rights). Refused with `403` by default. |
| `KANBOARD_MCP_HTTP_MAX_IN_FLIGHT` | `32` | Integer from 1 to 256, written plainly (no sign, blank, unit or leading zero) | Requests to `/mcp` served at the same time; one more answers `503` with `Retry-After: 1`. |
| `KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB` | `24` | Integer from 8 to 4096, written plainly | MiB of Kanboard answers that the requests in flight may hold together; one answer may have a quarter of it (6 MiB with the default). |
| `KANBOARD_MCP_ALL_PROJECTS_MAX` | `50` | Integer from 1 to 200, written plainly | Most projects one search over all of a caller's projects covers: `search_tasks` with `all_projects: true` and `list_my_tasks` without a project. A caller with more gets `VALIDATION_ERROR` naming this variable and both numbers, before any search (in delegated mode the projects counted are those the person shares with the service account). Over stdio the limit stays 20 and this variable is not read. Cost: [Tools reference, `list_my_tasks`](./tools.md#list_my_tasks). |
| `KANBOARD_MCP_HTTP_DELEGATION` | `false` | Exactly `true` or `false` | Turn on [delegated mode](./delegated-mode.md) |
| `KANBOARD_MCP_HTTP_DELEGATE_USERS` | none | Comma-separated Kanboard usernames, each written exactly as Kanboard does (blanks around a name are trimmed). Required when delegation is on. Never `jsonrpc`, also while delegation is off. While it is on, no two names, and no name and `jsonrpc`, may differ only in case, accents, trailing blanks or invisible format characters. | Service accounts that may send requests on behalf of a person |
| `KANBOARD_MCP_HTTP_DELEGATION_CACHE_SECONDS` | `60` | Integer from 0 to 60; `0` turns the cache off | How long a person's projects are remembered in delegated mode |

- What `KANBOARD_MCP_HTTP_MAX_IN_FLIGHT` and `KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB` cost in memory: [Deploy the HTTP transport, Size the memory](../how-to/deploy-http-transport.md#size-the-memory).
- `KANBOARD_MCP_ALL_PROJECTS_MAX` sends one `searchTasks` per project in one JSON-RPC batch, whose answer is one answer of Kanboard: it must fit the cap of one answer (a quarter of `KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB`). Raising the limit does not raise that cap.
- The full contract of the HTTP transport: [HTTP transport reference](./http-transport.md); of delegated mode: [Delegated mode reference](./delegated-mode.md).

### Validation timing

- **stdio:** the variables are read at startup. If `KANBOARD_URL`, `KANBOARD_API_TOKEN`, `KANBOARD_AUTH_MODE`, `KANBOARD_USERNAME` or `KANBOARD_TIMEOUT_MS` is missing or invalid, the server still starts, in *degraded mode* (since 0.3.5): `initialize` and `tools/list` work, and every tool call fails with `CONFIG_ERROR` and the reason until the environment is fixed. So does an empty or unknown `LOG_LEVEL`: the server starts at level `info`, and every tool call answers `CONFIG_ERROR: LOG_LEVEL has an invalid value: "<value>". Valid values are: "trace", "debug", "info", "warn", "error", "fatal".` Two exceptions stop the start instead: an invalid `KANBOARD_MCP_READ_ONLY` (a typo must never leave the write tools on) and an invalid `KANBOARD_MCP_TRANSPORT`.
- **HTTP:** every variable is validated at startup, before the port is opened. Any invalid value stops the start with exit code 1 and `[kanboard-mcp] fatal: Environment configuration is invalid:` followed by one line per failing variable, never its value (for `LOG_LEVEL`: `• LOG_LEVEL: LOG_LEVEL must be one of "trace", "debug", "info", "warn", "error", "fatal"`). An empty optional variable counts as not set.
- Neither transport checks the credentials at start: a wrong token shows up at the first tool call as `AUTH_FAILED`.

**Token redaction:** `KANBOARD_API_TOKEN` is automatically redacted from every log line by Pino (see [Retry and redaction](../explanation/retry-and-redaction.md)). It will not appear in `info`, `debug`, `trace`, error stack traces, or any other output channel. Over HTTP the `Authorization` header is never passed to the logger, and the access log names the caller by username only.

### Integration test variables

| Variable | Valid values | Description |
|----------|--------------|-------------|
| `RUN_INTEGRATION` | Must equal `1` | Gate flag for the integration test suites |
| `KANBOARD_TEST_PROJECT_ID` | Positive integer | Sandbox project for the integration tests; its name must contain `sandbox` or `test` |
| `KANBOARD_TEST_DELEGATION_USERNAME`, `KANBOARD_TEST_DELEGATION_API_TOKEN` | The service account and its token | Turn on the delegated-mode suite (`tests/integration/delegation.int.test.ts`); its other `KANBOARD_TEST_DELEGATION_*` variables are listed at the top of that file. See [Serve an assistant on behalf of users](../how-to/serve-an-assistant-on-behalf-of-users.md#check-against-your-kanboard-before-go-live). |

---

## `.kanboard.yaml`

A per-repo configuration file that the server walks up from `cwd` to find. See [Work across multiple projects](../how-to/work-across-multiple-projects.md) for the resolution rules.

**stdio only.** Over HTTP the file is not read: tools that work on a project need `project_id` or `project_identifier` in their arguments.

### Schema

```yaml
# Project context — exactly one of these is required
project_id: 12                    # numeric Kanboard project id
# project_identifier: "MYPROJ"    # OR string identifier (alphanumeric, dash, underscore)

# Optional defaults — applied to any tool input that doesn't supply its own value
default_column_id: 2              # numeric column id (e.g., your Backlog column)
default_swimlane_id: 1            # numeric swimlane id
default_owner_id: 5               # numeric user id
default_category_id: 3            # numeric category id
```

### Field reference

| Field | Type | Required | Validation | Notes |
|-------|------|----------|------------|-------|
| `project_id` | integer | One of `project_id` / `project_identifier` | Positive integer | Kanboard's numeric project id |
| `project_identifier` | string | One of `project_id` / `project_identifier` | Matches `^[A-Za-z0-9_-]+$` | Short string identifier |
| `default_column_id` | integer | No | Positive integer | Used when a tool's input doesn't supply `column_id` |
| `default_swimlane_id` | integer | No | Positive integer | Used when a tool's input doesn't supply `swimlane_id` |
| `default_owner_id` | integer | No | Positive integer | Used when a tool's input doesn't supply `owner_id` |
| `default_category_id` | integer | No | Positive integer | Used when a tool's input doesn't supply `category_id` |

### Validation rules

- `project_id` and `project_identifier` are **mutually exclusive** — setting both is a startup error.
- At least **one** of them must be set for the file to be considered valid; otherwise the file is treated as if it didn't exist (tools will require explicit `project_id` per call).
- All `default_*` fields are optional. They never override an explicit value passed by the caller.
- They are ids of the project the file is for, so they apply to that project only. A call with the `project_id` or `project_identifier` of another project ignores them.
- The file is read on the first tool call that needs it, then **cached for the process lifetime**. Restart the MCP server to pick up edits.

### Resolution order (highest priority first)

1. **Explicit input** — `project_id` or `project_identifier` passed in the tool's input arguments.
2. **`.kanboard.yaml`** — the closest file walking up from `cwd`.
3. **Failure** — the tool returns a structured error pointing at this exact mechanism.

---

## File locations summary

| File | Where it lives | Purpose |
|------|----------------|---------|
| `.mcp.json` | Per-project root (Claude Code, Cursor) | Where the MCP client tells Claude how to launch this server |
| `~/.claude.json` | Home directory | Global MCP client config (Claude Code) |
| `claude_desktop_config.json` | macOS: `~/Library/Application Support/Claude/`<br>Windows: `%APPDATA%\Claude\` | Claude Desktop's MCP config |
| `.kanboard.yaml` | Per-repo root, or `$HOME` for global | Project context for the kanboard-mcp server |
| `.env` | Per-repo root (development only) | Local development env, including integration test secrets |
| `.env.example` | Repo root | Template for `.env` |

`.kanboard.yaml` does **not** contain secrets — it's safe to commit. `.env` does — it's `.gitignore`d, and the pre-commit gitleaks hook blocks accidental commits anyway.

## See also

- [Tools reference](./tools.md)
- [Authentication modes](../explanation/authentication-modes.md)
- [Work across multiple projects](../how-to/work-across-multiple-projects.md)
