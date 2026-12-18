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

| Variable | Required | Default | Validation | Description |
|----------|----------|---------|------------|-------------|
| `KANBOARD_URL` | Yes | — | Valid `http://` or `https://` URL (HTTPS strongly recommended for non-local deployments) | Base URL of your Kanboard instance |
| `KANBOARD_API_TOKEN` | Yes (stdio only) | — | Non-empty, at least 16 characters | API token (personal or application, per `KANBOARD_AUTH_MODE`). Not read over HTTP. |
| `KANBOARD_AUTH_MODE` | No (stdio only) | `personal` | `personal` or `app` | Authentication mode — see [Authentication modes](../explanation/authentication-modes.md). Not read over HTTP. |
| `KANBOARD_USERNAME` | Personal mode only (stdio only) | — | Non-empty string | Your Kanboard login username; ignored in app mode. Not read over HTTP. |
| `KANBOARD_MCP_TRANSPORT` | No | `stdio` | `stdio` or `http`; empty counts as `stdio` | Transport to start; `--transport` wins |
| `KANBOARD_MCP_READ_ONLY` | No | `false` | Exactly `true` or `false`; empty counts as `false` | Register only the tools annotated `readOnlyHint: true`; `--read-only` wins. Both transports. |
| `KANBOARD_TIMEOUT_MS` | No | `15000` | Positive integer | Timeout of each Kanboard call in milliseconds |
| `LOG_LEVEL` | No | `info` | One of `trace`, `debug`, `info`, `warn`, `error`, `fatal` | Pino log level |
| `RUN_INTEGRATION` | No | unset | Must equal `1` | Gate flag for the integration test suite |
| `KANBOARD_TEST_PROJECT_ID` | Integration tests only | — | Positive integer | Sandbox project id for integration tests; required to be a project whose name contains `sandbox` or `test` |

### HTTP transport variables

Read only when the server runs with `--transport http` (or `KANBOARD_MCP_TRANSPORT=http`). `KANBOARD_URL`, `KANBOARD_MCP_READ_ONLY`, `KANBOARD_TIMEOUT_MS` and `LOG_LEVEL` from the table above apply as well.

| Variable | Default | Validation | Description |
|----------|---------|------------|-------------|
| `KANBOARD_MCP_HTTP_HOST` | `127.0.0.1` | Any address | Address to bind. Set `0.0.0.0` in a container. |
| `KANBOARD_MCP_HTTP_PORT` | `3001` | Integer from 1 to 65535 | TCP port |
| `KANBOARD_MCP_HTTP_ALLOWED_ORIGINS` | none | Comma-separated `scheme://host[:port]`, lower case, no path, no trailing slash | `Origin` values that are not refused with `403`. It sends no CORS headers. |
| `KANBOARD_MCP_HTTP_ALLOW_APP_MODE` | `false` | Exactly `true` or `false` | Accept requests as Kanboard's application API user `jsonrpc` (administrator rights). Refused with `403` by default. |

- Over HTTP, `KANBOARD_URL` must also be free of credentials, query and fragment (a path prefix is allowed); trailing slashes are stripped.
- Over HTTP, `KANBOARD_USERNAME`, `KANBOARD_API_TOKEN` and `KANBOARD_AUTH_MODE` are **not read**: every request sends its own `Authorization: Basic base64(<username>:<api_token>)`. If any of them is set, the server logs a warning at start.
- An empty optional variable counts as not set.

The full contract of the HTTP transport: [HTTP transport reference](./http-transport.md).

### Validation timing

- **stdio:** the variables are read at startup. If one of them is missing or invalid, the server still starts in *degraded mode* (since 0.3.5): `initialize` and `tools/list` work, and every tool call fails with `CONFIG_ERROR` until the environment is fixed. An invalid `KANBOARD_MCP_READ_ONLY` is the exception: it stops the start, so that a typo never leaves the write tools on.
- **HTTP:** every variable is validated at startup, before the port is opened. Any invalid value stops the start with exit code 1 and a message that names each failing variable, never its value.

**Token redaction:** `KANBOARD_API_TOKEN` is automatically redacted from every log line by Pino (see [Retry and redaction](../explanation/retry-and-redaction.md)). It will not appear in `info`, `debug`, `trace`, error stack traces, or any other output channel. Over HTTP the `Authorization` header is never passed to the logger, and the access log names the caller by username only.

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
