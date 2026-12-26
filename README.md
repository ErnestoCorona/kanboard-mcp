<div align="center">

# 📋 Kanboard MCP

### Kanboard, plug-and-play in any AI editor.

A [Model Context Protocol](https://modelcontextprotocol.io/) server that brings your [Kanboard](https://kanboard.org/) board into Claude Code, Claude Desktop, Cursor, Cline, Zed, and beyond — so your agent can read, plan, and update tasks the same way you would.

**Typed, annotated tools · stdio and HTTP · JSON-RPC batching · Dual authentication · TypeScript strict · 3438 tests**

[![npm version](https://img.shields.io/npm/v/@ernestocorona/kanboard-mcp.svg?color=cb3837&logo=npm)](https://www.npmjs.com/package/@ernestocorona/kanboard-mcp)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Node.js >=22](https://img.shields.io/badge/node-%3E%3D22-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Tests](https://img.shields.io/badge/tests-3438%20passing-brightgreen.svg)](#development)
[![TypeScript Strict](https://img.shields.io/badge/typescript-strict-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![MCP Compatible](https://img.shields.io/badge/MCP-compatible-7c3aed)](https://modelcontextprotocol.io/)

[![Originally developed at aisys-media GmbH](https://img.shields.io/badge/originally%20developed%20at-aisys--media%20GmbH-9333ea?style=flat-square)](https://www.aisys-media.de/)

</div>

---

## What it looks like

![Kanboard MCP in action — an agent turning a customer email into a Mobile sprint backlog via JSON-RPC batching](./assets/demo.gif)

```text
You:    Take this customer email and turn it into a Mobile sprint backlog.

Claude (via kanboard-mcp):
  → list_projects()                    ✓ resolved "Mobile" = #42
  → list_columns(42)                   ✓ Backlog = #588
  → create_tasks_batch(42, [...])      ✓ 8 tasks created in #42/Backlog
  → list_my_tasks()                    ✓ priorities re-sorted

Done — 8 tasks in Mobile/Backlog, sorted by priority.
Top 3:  "Fix login error on iOS 18.2"  (P1)
        "Flaky CI on PR #1247"          (P1)
        "Onboarding redesign review"    (P2)
```

The same flow works for every kind of board work — pulling overdue tasks, opening a daily standup summary, breaking a doc into subtasks, or updating a comment on someone's PR. The agent picks the tools, you stay in the loop.

---

## Why Kanboard MCP

- **Typed tools** across 9 groups — full CRUD on projects, columns, swimlanes, tasks, subtasks, comments, attachments, and members. No half-supported entities, no read-only stubs. Every tool declares MCP annotations (read-only, destructive, idempotent), so clients can tell reads from writes before they call.
- **Local or shared** — stdio for your own editor, or `--transport http` for one shared server where every request brings its own Kanboard credentials and nothing is shared between requests. See [Run as a shared HTTP server](#run-as-a-shared-http-server).
- **Read-only mode** — `--read-only` registers only the 14 read tools, for an assistant that must never write.
- **Delegated mode** — an assistant reads Kanboard for people who never give it a token, through one ordinary service account; each person sees only the projects they share with it, never more than in Kanboard. See [Delegated identity](./docs/explanation/delegated-identity.md).
- **Read tools built for assistants** — `search_tasks` (Kanboard's search syntax), `list_comments`, names next to every id, tags, counters and absolute URLs in every task result, paging with `total` on every list.
- **JSON-RPC 2.0 batching** — create up to 100 tasks in one HTTP round-trip. Turn an email, a meeting transcript, or a doc into a sprint backlog in seconds.
- **Dual authentication** — *personal token* (acts as you, with your Kanboard identity) or *application token* (service identity for CI, bots, and shared agents).
- **Walk-up project resolver** (stdio) — drop one `.kanboard.yaml` at your repo root, every tool auto-resolves the project context. Switch repos, your agent switches boards.
- **Zero runtime HTTP dependencies** — native Node 22 `fetch`, 4 production deps total. Audit surface is intentionally tiny.
- **Pino structured logging with automatic secret redaction** — token values never reach stdout, stderr, or any log line, at any log level.
- **TypeScript strict mode** + **3438 unit tests** across 124 test files. Integration suite gated against accidental writes to non-sandbox projects.
- **Smart retries for reads only** — idempotent calls retry transparently on transient HTTP failures (429 / 502 / 503 / 504); mutations never retry. Over stdio every request, retries included, keeps to a [pace that spares Kanboard](./docs/explanation/retry-and-redaction.md#the-pace-over-stdio): 4 at a time, 20 without waiting and then one per second, and none for a while after several errors.
- **Hard per-request timeouts** — every JSON-RPC call runs under `AbortSignal.timeout()` (default 15 s, configurable via `KANBOARD_TIMEOUT_MS`). Requests cannot hang the agent indefinitely — slow or unresponsive backends surface as a `TIMEOUT` tool result your agent can recover from.
- **Debuggable from day one** — speaks plain MCP over stdio, so the [official MCP Inspector](https://github.com/modelcontextprotocol/inspector) works out of the box. Inspect schemas, fire individual tool calls, watch JSON-RPC traffic in a browser UI. See [Debugging with MCP Inspector](./docs/how-to/debug-with-mcp-inspector.md).

## 60-second quick start

![Kanboard MCP setup — drop a JSON config block, restart your client, ask for your projects, you're done](./assets/setup.gif)

### 1. Get a Kanboard API token

In Kanboard: **Profile → API → Generate token** (personal mode), or **Settings → API → Application token** (app mode for service accounts).

### 2. Add Kanboard MCP to your client

**Recommended path: `npx` — zero install, always latest.** Drop this block into your MCP client config:

```json
{
  "mcpServers": {
    "kanboard": {
      "command": "npx",
      "args": ["-y", "@ernestocorona/kanboard-mcp"],
      "env": {
        "KANBOARD_URL": "https://your-kanboard.example.com",
        "KANBOARD_USERNAME": "your-kanboard-login",
        "KANBOARD_API_TOKEN": "your-personal-token"
      }
    }
  }
}
```

Restart your MCP client. Done — the tools are now available to your agent.

> **Why `npx`?** It fetches `@ernestocorona/kanboard-mcp` from npm on demand, caches it locally, and runs it as the MCP server. You never run a separate install command, and you always get the latest published version — no upgrade chore, no `$PATH` to manage.

### 3. Verify

Ask your agent: *"Using the kanboard server, list my projects."* It calls `list_projects` and shows your projects. If the tool answers with an error, the text starts with a code that names the cause:

| Text starts with | Cause |
|------------------|-------|
| `AUTH_FAILED` | Wrong token, or a typo in the username |
| `UPSTREAM_ERROR … Network error` | Wrong `KANBOARD_URL`, or Kanboard unreachable from your machine |
| `CONFIG_ERROR` | A variable is missing or invalid; the text names it |
| `RATE_LIMITED` | Too many calls at once, or several errors before it: the request was not sent, to spare Kanboard (stdio). Wait as long as the text says |

Tell your agent to read one thing after another instead of making many calls at once, and to stop after several errors instead of going on: a server that protects itself can lock out your whole network.

The package has no `selftest` command (the binary only takes `--transport` and `--read-only`). From a checkout of this repository, `npm run selftest` checks the same without a client:

```
[ok] kanboard server version: 1.x.x
[ok] authenticated as: your-login (id=3)
[ok] visible projects: 7
[ok] selftest passed (3 checks)
```

## Documentation

Full docs live in [`./docs/`](./docs/) and follow the [Diátaxis](https://diataxis.fr/) framework:

- **[Tutorials](./docs/tutorials/your-first-task.md)** — hand-held walkthroughs to learn by doing.
- **[How-to guides](./docs/README.md#-how-to-guides--recipes-for-real-problems)** — recipes for batching, multi-project setups, integration tests, and CI.
- **[Reference](./docs/README.md#-reference--facts-and-tables)** — exact contracts for every tool, every config knob, and every error.
- **[Explanation](./docs/README.md#-explanation--the-why)** — the *why* behind authentication modes, the retry policy, and the batch architecture.

Start at the [docs index](./docs/) to pick the right entry point.

## Installation methods

**Just want it working?** Use the `npx` row (first entry below) — it's the recommended path for the vast majority of users. The other methods exist for specific use cases (frequent local runs, Bun/pnpm runtimes, production deployments, or hacking on the source).

| Method | When to use | Command |
|--------|-------------|---------|
| **`npx`** *(recommended)* | Most users. Zero install, always uses the latest published version. | `npx -y @ernestocorona/kanboard-mcp` |
| **Global install** | You run the server frequently and want a stable binary on `$PATH`. | `npm i -g @ernestocorona/kanboard-mcp` then `kanboard-mcp` |
| **`bunx` / `pnpm dlx`** | You use Bun or pnpm as your runner. Same package, same behavior. | `bunx @ernestocorona/kanboard-mcp` |
| **Docker (GHCR)** | Production-style deployment, CI agents, isolated environments. Multi-arch image (`linux/amd64`, `linux/arm64`), runs as non-root. | `docker run -i --rm -e KANBOARD_URL -e KANBOARD_USERNAME -e KANBOARD_API_TOKEN ghcr.io/ernestocorona/kanboard-mcp:latest` |
| **Clone + node** | You want to fork, hack, or run from source. | `git clone …` → `npm i` → `npm run build` → `node dist/index.js` |

> **Heads up:** the package is ESM-only and requires **Node ≥ 22**. Older Node versions will fail at startup.

### Run with Docker

The published image (`ghcr.io/ernestocorona/kanboard-mcp`) is built for `linux/amd64` and `linux/arm64`, runs as the non-root `node` user, and speaks MCP over stdio — exactly like the npm version. Point your client at `docker` instead of `npx`:

```json
{
  "mcpServers": {
    "kanboard": {
      "command": "docker",
      "args": [
        "run", "-i", "--rm",
        "-e", "KANBOARD_URL",
        "-e", "KANBOARD_USERNAME",
        "-e", "KANBOARD_API_TOKEN",
        "ghcr.io/ernestocorona/kanboard-mcp:latest"
      ],
      "env": {
        "KANBOARD_URL": "https://your-kanboard.example.com",
        "KANBOARD_USERNAME": "your-kanboard-login",
        "KANBOARD_API_TOKEN": "your-personal-token"
      }
    }
  }
}
```

The `-i` flag is mandatory — MCP needs stdin attached to pipe JSON-RPC frames. `--rm` keeps the container ephemeral. Pin to a specific tag (`:0.6`, `:0.6.2`) in production instead of `:latest`.

### Run as a shared HTTP server

From 0.4.0 the same package and image also serve MCP over Streamable HTTP, for a server that several people or an assistant share:

```bash
KANBOARD_URL=https://your-kanboard.example.com npx -y @ernestocorona/kanboard-mcp --transport http
```

- The server holds **no Kanboard token**: every request sends `Authorization: Basic base64(<username>:<api_token>)`, and Kanboard's ACL for that user decides what it sees. Use API tokens: Kanboard also accepts an account's password there unless two-factor authentication is on. `KANBOARD_USERNAME`, `KANBOARD_API_TOKEN` and `KANBOARD_AUTH_MODE` are not read.
- `POST /mcp` (stateless, JSON, one message per request) and `GET /healthz`, matched exactly. Default address `127.0.0.1:3001`.
- The application user `jsonrpc` is refused unless `KANBOARD_MCP_HTTP_ALLOW_APP_MODE=true`; requests with a browser `Origin` are refused unless allowed; a redirect of the Kanboard endpoint is not followed; `.kanboard.yaml` is not read (pass `project_id` or `project_identifier`) and `attach_file_to_task` is not offered.
- Bounded for callers without valid credentials and with them: 1 MiB per body, 32 requests in flight (one more gets `503` with `Retry-After: 1`), 24 MiB of Kanboard answers held at the same time, 6 MiB per answer, 4 096 characters per error text. Lists page by default (25 tasks or comments, 100 of anything else).
- Memory: with the defaults give Node.js a 512 MiB heap (`NODE_OPTIONS=--max-old-space-size=512`) and the container at least 1.25 GiB; a small profile (8 in flight, budget 8 MiB, heap 192 MiB) was measured in 384 MiB. Clients retry a `503` after `Retry-After`.
- `--read-only` registers only the read tools — the right setting for an assistant.
- **Delegated mode** (`KANBOARD_MCP_HTTP_DELEGATION=true`, off by default): a listed service account reads on behalf of a person named by `X-Kanboard-On-Behalf-Of-User-Id`, with the read tools only and only in the projects both share.
- With Docker, append `--transport http` after the image name and set `KANBOARD_MCP_HTTP_HOST=0.0.0.0`; the image's default stays stdio.

| Variable | Default |
|----------|---------|
| `KANBOARD_URL` | — (required) |
| `KANBOARD_MCP_HTTP_HOST` / `KANBOARD_MCP_HTTP_PORT` | `127.0.0.1` / `3001` |
| `KANBOARD_MCP_HTTP_ALLOWED_ORIGINS` | none |
| `KANBOARD_MCP_HTTP_ALLOW_APP_MODE` | `false` |
| `KANBOARD_MCP_HTTP_MAX_IN_FLIGHT` | `32` (1–256) |
| `KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB` | `24` (8–4096) |
| `KANBOARD_MCP_ALL_PROJECTS_MAX` | `50` (1–200): projects searched by `list_my_tasks` without a project and `search_tasks` with `all_projects` |
| `KANBOARD_MCP_HTTP_DELEGATION` / `KANBOARD_MCP_HTTP_DELEGATE_USERS` / `KANBOARD_MCP_HTTP_DELEGATION_CACHE_SECONDS` | `false` / none / `60` (0–60) |
| `KANBOARD_MCP_READ_ONLY`, `KANBOARD_TIMEOUT_MS`, `LOG_LEVEL` | `false`, `15000`, `info` |

Rules and ranges: [Configuration reference](./docs/reference/configuration.md#http-transport-variables). Setup, Docker Compose with a healthcheck, memory sizing, TLS proxy and troubleshooting: [Deploy the HTTP transport](./docs/how-to/deploy-http-transport.md). Exact contract: [HTTP transport reference](./docs/reference/http-transport.md). Delegated mode: [Serve an assistant on behalf of users](./docs/how-to/serve-an-assistant-on-behalf-of-users.md).

## Compatible MCP clients

MCP is a transport-level standard. The same JSON snippet from the [quick start](#2-add-kanboard-mcp-to-your-client) works in every client below — only the file path differs.

| Client | Config file |
|--------|-------------|
| **Claude Code** | `.mcp.json` (per-project) or `~/.claude.json` (global) |
| **Claude Desktop** | `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) · `%APPDATA%\Claude\claude_desktop_config.json` (Windows) |
| **Cursor** | `.cursor/mcp.json` (per-project) or `~/.cursor/mcp.json` (global) |
| **Cline** *(VS Code extension)* | VS Code → Cline panel → **MCP Servers** → Add |
| **Zed** | `~/.config/zed/settings.json` → `context_servers` block |
| **Continue** *(VS Code / JetBrains)* | `~/.continue/config.json` |
| **Goose** *(Block)* | `~/.config/goose/profiles.yaml` |
| **Windsurf** *(Codeium)* | `~/.codeium/windsurf/mcp_config.json` |

> If your editor speaks MCP over stdio, or over Streamable HTTP to a [shared server](#run-as-a-shared-http-server), this server works in it. If it doesn't speak MCP at all yet (some chat tools still don't), it can't be plugged in until support lands upstream.

### Application mode (service identity)

For CI pipelines, bots, and shared agents — use Kanboard's protocol-level `jsonrpc` user instead of a human account:

```json
{
  "mcpServers": {
    "kanboard": {
      "command": "npx",
      "args": ["-y", "@ernestocorona/kanboard-mcp"],
      "env": {
        "KANBOARD_URL": "https://your-kanboard.example.com",
        "KANBOARD_AUTH_MODE": "app",
        "KANBOARD_API_TOKEN": "your-application-token"
      }
    }
  }
}
```

In app mode, `KANBOARD_USERNAME` is not required and is ignored. Tasks created via app mode are authored by the `jsonrpc` system user. Kanboard refuses its "my" procedures (`getMe`, `getMyProjects`, `getMyOverdueTasks`) to the application token, so `create_comment`, `list_projects` and the other tools that need a user answer `FORBIDDEN` in app mode: see [Use application mode](./docs/how-to/use-app-mode-for-bots-and-ci.md).

## Project context with `.kanboard.yaml`

Over stdio, drop a `.kanboard.yaml` at your repo root and every tool that needs a project auto-resolves it (over HTTP the file is not read). The server walks up from `cwd` (stops at `$HOME` or git root):

```yaml
# Use exactly one — they are mutually exclusive
project_id: 12
# project_identifier: "MYPROJ"

# Optional defaults, override per call if needed
default_column_id: 2
default_swimlane_id: 1
default_owner_id: 5
default_category_id: 3
```

You can still override per call by passing `project_id` explicitly. The defaults belong to the project of the file: a call for another project ignores them. The file is cached for the process lifetime — restart the server to pick up changes.

## Tool catalog

**42 tools, by group: 14 read, 28 write.** The complete, current list — with inputs and whether each tool reads or writes — is in the [Tools reference](./docs/reference/tools.md). Each one ships with a strict Zod schema for inputs and outputs — inputs are validated before any HTTP request; outputs are parsed into a stable, type-safe contract regardless of Kanboard's per-version response shape.

### Project Management (8 tools)

| Tool | Description | Example Usage |
|------|-------------|---------------|
| `list_projects` | List projects you can access | *"Show me all my projects"* |
| `get_project` | Fetch project details by id or identifier | *"Show me the Backend project"* |
| `create_project` | Create a new project | *"Create a project called Mobile App"* |
| `update_project` | Rename or update project metadata | *"Rename the V1 project to V2"* |
| `delete_project` | Permanently delete a project (requires confirmation) | *"Delete the archived Sprint 1 project"* |
| `add_project_user` | Grant a user access with a role | *"Add Maria as manager to Mobile"* |
| `remove_project_user` | Revoke a user's access (requires confirmation) | *"Remove John from the Backend project"* |
| `list_project_users` | List the members of a project (user id and name) | *"Who has access to the Backend project?"* |

### Column Management (5 tools)

| Tool | Description | Example Usage |
|------|-------------|---------------|
| `list_columns` | List board columns in order | *"Show me the columns of the Mobile board"* |
| `create_column` | Add a new column | *"Add a 'QA Review' column to Mobile"* |
| `update_column` | Rename or modify a column | *"Rename 'WIP' to 'In Progress'"* |
| `move_column` | Reorder columns | *"Move 'QA Review' before 'Done'"* |
| `delete_column` | Remove a column (requires confirmation) | *"Delete the empty 'On Hold' column"* |

### Swimlane Management (5 tools)

| Tool | Description | Example Usage |
|------|-------------|---------------|
| `list_swimlanes` | List project swimlanes | *"Show me all team swimlanes"* |
| `create_swimlane` | Add a team or workstream swimlane | *"Create a 'Frontend Team' swimlane"* |
| `update_swimlane` | Rename or modify a swimlane | *"Rename Mobile Team to Cross-Platform Team"* |
| `move_swimlane` | Reorder swimlanes | *"Move Backend Team above Frontend"* |
| `delete_swimlane` | Remove a swimlane (requires confirmation) | *"Delete the inactive team swimlane"* |

### Task Management (11 tools)

| Tool | Description | Example Usage |
|------|-------------|---------------|
| `search_tasks` | Search with Kanboard's query syntax, in one project or all of yours | *"Which open bugs are due this week?"* |
| `list_tasks` | List active or closed tasks in a project | *"Show me all open tasks in Mobile"* |
| `get_task` | Fetch full task details with metadata | *"Show me task #1234"* |
| `create_task` | Create a single task | *"Create 'Fix login bug' in Backlog"* |
| `update_task` | Edit any task field, move column, assign owner | *"Move task #1234 to In Progress and assign it to me"* |
| `delete_task` | Permanently delete a task (requires confirmation) | *"Delete task #1234"* |
| `close_task` | Archive a task off the active board — reversible, not a delete | *"Close task #1234"* |
| `reopen_task` | Restore a closed task to the active board | *"Reopen task #1234"* |
| `move_task_position` | Reposition a task within or across columns | *"Move task #1234 to the top of Done"* |
| `list_my_tasks` | List open tasks assigned to you in a project, or over HTTP in all your projects at once | *"What's on my plate?"* |
| `list_overdue_tasks` | List all tasks past their due date | *"Show me what's overdue"* |

### Batch Operations (1 tool)

| Tool | Description | Example Usage |
|------|-------------|---------------|
| `create_tasks_batch` | Create up to 100 tasks in a single JSON-RPC round-trip | *"Turn this email thread into a sprint backlog"* |

### Subtask Management (4 tools)

| Tool | Description | Example Usage |
|------|-------------|---------------|
| `list_subtasks` | List subtasks of a task | *"Show me the subtasks of #1234"* |
| `create_subtask` | Add a subtask | *"Add 'Write tests' as a subtask of #1234"* |
| `update_subtask` | Edit a subtask or change its status | *"Mark subtask #56 as done"* |
| `delete_subtask` | Remove a subtask (requires confirmation) | *"Delete subtask #56"* |

### Comment Management (4 tools)

| Tool | Description | Example Usage |
|------|-------------|---------------|
| `list_comments` | Read the comments of a task | *"What did the team say on #1234?"* |
| `create_comment` | Add a comment to a task | *"Comment 'Blocked on design review' on #1234"* |
| `update_comment` | Edit one of your comments | *"Update my last comment on #1234"* |
| `delete_comment` | Remove your comment (requires confirmation) | *"Delete my last comment on #1234"* |

### Attachment Management (2 tools)

| Tool | Description | Example Usage |
|------|-------------|---------------|
| `attach_file_to_task` | Attach a file by path or base64, 5 MB cap | *"Attach this design.png to #1234"* |
| `delete_task_file` | Remove an attachment (requires confirmation) | *"Delete the old spec.pdf from #1234"* |

### Lookups (2 tools)

| Tool | Description | Example Usage |
|------|-------------|---------------|
| `list_categories` | List task categories defined in a project | *"Show me all task categories"* |
| `list_tags` | List the tags defined in a project | *"Which tags does the Mobile project use?"* |

> **Destructive tools** (`delete_*`, `remove_project_user`) require an explicit `confirm: true` flag in the input. Without it, the tool refuses and returns a structured error — your agent can't accidentally wipe a project on a typo.

## Configuration

### Environment variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `KANBOARD_URL` | Yes | — | Base URL of your Kanboard instance, e.g. `https://kanboard.example.com` |
| `KANBOARD_API_TOKEN` | stdio | — | API token (personal or application, depending on auth mode). Not read over HTTP. |
| `KANBOARD_AUTH_MODE` | No | `personal` | `personal` (acts as a Kanboard user) or `app` (service identity). Not read over HTTP. |
| `KANBOARD_USERNAME` | stdio, personal mode | — | Your Kanboard login username. Not read over HTTP. |
| `KANBOARD_TIMEOUT_MS` | No | `15000` | Per-request HTTP timeout in milliseconds |
| `LOG_LEVEL` | No | `info` | Pino log level: `trace`, `debug`, `info`, `warn`, `error`, `fatal` |
| `KANBOARD_MCP_TRANSPORT` | No | `stdio` | `stdio` or `http` (`--transport` wins) |
| `KANBOARD_MCP_READ_ONLY` | No | `false` | `true` registers only the read tools (`--read-only` wins) |

The HTTP transport has nine more (`KANBOARD_MCP_HTTP_*`, [listed above](#run-as-a-shared-http-server)); every variable with its rules: [Configuration reference](./docs/reference/configuration.md).

When are they checked? Over **stdio** a missing or invalid credential variable does not stop the server: it starts in degraded mode, `tools/list` works, and every tool call answers `CONFIG_ERROR` with the reason until the environment is fixed. The same holds for an empty or unknown `LOG_LEVEL`. An invalid `KANBOARD_MCP_READ_ONLY` or `KANBOARD_MCP_TRANSPORT` stops it. Over **HTTP** every variable is checked before the port opens, and any invalid value stops the start with a message that names it; an empty one counts as not set. Neither transport checks the token at start: a wrong one shows up at the first tool call as `AUTH_FAILED`.

### `.kanboard.yaml` schema

```yaml
project_id: 12                    # numeric project ID
# OR
project_identifier: "MYPROJ"      # string identifier (alphanumeric, dash, underscore)

# Optional defaults
default_column_id: 2
default_swimlane_id: 1
default_owner_id: 5
default_category_id: 3
```

`project_id` and `project_identifier` are mutually exclusive — exactly one must be set.

## Security

Defaults are designed to fail safe:

- **Access control is Kanboard's job** — each user runs the server with their own personal token, or sends it with each HTTP request; every tool call is authorized against Kanboard's existing project ACL. There is no parallel permission system to maintain or drift out of sync — if a user cannot see a project in Kanboard's UI, the MCP cannot see it either. Application mode is reserved for service identities (CI pipelines, bots, shared agents). See [The access-control model](./docs/explanation/access-control.md).
- **Token storage** — keep `KANBOARD_API_TOKEN` in `.env` (gitignored) or in your MCP client's `env` block. Never paste a token into chat or commit one to a repository.
- **Automatic redaction** — the Pino logger redacts `apiToken`, `req.headers.authorization`, `*.token`, `*.secret`, and `credentials.apiToken` from every log line at every log level. Token values never appear verbatim in any output.
- **Stdout reserved for MCP** — all logging goes to stderr exclusively. Stdout is the MCP protocol channel — no leaks possible there.
- **Destructive tools require confirmation** — every `delete_*` tool and `remove_project_user` refuses to run unless the caller passes `confirm: true`. This is enforced at the schema layer, not at runtime.
- **Integration test gating** — integration tests refuse to run unless `RUN_INTEGRATION=1` and `KANBOARD_TEST_PROJECT_ID` are set, AND the target project name contains `"sandbox"` or `"test"`. The suite aborts before any write request if these conditions aren't met.
- **Auth errors are never silent** — a wrong or revoked token fails the tool call with `AUTH_FAILED`; the server never falls back to another identity.
- **HTTP transport without server credentials** — over `--transport http` the server holds no token: each request sends its own, nothing is shared between requests, the Kanboard URL is fixed by the server and its redirects are not followed, the admin-equivalent application user is refused by default, browser `Origin`s are refused unless allowed, and what a caller can make the server hold is bounded. See the [HTTP transport reference](./docs/reference/http-transport.md).
- **Delegated mode only narrows** — a service account that reads on behalf of a person gets the read tools only, answers only about the projects both share, answers "not found" for everything else, and fails closed when Kanboard cannot say which projects those are. A listed service account is refused without the header. See [Delegated identity](./docs/explanation/delegated-identity.md).
- **Token rotation** — rotate your Kanboard API token regularly. Over stdio the server picks up the new token on next start; over HTTP the next request carries it. No in-memory cache to invalidate.

For vulnerability disclosure, see [SECURITY.md](./SECURITY.md).

## Roadmap

- **v0.3.x** — full CRUD across all entities; destructive tools behind the `confirm` flag; production-ready stdio transport; official multi-arch Docker image on GHCR.
- **v0.4** — HTTP transport for team deployments (stateless Streamable HTTP, per-request credentials, bounded memory); read-only mode; delegated mode for assistants; read tools for assistants (`search_tasks`, `list_comments`, names, tags and paging in every result); MCP annotations and stable error codes on every tool.
- **v0.5** — `list_tags`; the dates of tasks and projects are stored.
- **v0.6** *(current)* — a pace for the requests over stdio that spares Kanboard; answers with a PHP message in front of them are read.
- **Ideas, without a version** — webhooks support; IMAP inbox watcher (email-to-task ingestion); webhook-driven notifications back to Kanboard.

## Development

```bash
git clone https://github.com/ErnestoCorona/kanboard-mcp.git
cd kanboard-mcp
npm install

npm run typecheck       # tsc --noEmit (TypeScript strict mode)
npm run lint            # ESLint flat config
npm run lint:fix        # ESLint with auto-fix
npm run test            # 3438 unit tests, no network (default for `npm test`)
npm run test:int        # integration tests (requires .env + RUN_INTEGRATION=1)
npm run build           # tsup ESM bundle → dist/
npm run dev             # tsup watch mode
npm run selftest        # smoke test against live Kanboard
```

### Integration tests

Set up a `.env` (copy from `.env.example`) pointing to a Kanboard project whose name contains `sandbox` or `test`:

```env
RUN_INTEGRATION=1
KANBOARD_URL=https://your-kanboard.example.com
KANBOARD_USERNAME=your-login
KANBOARD_API_TOKEN=your-token
KANBOARD_TEST_PROJECT_ID=42
```

All test entities are prefixed `[TEST-{ISO-timestamp}]` and cleaned up by the suite's `afterAll` hook using the v0.3 destructive tools.

### Debugging with MCP Inspector

The fastest way to poke at the server by hand — list tool schemas, fire individual calls, and watch the JSON-RPC envelopes — is the [official MCP Inspector](https://github.com/modelcontextprotocol/inspector):

```bash
KANBOARD_URL=https://your-kanboard.example.com \
KANBOARD_USERNAME=your-login \
KANBOARD_API_TOKEN=your-token \
npx @modelcontextprotocol/inspector -- npx -y @ernestocorona/kanboard-mcp
```

The `--` is required — the Inspector CLI consumes flags like `-e` and `-y` for its own use, so we tell it explicitly that everything after `--` belongs to the spawned MCP server command.

The Inspector opens a local UI (default `http://127.0.0.1:6274`) with every tool under the **Tools** tab, each one carrying its full Zod-derived schema. See the [full how-to](./docs/how-to/debug-with-mcp-inspector.md) for environment passthrough, app-mode setup, and common gotchas.

### Pre-commit

The repo uses [husky](https://typicode.github.io/husky/) + [gitleaks](https://github.com/gitleaks/gitleaks) to block commits containing secrets, plus [commitlint](https://commitlint.js.org/) on the `commit-msg` hook to enforce [Conventional Commits](https://www.conventionalcommits.org/). Run `npm install` once after cloning to install hooks.

## Troubleshooting

### `npm run selftest` exit-code propagation under `tsx`

`scripts/preflight.sh` runs `npm run selftest`, which delegates to `tsx src/cli/selftest.ts`. On some host setups, `tsx` (invoked through the npm wrapper) does not always propagate a non-zero `process.exit(N)` from the script back to the parent shell — so `preflight.sh` may report exit 0 even when the selftest actually failed internally.

This is a pre-existing `tsx` / `npm` behaviour, not specific to kanboard-mcp. Workarounds:

- Re-run `scripts/preflight.sh` two or three times before `npm publish` and confirm a clean run each time.
- Or check the selftest output explicitly for the `[ok] selftest passed` line on stderr before trusting the exit code.

If you need a hard guarantee, run `npx tsx src/cli/selftest.ts` directly (without the npm wrapper) — that path tends to propagate exit codes more reliably.

## Contributing

Issues and pull requests are welcome. Please read [CONTRIBUTING.md](./CONTRIBUTING.md) before opening a PR. All contributors are expected to follow the [Code of Conduct](./CODE_OF_CONDUCT.md).

## License

[MIT](./LICENSE) © Ernesto Corona

## Acknowledgments

This project was originally developed at [**aisys-media GmbH**](https://www.aisys-media.de/) (Würzburg, Germany) and is released as open source with their permission. Thanks to the team for the green light to share this work with the wider community.

## Author

**Ernesto Corona** — senior architect, TypeScript / Node / MCP servers.
[GitHub](https://github.com/ErnestoCorona) · [npm](https://www.npmjs.com/~ernestocorona)
