# Authentication modes

Kanboard MCP supports two authentication modes: **personal** (the default) and **application** (`KANBOARD_AUTH_MODE=app`). They look almost identical from the outside, but they have different identity semantics — and the right choice depends on whether a real human is in the loop.

---

## The short version

| You're using kanboard-mcp from… | Use this mode |
|---------------------------------|---------------|
| Your own editor, your own work | **Personal** |
| A team CI pipeline | **Application** |
| A Slack bot the team uses | **Application** |
| A long-running shared agent on a server | **Application** |
| A fork running integration tests against your sandbox | **Application** (cleaner audit log) |
| A shared server over HTTP, used by several people or an assistant | **Personal**, per request (see [HTTP: credentials per request](#http-credentials-per-request)) |
| An assistant over HTTP for people who never give it a token | **Delegated**: one ordinary service account, per request on behalf of a person (see [Delegated identity](./delegated-identity.md)) |

If a human can be blamed for what happens, use personal. If no human owns the action, use application.

## How the two modes differ under the hood

Kanboard's JSON-RPC API supports two authentication patterns:

1. **Personal token over HTTP Basic auth.** Username = your Kanboard login. Password = your personal API token. The server makes API calls *as you*.
2. **Application token over HTTP Basic auth.** Username = literal string `jsonrpc` (Kanboard's protocol-level system user). Password = the application token. The server makes API calls *as the system*.

Kanboard MCP just maps `KANBOARD_AUTH_MODE` to the right basic-auth pair:

| `KANBOARD_AUTH_MODE` | HTTP `Authorization` header | Identity Kanboard sees |
|----------------------|-----------------------------|------------------------|
| `personal` (default) | `Basic base64(username:personal-token)` | The named user |
| `app` | `Basic base64(jsonrpc:application-token)` | The `jsonrpc` system user |

Everything else — tool names, schemas, response shapes — is identical between modes.

## What the server does differently per mode

Three runtime behaviors depend on the mode:

### `getMe()` — who the credentials belong to

Over stdio the server asks Kanboard `getMe` once, in the background, right after it starts. The answer is kept for the tools that need the caller's identity: `create_comment` (the author) and `search_tasks` with `assigned_to_me`. **It never stops the server**: a failure is kept and reported by the first of those tools that runs (`AUTH_FAILED` for wrong credentials, the cause's own code for a timeout or another failure). Every other tool reports wrong credentials itself, from Kanboard's HTTP 401. Missing or invalid variables do not stop the server either: since 0.3.5 it starts in degraded mode and answers every tool call with `CONFIG_ERROR`.

In app mode there is no "me": `jsonrpc` is a protocol-level construct, not a real user. Kanboard refuses `getMe`, `getMyProjects` and `getMyOverdueTasks` to the application token (`ProcedureAuthorization` in Kanboard's source, v1.2.59), so the tools built on them (`create_comment`, `list_projects`, `list_overdue_tasks` with `scope: "mine"`, `search_tasks` with `all_projects` or `assigned_to_me`) answer `FORBIDDEN` in app mode.

### `KANBOARD_USERNAME` validation

In personal mode, `KANBOARD_USERNAME` is required and must match the user the personal token belongs to.

In app mode, `KANBOARD_USERNAME` is **silently ignored**. We chose silence (rather than an error) because users frequently switch a config from personal to app mode by changing one line, and we didn't want to force them to also delete `KANBOARD_USERNAME` to make it work.

### `list_my_tasks` semantics

In personal mode, `list_my_tasks` returns tasks assigned to the named user. Over HTTP it can do so in every project of that user at once (no project given): it then asks Kanboard who the user is (`getMe`) and searches by that id.

In app mode, `list_my_tasks` returns nothing meaningful: there is no user behind `me`, and the `jsonrpc` user is never assigned tasks. The tool is technically callable but practically useless in app mode; use `list_tasks` or `search_tasks` instead.

In delegated mode (HTTP), `list_my_tasks` returns the tasks of the person the request is made for, by their user id.

## HTTP: credentials per request

Everything above describes the stdio transport, where one process serves one client and the credentials come from the process environment. The HTTP transport (`--transport http`, from 0.4.0) serves many callers from one process, so it works differently:

- **The server holds no credentials.** `KANBOARD_USERNAME`, `KANBOARD_API_TOKEN` and `KANBOARD_AUTH_MODE` are not read; if they are set, the server warns at start and ignores them.
- **Every request brings its own.** The caller sends `Authorization: Basic base64(<username>:<api_token>)` — the same pair Kanboard's own JSON-RPC API uses — and the server makes every Kanboard call of that request with it. A request without a well-formed header is refused with `401` before its body is read.
- **The mode follows the username.** `jsonrpc` means application mode; any other username means personal mode. Because the application token acts as an administrator on every project, a request as `jsonrpc` is refused with `403` unless the operator sets `KANBOARD_MCP_HTTP_ALLOW_APP_MODE=true`. In practice: over HTTP, use personal tokens.
- **No `getMe()` in advance.** Nothing is checked when the request arrives: `initialize` and `tools/list` make no call to Kanboard. A wrong token shows up at the first tool call as `AUTH_FAILED`.
- **Nothing is shared between requests.** Each request gets its own Kanboard client and handler, built from its header and thrown away afterwards. The `getMe()` result that `create_comment` uses as the comment author, project lookups and every other cache live for one request only, so one caller never sees another caller's identity or data.
- **The Kanboard URL is fixed** by the server's `KANBOARD_URL`. A caller cannot redirect its credentials, or anyone else's, to another host.

Authorization stays where it is in stdio mode: Kanboard's ACL for the user in the header decides what each request may see and do (see [The access-control model](./access-control.md)). For defence in depth, `--read-only` removes the write tools altogether.

A third way, for an assistant whose users never give it a token: **delegated mode**. One ordinary Kanboard account (the service account) sends its own credentials and the header `X-Kanboard-On-Behalf-Of-User-Id` with the numeric id of the person it asks for. The server then answers with the read tools only, and only about the projects that person shares with the service account. Off by default; see [Delegated identity](./delegated-identity.md) and the [Delegated mode reference](../reference/delegated-mode.md).

Details: [HTTP transport reference](../reference/http-transport.md#authentication) and [Deploy the HTTP transport](../how-to/deploy-http-transport.md).

## Why have two modes at all?

This design wasn't accidental. Three forces shaped it:

1. **Kanboard's API genuinely has two auth styles.** We mirror the underlying capability instead of hiding it. Hiding it would force users to either always use personal tokens (bad for CI) or always use app tokens (bad for personal use, since everything would be authored by `jsonrpc`).

2. **Audit trails matter.** In a team setting, "who did what" is a real question. Personal-token usage gives Kanboard a meaningful answer. App-token usage gives a clean "this came from automation" signal. Conflating the two would muddy both.

3. **Permission scope is different.** Application tokens have admin-equivalent scope by design — they're meant for system integration. Personal tokens are bounded by the user's actual permissions. Mixing the two in one mode would create surprising authorization behavior.

## Common confusions

### "Can I use both modes from the same server process?"

Over stdio, no. The mode is fixed at startup by `KANBOARD_AUTH_MODE`. (Over HTTP the mode follows each request's username, and application mode is refused unless the operator allows it — see [HTTP: credentials per request](#http-credentials-per-request).) If you need both over stdio, run **two MCP server instances** with different env blocks, each with its own server name in the client config — see the [multi-instance recipe in Work across multiple projects](../how-to/work-across-multiple-projects.md).

### "Can I impersonate a specific user from app mode?"

Not natively. App mode acts as `jsonrpc`. If you need a specific human as the author, use a dedicated bot account with its own personal token. For *reading* as a specific person, the HTTP transport has [delegated mode](./delegated-identity.md): a service account reads on behalf of a person, and sees only what both of them can see.

### "Why does my CI not need `KANBOARD_USERNAME`?"

Because CI typically runs in app mode, where the username is `jsonrpc` (set internally by the server, not by you). You don't need to think about it.

### "Why does the server call `getMe()` at startup? Isn't that an extra HTTP call?"

It is: one call per server process over stdio, made in the background so that the start never waits for Kanboard. It fills the identity that `create_comment` and `assigned_to_me` need, so they do not each ask again. A failure does not stop the server; it shows up in those tools. (`list_my_tasks` in one project does not use it: it asks Kanboard for `assignee:me`. Over HTTP without a project it asks `getMe` itself, once per request.) Over HTTP nothing is asked in advance: the first tool of a request that needs the identity asks, once per request.

## Security implications

Application tokens are **server-wide superuser-equivalent credentials**. Treat them with the same operational rigor as a database admin password:

- Store in a real secrets manager — Vault, AWS Secrets Manager, GitHub Actions secrets, 1Password Connect.
- Issue **per-system tokens**, not a single shared token. Kanboard supports multiple application tokens simultaneously, so revocation can be targeted.
- Rotate on a schedule appropriate to your threat model. There's no in-memory cache to invalidate on the server side — a restart picks up the new token.
- Never put an application token in a personal repo, a `.env.example`, a code review, or a chat. The pre-commit gitleaks hook in this repo will block accidental commits.

Personal tokens are bounded by the user's permissions. They're still secrets — keep them in `.env` (gitignored) or your client's `env` block. Same blast radius as the user themself: large, but not server-wide.

## See also

- [Use application mode for bots and CI](../how-to/use-app-mode-for-bots-and-ci.md) — recipe for setting up app mode.
- [Configuration reference](../reference/configuration.md) — environment variable details.
