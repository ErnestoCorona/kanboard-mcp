# Retry and redaction

Three design decisions that look small but are doing heavy lifting in the background: which HTTP failures we retry, how fast we ask Kanboard over stdio, and how we keep secrets out of logs. All three are about safety — the retry policy protects data integrity, the pace protects the server and your access to it, redaction protects credentials.

---

## Why we retry only reads

The retry policy is asymmetric: idempotent reads (`list_*`, `get_*`) are retried on transient failures. Mutations (`create_*`, `update_*`, `move_*`, `delete_*`) are **never** retried, even on failures that look transient.

The asymmetry isn't conservatism — it's correctness.

### The problem with retrying writes

When you send `create_task(...)` and the connection drops before you receive a response, **you don't know whether the task was created**. From the client's perspective, "request failed" can mean:

- The request never arrived at Kanboard. The task does **not** exist. A retry is safe.
- The request arrived, Kanboard processed it, the task was created — but the response was lost on the way back. The task **does** exist. A retry creates a duplicate.

There is no way to distinguish these two cases from the client side. HTTP is not transactional, and Kanboard's API doesn't expose idempotency keys (yet — when it does, we'll revisit). Any retry strategy is gambling on which case is more likely, and the cost of being wrong is real (duplicate comments, duplicate tasks, double-charged invoices in the worst-case domain).

So we don't retry writes. The error surfaces to the caller, who can decide:

- Check Kanboard first (e.g., search for a task with the title you tried to create), then retry only if it's missing.
- Accept the failure and try again knowingly, prepared for a possible duplicate.
- Abort.

This is a deliberate cost: occasionally a transient blip will fail a write that would have succeeded on retry. We accept that cost because the alternative — silent duplicates — is much harder to debug after the fact.

### Why reads are different

`get_task(123)` always returns the same answer for the same `task_id` (modulo updates between calls). Retrying after a 503 just re-runs the same idempotent read. Worst case: you get the same task object you would have gotten anyway, a few hundred milliseconds later.

Retries on reads cover the most common transient failures:

- `502 Bad Gateway`, `503 Service Unavailable`, `504 Gateway Timeout` — almost always temporary, often resolved within a second.
- `429 Too Many Requests` — Kanboard or its proxy enforcing rate limits. Backing off is the right response. Over HTTP that is the backoff below. Over stdio a 429 stops all requests for as long as `Retry-After` says ([the pace](#the-pace-over-stdio)): the retry waits for the end of a pause that is shorter than 30 seconds, and is not sent otherwise.
- Network errors (`ECONNRESET`, `ETIMEDOUT`, `ENOTFOUND` from a flaky DNS) — frequently transient.

The retry strategy:

- Up to **3 attempts** total (1 original + 2 retries).
- **Backoff** of 300 ms, then 900 ms, then surrender (`RETRY_BACKOFF_MS` in `src/shared/constants.ts`).
- **Never** triggered for 4xx (other than 429), 401, 403 — those are terminal.
- Over stdio every attempt also waits for its turn in [the pace](#the-pace-over-stdio), so a retry can come later than the backoff says, or not be sent. The call then fails with the error of the try before: what Kanboard answered says more than that we stopped asking.

Three attempts is enough to cover the long tail of transient failures without making the user wait noticeably long for a permanent failure.

## The pace over stdio

Over stdio, all requests of one server process to Kanboard share one pace: a few at a time, not too many a minute, and none for a while when they fail. A request that would have to wait too long is refused with [`RATE_LIMITED`](../reference/errors.md#codes) and never sent.

### Why it exists

An agent can call many tools at once, and go on when they fail. On 2026-12-24 a session did both. After that, the server that runs Kanboard took no connection from the user's whole network any more. It was probably an automatic block, but the cause is not confirmed, and we do not know which rule was hit. So the limits below are a precaution; they are not derived from a known rule.

### The limits

| What | Limit | What happens then |
|------|-------|-------------------|
| Requests at the same time | 4, each until its answer has been read | The next one waits |
| Requests without waiting | 20; one more is allowed every second, up to 20 again | The next one waits |
| Failures in a row: no connection, no answer in time, HTTP 5xx | 5 | Nothing is sent for 1 minute, then a single request. If that one fails too, the next pause is twice as long, up to 10 minutes |
| Refusals in a short time: HTTP 400, 401, 403, 404 | 6; one is forgotten every 20 seconds | Nothing is sent for 1 minute |
| HTTP 429 | 1 | Nothing is sent for as long as `Retry-After` says, up to 10 minutes; for 1 minute when it says nothing usable |
| Waiting for a turn | 30 seconds | The request is refused, at once when it is known to take that long |

A pause for failures gets no longer when requests that were under way at its beginning fail too. The same holds for a pause for refusals and requests that are refused.

The limits are fixed: there is no setting for them. The start of a pause is logged with level `warn`.

### What counts

What counts is what a guard in front of Kanboard would see:

- **One HTTP request**, whether it carries one JSON-RPC call or a batch of many. Every try of a read is a request of its own, so two reads that find Kanboard down are enough for the first pause.
- **The HTTP status.** A JSON-RPC error inside HTTP 200 is an answer: neither a failure nor a refusal.
- **An answer that can be read.** HTTP 200 with a body that breaks off or is not JSON is a failure. One with a PHP message in front of its JSON [can be read](../reference/errors.md#codes).

### Waiting, and not sending

The wait of up to 30 seconds is per request, and a tool call can need several. It is not part of `KANBOARD_TIMEOUT_MS`: that time starts when the request is sent.

A refused request is not sent later either. A write that goes out minutes later could happen after its caller has given up and tried again, and we would be back at the duplicate from [above](#the-problem-with-retrying-writes). For the same reason, requests that still wait when the server gets `SIGTERM` or `SIGINT` are not sent, nor are those that waited while the computer slept, nor the writes of a tool call that its client has cancelled. A read of a cancelled call is still sent, because other calls can wait for the same one. What is being sent already is not taken back. When a client only closes stdin, what it has asked for is still done, at the pace and within its limits.

A `move_task_position` that was not sent says nothing about the board, so the server keeps the columns and swimlanes it remembers for the project. After a move that was sent and failed it reads them again at the next call that needs them, because a column may have changed.

### What it does not cover

- **Several processes do not know of each other.** Every client that starts its own server has its own pace, and together they can ask more than one may.
- **The HTTP transport has no pace.** Its callers would share it, and one could slow down all the others. Rate limiting is up to the reverse proxy there ([HTTP transport, Limits](../reference/http-transport.md#limits)).

The pace is a safety net. It is better not to need it: read one thing after another instead of making many calls at once, and stop after several errors instead of going on. The stdio server tells the agent so when it connects (`instructions` in the `initialize` result).

## Redaction philosophy

The Pino logger is configured to redact secrets at every log level. This is non-negotiable, because every tool call goes through the same logging pipeline and we cannot trust ourselves to remember to scrub a token in every log statement.

### What's redacted

The redaction list, in `src/shared/logger.ts`:

- `apiToken`
- `req.headers.authorization`
- `*.token`
- `*.secret`
- `credentials.apiToken`

The wildcards mean: at any nesting depth, any property literally named `token` or `secret` is replaced with `"[Redacted]"` before the log line is serialized.

### Why this list

It's defensive. The first three cover the obvious cases — anywhere in the codebase that logs the `Authorization` header or a config object will be redacted. The wildcards cover the unobvious cases: the day someone adds `creds: { token: "..." }` to a log message, the redaction still kicks in without any code change.

### Stdout vs stderr

There's a subtle but important detail: **all logging goes to stderr**. Stdout is reserved for the MCP protocol channel — it carries JSON-RPC messages that the client parses. If anything other than the MCP wire format hits stdout, the client either parses garbage or (more likely) disconnects.

This means even if redaction failed somehow, a token couldn't leak through stdout — there's no log path to it. The only way a secret could reach stdout would be if a tool's *return value* contained it, which is why output schemas are validated too.

### What's not redacted

- **The Kanboard URL.** Not a secret. It's helpful in error messages.
- **User IDs.** Not secrets. Required for debugging "why was this assigned to user 12?".
- **Tool inputs other than tokens.** A task title might happen to contain sensitive text, but redacting all inputs would make logs useless. The user is responsible for not pasting secrets into task descriptions.

### What you should still do

The redaction is a safety net, not a license to be sloppy:

- Don't paste tokens into chat with your AI assistant. The assistant's transcript may be logged elsewhere.
- Don't commit `.env` files. The pre-commit gitleaks hook blocks accidental commits.
- Rotate tokens regularly, especially if you've shared a workstation, used a shared CI runner, or had a security incident in any tool that touches the same secret store.
- Use application tokens for non-personal work. Personal tokens are scoped to one human; revoking them is disruptive.

## Logging levels — a practical guide

The `LOG_LEVEL` env var (default `info`) controls verbosity:

| Level | Use when |
|-------|----------|
| `info` | Normal use. You see startup, tool calls, and errors. |
| `warn` | Quiet mode for shared environments. |
| `error` | CI, when you only want to see things that went wrong. |
| `debug` | Investigating an issue. You see input/output of every HTTP call (with redaction). |
| `trace` | Deep debugging. You see retry attempts, timing, internal decisions. |
| `fatal` | Almost never useful — `error` is enough. |

For "this works locally but fails in CI" debugging, the canonical move is `LOG_LEVEL=debug` in CI's env, run once, copy the relevant lines into the bug report.

## See also

- [Errors reference](../reference/errors.md) for which errors trigger retries, and for the text of `RATE_LIMITED`.
- [The batch architecture](./the-batch-architecture.md) — batches inherit the same retry policy as their carrier request.
- [Configuration reference](../reference/configuration.md) for `LOG_LEVEL` and other knobs.
