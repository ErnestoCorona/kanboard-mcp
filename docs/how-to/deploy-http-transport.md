# How to deploy the HTTP transport

**You have:** a Kanboard instance, and clients (people, an assistant, another service) that should reach Kanboard through one shared MCP server instead of each running their own over stdio.

**You want:** `kanboard-mcp` running as a network service, where every caller brings their own Kanboard credentials and sees exactly what Kanboard lets them see.

**You'll use:** `kanboard-mcp --transport http` (from 0.4.0), with npx, node or Docker, behind a TLS reverse proxy.

Exact contracts (headers, status codes, limits) live in the [HTTP transport reference](../reference/http-transport.md).

---

## Before you start

- **The Kanboard URL** — the base URL users open in the browser, e.g. `https://kanboard.example.com`. It must be reachable from where the server runs (from inside the container, if you use Docker). It is the only required setting, and no request can change it.
- **One Kanboard account and personal API token per caller** (Kanboard: **Profile → API**). The server holds no token of its own: every request sends `Authorization: Basic base64(<username>:<api_token>)`.
- **Tokens, not passwords.** Kanboard's JSON-RPC API also accepts an account's password in place of its API token, unless two-factor authentication is on for that account. The server passes on whatever a client sends. Give every caller an API token, which can be revoked on its own.
- **No application token.** The application API user `jsonrpc` acts as an administrator on every project, so the server refuses it with `403` unless you set `KANBOARD_MCP_HTTP_ALLOW_APP_MODE=true`. For a service such as an assistant, create a normal Kanboard user with only the project roles it needs and use its personal token.
- **An assistant for people who never give it a token** reads on their behalf through one service account: see [Serve an assistant on behalf of users](./serve-an-assistant-on-behalf-of-users.md).

## Run it with npx or node

```bash
# From the registry
KANBOARD_URL=https://kanboard.example.com npx -y @ernestocorona/kanboard-mcp --transport http

# From a checkout
npm install
npm run build
KANBOARD_URL=https://kanboard.example.com node dist/index.js --transport http
```

- Without other settings it listens on `127.0.0.1:3001`. Another port: `KANBOARD_MCP_HTTP_PORT=3100`.
- `KANBOARD_MCP_TRANSPORT=http` works instead of the flag. Stop it with Ctrl+C.
- `KANBOARD_USERNAME`, `KANBOARD_API_TOKEN` and `KANBOARD_AUTH_MODE` are not read over HTTP. If your shell still exports them, the server says so in a warning at start; unset them to keep the log clean.

## Run it with Docker

The image (`ghcr.io/ernestocorona/kanboard-mcp`) still starts the stdio transport by default, so existing `docker run -i` client setups keep working. Pass `--transport http` after the image name to start the HTTP transport instead:

```bash
docker run -d --name kanboard-mcp \
  -e KANBOARD_URL=https://kanboard.example.com \
  -e KANBOARD_MCP_HTTP_HOST=0.0.0.0 \
  -p 127.0.0.1:3001:3001 \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --restart unless-stopped \
  ghcr.io/ernestocorona/kanboard-mcp:0.4.0 \
  --transport http
```

- **`KANBOARD_MCP_HTTP_HOST=0.0.0.0` is required in a container.** The default `127.0.0.1` would only accept connections from inside the container itself. The server then logs a warning that it listens beyond loopback over plain HTTP: that is expected, as long as the published port is only reachable through your TLS proxy or a trusted network.
- The port is published on the host's loopback only (`127.0.0.1:3001:3001`); see [Put it behind a TLS reverse proxy](#put-it-behind-a-tls-reverse-proxy).
- The image runs as the non-root `node` user and declares `EXPOSE 3001`.
- **Memory.** Give the container a memory limit and the process a heap limit that fit together: see [Size the memory](#size-the-memory).
- `docker stop kanboard-mcp` shuts the server down cleanly (exit code 0): requests in flight get up to 5 s to finish, below Docker's 10 s stop timeout.
- The image has no built-in `HEALTHCHECK`, because the same image serves stdio users, for whom an HTTP check would always fail. Add one in Compose, as below.

### With Compose

```yaml
services:
  kanboard-mcp:
    image: ghcr.io/ernestocorona/kanboard-mcp:0.4.0
    command: ["--transport", "http", "--read-only"]
    environment:
      KANBOARD_URL: https://kanboard.example.com
      KANBOARD_MCP_HTTP_HOST: 0.0.0.0
    ports:
      - "127.0.0.1:3001:3001"
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    restart: unless-stopped
    healthcheck:
      test:
        - CMD
        - node
        - -e
        - "fetch('http://127.0.0.1:3001/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 10s
```

- `command` is appended to the image's entrypoint (`node dist/index.js`), so the container runs `node dist/index.js --transport http --read-only`.
- The healthcheck uses Node's built-in `fetch`, so it needs no `curl` or `wget` in the image. `/healthz` needs no credentials and makes no call to Kanboard: it tells you the process is up, not that Kanboard is reachable.
- `docker compose ps` shows the container as `healthy` once the check passes.
- To let another container (for example the assistant) call the server over a shared Docker network instead of the host, put both on the same network, call `http://kanboard-mcp:3001/mcp`, and drop the `ports` block.

## Size the memory

Two settings decide how much memory the server can need. With their defaults the process needs a heap limit of 512 MiB and the container at least 1.25 GiB; a [small profile](#small-deployment) runs in 384 MiB.

| Variable | Default | What it bounds |
|----------|---------|----------------|
| `KANBOARD_MCP_HTTP_MAX_IN_FLIGHT` | `32` (1 to 256) | Requests to `/mcp` served at the same time; one more answers `503`. |
| `KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB` | `24` (8 to 4096) | MiB of Kanboard answers that those requests hold together. One answer may have a quarter of it: 6 MiB. |

1. **Set the heap limit of Node.js yourself.** Node.js otherwise sizes its heap from the memory of the machine or the container. With the defaults use 512 MiB:

   ```bash
   docker run -d --name kanboard-mcp \
     --memory 1280m \
     -e NODE_OPTIONS=--max-old-space-size=512 \
     -e KANBOARD_URL=https://kanboard.example.com \
     -e KANBOARD_MCP_HTTP_HOST=0.0.0.0 \
     -p 127.0.0.1:3001:3001 \
     ghcr.io/ernestocorona/kanboard-mcp:0.4.0 \
     --transport http
   ```

   In Compose: `mem_limit: 1280m` on the service and `NODE_OPTIONS: --max-old-space-size=512` under `environment`.

2. **Give the container more than the heap.** The container limit has to cover the resident memory of the process (RSS), not the heap: Kanboard's answers and the request bodies are bytes outside the heap while they travel, and the heap is allowed to grow towards its limit before it is collected. With the defaults and a heap limit of 512 MiB:

   | Measured | Heap before a collection, peak | Resident memory, peak |
   |---|---|---|
   | Worst case held: 28 calls that each hold a megabyte body while Kanboard is slow, and answers of escaped quotes just below the 6 MiB cap that fill the budget and that nobody takes | 326–361 MiB | 783–826 MiB |
   | The same 28 calls, and 32 clients that take answers of escaped quotes just below the cap as fast as they come | 435 MiB | 1,039 MiB |

   So a container of 1 GiB is **not** enough for the defaults: give it at least 1.25 GiB. A container that is killed at its memory limit loses every request in flight. Request bodies that arrive at the same moment come on top of these peaks: what a flood of them costs is under [Small deployment](#small-deployment).

3. **Raise a setting only together with both limits.** The heap in use is at most about `requests in flight × 5.0 MiB + budget × 6.1 + 22 MiB`: 328 MiB with the defaults, 64 % of their heap limit (measured: at most 307 MiB, 60 %). Keep a raised profile at no higher a share of its heap limit, and give the container 2.5 times the heap limit, as the defaults need (1.25 GiB for 512 MiB), unless you have measured less under your load. With a budget of 64 MiB and a heap limit of 512 MiB, a milder form of the worst case above (answers without quotes) ended the server; by the formula that budget comes to 572 MiB with 32 requests in flight, more than that heap limit. Only the defaults and the small profile below were measured.

The defaults were measured on Node.js 24.12, macOS, arm64, with the server started from source; the small profile below on Linux, in a container with Node.js 22. Neither was measured against a real Kanboard: check the memory of your container under your own load before you rely on a tight limit. All measurements: [Limits](../reference/http-transport.md#limits).

### What 6 MiB per answer means

The server reads at most 6 MiB in one answer of Kanboard (a quarter of the budget). A tool that returns one page still reads the whole list first: `list_tasks` every task of the project with the chosen status, `list_comments` every comment of the task. So it is the size of the list in Kanboard that has to fit, not the page.

| Answer | Fits into 6 MiB |
|--------|-----------------|
| Tasks without description (0.44 KiB of JSON each, as measured) | about 14 000 |
| Tasks as a real Kanboard sends them (more columns: about 1 KiB each, an estimate) with 1.5 KiB of description each | about 2 400 |
| Comments of one task, 1 000 characters each | about 5 100 |
| Comments of one task, 83 000 characters each | about 75 |

The counts are the cap divided by the size of one item, not measured.

- A list above 6 MiB fails its tool call with `UPSTREAM_ERROR … Kanboard's answer is larger than this server reads (limit: 6 MiB per answer). …`. `search_tasks` with a query that narrows the result still works for such a project.
- In [delegated mode](./serve-an-assistant-on-behalf-of-users.md) an answer about one task that is larger than this answers `NOT_FOUND: Task <id> not found.`, also for a task the person may see: its size must not tell a hidden task from a missing one. The server's log names the cause (level `error`, `json-rpc call failed` or `json-rpc batch failed`, with the text above). If it happens for tasks people work with, raise the budget as below.
- **A Kanboard with larger projects needs a larger budget, and more memory with it.** If `list_tasks` fails this way for a project people work with, raise `KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB` to four times the largest list (64 for 16 MiB), and raise the heap limit and the container limit as in step 3. Do not raise the budget alone.
- The budget also limits how many large answers are served at the same time: four of 6 MiB with the default. One more is told `This server is holding too much Kanboard data for other requests right now. Repeat the call in a moment; …`, and succeeds once another response is closed.
- `list_my_tasks` without a project and `search_tasks` with `all_projects` search up to `KANBOARD_MCP_ALL_PROJECTS_MAX` projects (default 50) in one batch, and the whole batch is **one** answer: the open tasks of the caller in all those projects together must fit into 6 MiB (some thousands of tasks). Raising `KANBOARD_MCP_ALL_PROJECTS_MAX` does not change the memory bounds above; the budget and the cap still decide. Measured for 36 projects and a 5.5 MiB answer: one call peaked at about 62 MiB of heap above idle before collection and held 1.3 MiB once answered; four at once, not taken, peaked at 75 to 134 MiB above idle, with at most 485 MiB of resident memory ([Tools reference](../reference/tools.md#list_my_tasks)). With the small profile below (2 MiB per answer) that is some hundreds of tasks.

### Small deployment

A server that serves one assistant or a small team runs in a container of 384 MiB with these settings, lowered together:

| Setting | Value |
|---------|-------|
| `KANBOARD_MCP_HTTP_MAX_IN_FLIGHT` | `8` |
| `KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB` | `8` (the least allowed: 2 MiB per answer) |
| `NODE_OPTIONS` | `--max-old-space-size=192` |
| Container memory | 384 MiB, with the memory and swap limit set to the same value (`--memory-swap`, `memswap_limit`), so that swap does not stretch the limit |

**Only on a port that the trusted consumer alone can reach.** A flood of 250 connections that each send a 1 MiB body took 250 to 423 MiB of container memory, whatever these three settings were: bodies that are still arriving, and socket buffers. It needs no valid credentials, and no setting of the server bounds it. So publish no port: in Compose use `expose`, not `ports:`, and put only the consumer on the same network. If anybody else can reach the port, give the container 512 MiB (ten such floods, all survived, peaks of 285 to 369 MiB), or limit connections and body size per client in a proxy. At 384 MiB, floods of pipelined megabyte requests also ended the server in 4 of 12 runs (cause not found); at 512 MiB and 1 GiB they never did.

```bash
docker run -d --name kanboard-mcp \
  --memory=384m --memory-swap=384m \
  -e NODE_OPTIONS=--max-old-space-size=192 \
  -e KANBOARD_MCP_HTTP_HOST=0.0.0.0 \
  -e KANBOARD_URL=https://kanboard.example.com \
  -e KANBOARD_MCP_HTTP_MAX_IN_FLIGHT=8 \
  -e KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB=8 \
  --network assistant-net \
  ghcr.io/ernestocorona/kanboard-mcp:0.4.0 \
  --transport http --read-only
```

No `-p`: only containers on the Docker network `assistant-net` (`docker network create assistant-net`, then start the consumer on it too) reach the server, at `http://kanboard-mcp:3001/mcp`.

In Compose, next to the consumer's service:

```yaml
services:
  kanboard-mcp:
    image: ghcr.io/ernestocorona/kanboard-mcp:0.4.0
    command: ["--transport", "http", "--read-only"]
    mem_limit: 384m
    memswap_limit: 384m
    environment:
      NODE_OPTIONS: --max-old-space-size=192
      KANBOARD_MCP_HTTP_HOST: 0.0.0.0
      KANBOARD_URL: https://kanboard.example.com
      KANBOARD_MCP_HTTP_MAX_IN_FLIGHT: "8"
      KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB: "8"
    expose:
      - "3001"
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    restart: unless-stopped
```

The consumer calls `http://kanboard-mcp:3001/mcp`. Add the healthcheck of [With Compose](#with-compose) if you want one.

Measured on Linux (Docker Desktop 4.103, kernel 7.0.14-linuxkit, aarch64, cgroup v2; a Node.js 22.24 Alpine image; container memory is the cgroup's `memory.peak`), with `--memory=384m --memory-swap=384m`:

| Case | Result |
|------|--------|
| Worst case with credentials Kanboard accepts, without a flood of bodies | 85 MiB of heap in use; container peak 187–192 MiB, half of the limit spare |
| 10 clients that call the 13 read tools for 60 s, answers up to 190 KiB | Container peak 74 MiB; no `503` in 4,340 calls |
| The same against a Kanboard that takes 100 ms per call | 73 `503` in 1,984 calls |

By the formula of step 3 the profile holds about `8 × 5.0 + 8 × 6.1 + 22` = 111 MiB of heap, 58 % of 192 MiB.

- **Clients must retry `503`.** With 8 requests in flight a slow Kanboard fills every place: the client waits the `Retry-After` seconds (1) and sends the same request again. Nothing was executed for it.
- **Why not 4 in flight.** 4 requests in flight, a budget of 8 and a heap limit of 160 MiB fit into 384 MiB too, but against the slow Kanboard 1,719 of 2,898 calls got `503`.
- **Not the defaults in 384 MiB.** With the defaults and no heap limit, the server ran out of heap (V8) in the worst case of step 2.
- **`--read-only` does not make a request cheaper.** `get_project` takes a `project_identifier` of any length, so a request to a read-only server holds up to the same 5.0 MiB as one that writes.
- **What it costs:**
  - One answer of Kanboard may have 2 MiB: a third of every size in [What 6 MiB per answer means](#what-6-mib-per-answer-means). A project whose task list is larger fails `list_tasks` with `UPSTREAM_ERROR … (limit: 2 MiB per answer)`; `search_tasks` with a narrowing query still works.
  - At most 8 requests are served at the same time; a ninth gets `503` with `Retry-After: 1`. At most four answers of 2 MiB are held at the same time.

## Put it behind a TLS reverse proxy

The server speaks plain HTTP only. Every request carries a Kanboard token, so anything beyond the local machine or a trusted network needs TLS in front.

- Forward `POST /mcp` (and, if you want it outside, `GET /healthz`) to `127.0.0.1:3001`.
- **Pass the `Authorization` header through unchanged.** A proxy that drops or rewrites it turns every request into a `401`.
- **Do not log the `Authorization` header** in the proxy (custom access-log formats, debug or trace logs). It contains the token in reversible base64.
- **Rate limiting belongs to the proxy.** The server only bounds what an unauthenticated caller can cost: 10 s for the request head, 30 s for the whole request, 1 MiB per body, 5 000 JSON values nested at most 64 levels deep per body, 256 characters for the `id` of a message, 256 open connections, one message per request, one request in flight per connection, 32 requests in flight at the same time (one more answers `503` with `Retry-After: 1`, and its body is not parsed), 4 096 characters of error text per answer, 30 s to take an answer. For a caller with valid credentials it also bounds what Kanboard sends back: 6 MiB per answer, 24 MiB for all requests in flight together ([Size the memory](#size-the-memory)). What a flood of request bodies costs the container is bounded by no setting of the server ([Small deployment](#small-deployment)).
- **No HTTP pipelining towards the server.** A request that arrives on a connection while the previous one is still being executed is not executed, and the connection is closed. Proxies reuse a connection for one request after another, which is fine; none of the common ones (Caddy, nginx, HAProxy, Traefik) pipelines to its upstream.
- **Forward the path unchanged.** The server matches `/mcp` and `/healthz` exactly as they arrive; it resolves no `..`, `.` or percent-encoding. Do not rely on it for path normalisation, and do not expose more than these two paths.
- Answers on `/mcp` are plain JSON, never a stream: no SSE or buffering settings are needed.
- If the proxy publishes the server under a path prefix (`https://example.com/kanboard-mcp/mcp`), strip the prefix before forwarding: the server only knows `/mcp` and `/healthz`.

For example, with Caddy (which obtains the certificate and forwards every header by default):

```text
mcp.example.com {
	reverse_proxy 127.0.0.1:3001
}
```

## Make it read-only for assistants

An assistant that should only answer questions about the board does not need any write tool. Start the server with `--read-only` (or `KANBOARD_MCP_READ_ONLY=true`):

- Only the tools annotated `readOnlyHint: true` are registered; `tools/list` shows nothing else, and a call to a write tool fails with `MCP error -32602: Tool <name> not found` before anything reaches Kanboard. Which tools read: [Tools reference](../reference/tools.md).
- Combine it with a Kanboard user that is only *Project Viewer* in the projects the assistant may see. Read-only mode removes the write tools; Kanboard's ACL limits what the reads return. Both together are defence in depth.
- Keep `KANBOARD_MCP_HTTP_ALLOW_APP_MODE` unset.

## Connect an MCP client

| Setting | Value |
|---------|-------|
| Transport | Streamable HTTP |
| URL | `https://mcp.example.com/mcp` (or `http://127.0.0.1:3001/mcp` locally) |
| Header | `Authorization: Basic <base64 of username:api_token>` |

Build the header value in a shell:

```bash
printf '%s:%s' 'alice' 'ALICE_API_TOKEN' | base64 | tr -d '\n'
```

`tr -d '\n'` matters: GNU `base64` wraps long output, and a line break makes the header malformed.

For example, in Claude Code's `.mcp.json`:

```json
{
  "mcpServers": {
    "kanboard": {
      "type": "http",
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": "Basic <base64 of username:api_token>" }
    }
  }
}
```

With the TypeScript MCP SDK:

```ts
const client = new Client({ name: "my-client", version: "1.0.0" });
await client.connect(
  new StreamableHTTPClientTransport(new URL("https://mcp.example.com/mcp"), {
    requestInit: { headers: { Authorization: `Basic ${credentials}` } },
  }),
);
const { tools } = await client.listTools();
```

- Send one JSON-RPC message per request. A client that batches requests gets `400`.
- Send one request at a time per connection (no HTTP pipelining), as every common client does.
- **Retry a `503`.** When the server already serves `KANBOARD_MCP_HTTP_MAX_IN_FLIGHT` requests, one more gets `503` with `Retry-After: 1`. Nothing was executed for it: wait the `Retry-After` seconds and send the same request again.
- Over HTTP, `.kanboard.yaml` is not read: pass `project_id` or `project_identifier` to every tool that works on a project.
- `attach_file_to_task` does not exist over HTTP.
- An error text longer than 4 096 characters is cut and ends with `… (truncated)`. A successful result is never cut.

## Check it with curl

```bash
BASE=http://127.0.0.1:3001
AUTH="Basic $(printf '%s:%s' 'alice' "$ALICE_API_TOKEN" | base64 | tr -d '\n')"

# 1. Liveness: no credentials, no call to Kanboard
curl -s "$BASE/healthz"
# → {"status":"ok","name":"kanboard-mcp","version":"0.4.0"}

# 2. initialize: proves the header is well-formed (the token is not checked yet)
curl -s -X POST "$BASE/mcp" \
  -H "Authorization: $AUTH" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'
# → {"result":{"protocolVersion":"2025-06-18","capabilities":{…},"serverInfo":{"name":"kanboard-mcp","version":"0.4.0"}},"jsonrpc":"2.0","id":1}

# 3. tools/list: the tools this server offers (no call to Kanboard either)
curl -s -X POST "$BASE/mcp" \
  -H "Authorization: $AUTH" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' | jq -r '.result.tools[].name'

# 4. A first tool call: proves Kanboard accepts the token
curl -s -X POST "$BASE/mcp" \
  -H "Authorization: $AUTH" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"list_projects","arguments":{}}}' \
  | jq '.result.isError, .result.content[0].text'
```

- The server is stateless: step 4 works without steps 2 and 3.
- In step 4, `isError: false` means Kanboard accepted the credentials. A text starting with `AUTH_FAILED` means it did not.
- Without the `Accept` header the MCP SDK answers `406`, without `Content-Type: application/json` it answers `415`.

## Read the logs

```bash
docker logs -f kanboard-mcp
```

- One JSON line per request (`http request`) with `req_id`, `method`, `path`, `status`, `duration_ms`, the caller's `user` and `user_verified`. `user` is the name the request claims; `user_verified: true` means Kanboard answered a call made with those credentials with HTTP 2xx in that request (it answers 401 to wrong ones). `false` means none was, for example for `initialize`, `tools/list`, a refusal or wrong credentials. Never a token, a header or a body.
- A request in delegated mode also names the person (`on_behalf_of`, `delegated: true`); a refusal by its rules names the reason (`refused`).
- `/healthz` requests appear only with `LOG_LEVEL=debug`.
- Keep `LOG_LEVEL` at `info` on a shared server: `debug` and `trace` log details of every caller's Kanboard calls, and the server warns about it at start.

## Troubleshooting

| Symptom | Cause | Fix |
|---------|-------|-----|
| `401` on `/mcp` | `Authorization` missing, not `Basic`, or malformed: line break in the base64, base64url instead of base64, no colon, empty username or token | Send exactly `Authorization: Basic base64(<username>:<api_token>)` (build it with `tr -d '\n'`). Check that the proxy forwards the header. |
| `403` `Forbidden: this Origin is not allowed.` | The request carries an `Origin` header (a browser, or a proxy that adds one) | Call the server server-to-server, without `Origin`. Only if a browser page must call it, add that exact origin to `KANBOARD_MCP_HTTP_ALLOWED_ORIGINS`. |
| `403` `Forbidden: the application API user "jsonrpc" is not accepted by this server.` | The username is `jsonrpc` (application token) | Use the personal token of a Kanboard user. Only if you accept admin-equivalent access over HTTP, set `KANBOARD_MCP_HTTP_ALLOW_APP_MODE=true`. |
| `413` `Request body too large.` | Body over 1 MiB | Split the work into several calls; no tool needs a body that large. |
| `400` with code `-32600` and `… send exactly one JSON-RPC message object per HTTP request.` | A JSON-RPC batch (array), or a body that is not one JSON object | Send one message per request; turn off batching in the client. |
| `400` with code `-32600` and `… the message has too many JSON values (limit: 5000).` or `… is nested too deeply (limit: 64 levels).` | The body holds more than 5 000 JSON values (every object, array, string, number, `true`, `false` and `null` counts; text does not, however long), or nests arrays and objects more than 64 deep | No tool needs that much: the largest call, a `create_tasks_batch` of 100 tasks with every field set, is about 1 300 values. Split the work into several calls. |
| `400` with code `-32600` and `… the id of the message is too long (limit: 256 characters).` | The JSON-RPC `id` is a string longer than 256 characters | Use a number or a short string (a UUID is 36 characters) as the `id`. |
| An error text that ends with `… (truncated)` | The error was longer than 4 096 characters, usually because it repeats a long value from the request | Expected. The first 4 096 characters name the tool, the argument and the reason. |
| `404` `{"error":"Not found."}` | Wrong path, or a proxy path prefix that was not stripped | The server only knows `/mcp` and `/healthz`. |
| `405` on `/mcp` | `GET`, `DELETE` or `OPTIONS` | Use `POST`. A `GET /mcp` that an MCP client sends after `initialize` answers `405` by design; the client continues. |
| `406` or `415` | `Accept` or `Content-Type` missing or wrong | Send `Accept: application/json, text/event-stream` and `Content-Type: application/json`. |
| Tool result `AUTH_FAILED` at the first tool call | The header is well-formed, but Kanboard rejects the username or token (HTTP 401) | Check username and token; regenerate the token in Kanboard if needed. `initialize` and `tools/list` do not check them. |
| Tool result `FORBIDDEN` at a tool call | Kanboard authenticated the user but refused the operation (HTTP 403). Kanboard answers the same for a task or project id that does not exist | Check the id; give the user the project role it needs in Kanboard, or use a tool the role allows. |
| `403` or `400` that names `X-Kanboard-On-Behalf-Of-User-Id`, or `Forbidden: this username is another spelling of an account …` | A rule of delegated mode | See [Serve an assistant on behalf of users, Troubleshooting](./serve-an-assistant-on-behalf-of-users.md#troubleshooting). |
| Tool result `VALIDATION_ERROR: Cannot resolve project context: …` | No `project_id` / `project_identifier`; over HTTP `.kanboard.yaml` is not read | Pass one of them in the tool's arguments. |
| Tool result `MCP error -32602: Tool <name> not found` | The tool is not registered: a write tool in read-only mode, or `attach_file_to_task` over HTTP | Expected. Use a tool from `tools/list`. |
| Tool result `UPSTREAM_ERROR` or `TIMEOUT` | The server cannot reach Kanboard, or Kanboard is slow | Check `KANBOARD_URL`, DNS and firewall from where the server runs (inside the container); raise `KANBOARD_TIMEOUT_MS` if Kanboard is just slow. |
| Tool result `UPSTREAM_ERROR … Kanboard answered with a redirect (HTTP 301), which is not followed` | `KANBOARD_URL` is not the final address: `http://` where Kanboard redirects to `https://`, a host that redirects to another one, a missing path prefix | Set `KANBOARD_URL` to the address the redirect points to; the server's log names it (`location`, level `warn`). Over HTTP the server never follows a redirect: it would send callers' requests and credentials wherever the answer points. |
| Tool result `UPSTREAM_ERROR … Kanboard's answer is larger than this server reads (limit: 6 MiB per answer). …` | One answer of Kanboard is larger than a quarter of `KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB`: usually `list_tasks` for a project with thousands of tasks, or `list_comments` for a task with very long comments | Narrow the call: `search_tasks` with a query, or a smaller project. If the project is simply that large, raise the budget together with the heap limit and the container limit ([Size the memory](#size-the-memory)). Repeating the call does not help. If the text ends with `The write may be stored: check before a retry`, look for the change in Kanboard first. |
| Tool result `UPSTREAM_ERROR … This server is holding too much Kanboard data for other requests right now. …` | The requests in flight hold `KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB` (24 MiB) of Kanboard answers together | Repeat the call in a moment; if the text ends with `The write may be stored: check before a retry`, look for the change in Kanboard first. If it keeps happening, callers ask for large lists at the same time, or do not take their answers: narrow the calls, or raise the budget together with the memory ([Size the memory](#size-the-memory)). |
| `503` `Server busy: too many requests are being served. Retry in a moment.` | 32 requests to `/mcp` (or the number set with `KANBOARD_MCP_HTTP_MAX_IN_FLIGHT`) are in flight at the same time | Retry after the `Retry-After` header (1 s). If it keeps happening, Kanboard is slow or the callers send too much at once: limit them in the proxy, or raise `KANBOARD_MCP_HTTP_MAX_IN_FLIGHT` if the server has the memory for it ([Limits](../reference/http-transport.md#limits)). |
| A connection is closed without an answer to the second of two requests | The client sent the second request while the first was still being executed (HTTP pipelining) | Send one request at a time per connection, or use one connection per request. The server logs a warning for such a connection. |
| Connection refused from the host, container is running | The server listens on `127.0.0.1` inside the container | Set `KANBOARD_MCP_HTTP_HOST=0.0.0.0`. |
| Start ends with `fatal: Environment configuration is invalid` | `KANBOARD_URL` missing or invalid, or another variable invalid | The message names every failing variable; see the [Configuration reference](../reference/configuration.md#http-transport-variables). |
| Start ends with `[kanboard-mcp] Unknown argument: …` (exit code 1) | A mistyped option: the HTTP transport refuses unknown arguments | Valid: `--transport <stdio\|http>`, `--read-only`. |
| Start ends with `fatal: Environment configuration is invalid:` and `• LOG_LEVEL: LOG_LEVEL must be one of "trace", "debug", "info", "warn", "error", "fatal"` | `LOG_LEVEL` is not one of these levels (an empty one counts as unset, so `info`) | Set one of the six levels, or unset it. |
| Start ends with `fatal: delegation (KANBOARD_MCP_HTTP_DELEGATE_USERS): …` | Two delegating accounts, or an account and `jsonrpc`, differ only in case, accents, trailing blanks or invisible format characters (the message names the first three) | List each account once, exactly as Kanboard writes it ([Delegated mode](../reference/delegated-mode.md#start-refusals)). |

## See also

- [HTTP transport reference](../reference/http-transport.md)
- [Configuration reference](../reference/configuration.md)
- [Serve an assistant on behalf of users](./serve-an-assistant-on-behalf-of-users.md)
- [Authentication modes](../explanation/authentication-modes.md)
- [Errors reference](../reference/errors.md)
