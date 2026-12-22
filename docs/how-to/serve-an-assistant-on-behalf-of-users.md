# How to serve an assistant on behalf of users

**You have:** a `kanboard-mcp` HTTP server ([Deploy the HTTP transport](./deploy-http-transport.md)) and an assistant (a chat bot, an internal tool) whose users have Kanboard accounts but never give it a token.

**You want:** the assistant to read Kanboard for each user, and each user to see no more than they see in Kanboard.

**You'll use:** delegated mode (from 0.4.0): one service account, `KANBOARD_MCP_HTTP_DELEGATION`, and the header `X-Kanboard-On-Behalf-Of-User-Id`.

Exact contract: [Delegated mode reference](../reference/delegated-mode.md). Why it works this way: [Delegated identity](../explanation/delegated-identity.md).

---

## Quick path

1. Create an ordinary Kanboard user for the assistant, role "User", Project Viewer in its projects.
2. Start the server with `KANBOARD_MCP_HTTP_DELEGATION=true` and `KANBOARD_MCP_HTTP_DELEGATE_USERS=<that username>`.
3. Store the numeric Kanboard user id of each person in the assistant, set by an administrator only.
4. Send every request with the service account's `Authorization` and `X-Kanboard-On-Behalf-Of-User-Id: <id>`.
5. Before go-live, run the checks against your Kanboard.

## 1. Create the service account in Kanboard

- **An ordinary user.** In Kanboard: **Users → New user**, application role **User**. Not *Manager*, not *Administrator*: the server checks the role each time it looks up a person's projects and refuses any other with `FORBIDDEN: this account is not accepted for delegated requests: …`. (A manager or administrator would show restricted comments to everyone.)
- **Project Viewer in each project the assistant may answer about**, directly or through a group. Only **active** projects count. A person sees a project only if both they and the service account are in it.
- **A personal API token** for it (**Profile → API**). Kanboard's JSON-RPC API also accepts the account's **password** in its place, unless two-factor authentication is on for the account: then only API tokens are accepted. Use the token, and turn on two-factor authentication for the service account if you can.
- Use this account **only** for the assistant. Its token reads everything it can see, with or without this server.

## 2. Turn on delegated mode

```bash
KANBOARD_URL=https://kanboard.example.com \
KANBOARD_MCP_HTTP_DELEGATION=true \
KANBOARD_MCP_HTTP_DELEGATE_USERS=assistant-svc \
npx -y @ernestocorona/kanboard-mcp --transport http --read-only
```

- Write the username **exactly as Kanboard does**. Another spelling of it (`Assistant-Svc`, or the name with an invisible character such as a zero-width space in it) is refused with `403`, and a name Kanboard reports differently from the list fails every tool call with `FORBIDDEN`.
- `KANBOARD_MCP_HTTP_DELEGATION_CACHE_SECONDS` (0 to 60, default 60) sets how long a person's projects are remembered. A removal from a project takes effect within that time.
- Delegated requests always get the read tools only. Other accounts that send no header are still served with their own tokens (mode 2), **with** the write tools unless the server runs `--read-only`. If the server is only for the assistant, keep `--read-only`, and keep `KANBOARD_MCP_HTTP_ALLOW_APP_MODE` unset.
- At start the server logs a warning that names the delegating accounts, and the listening line shows `"delegation":true`.

In Compose, add to the service of the [deploy how-to](./deploy-http-transport.md#with-compose):

```yaml
    environment:
      KANBOARD_URL: https://kanboard.example.com
      KANBOARD_MCP_HTTP_HOST: 0.0.0.0
      KANBOARD_MCP_HTTP_DELEGATION: "true"
      KANBOARD_MCP_HTTP_DELEGATE_USERS: assistant-svc
```

## 3. Link each person to their Kanboard user id

The header carries the person's **numeric Kanboard user id**, never a username.

1. **Find the id.** It is in the address of the user's page in Kanboard: `…?controller=UserViewController&action=show&user_id=42` → `42`.
2. **Confirm it with Kanboard.** Show the administrator the name Kanboard has for that id, taken from the people of the service account's projects, and let them confirm it. Ask Kanboard's JSON-RPC API directly with the service account's credentials: kanboard-mcp refuses the service account without the header, on purpose.

   ```bash
   KB=https://kanboard.example.com/jsonrpc.php
   AUTH='assistant-svc:SERVICE_TOKEN'
   # The service account's projects
   curl -s -u "$AUTH" "$KB" -d '{"jsonrpc":"2.0","id":1,"method":"getMyProjects"}' | jq '.result[] | {id, name}'
   # The people of one project: {"<user id>": "<name or username>"}
   curl -s -u "$AUTH" "$KB" -d '{"jsonrpc":"2.0","id":2,"method":"getProjectUsers","params":{"project_id":7}}' | jq '.result'
   ```

3. **Refuse an id that is in none of those projects.** The server would answer `FORBIDDEN` for it anyway.
4. **Store the id per person**, and let only administrators set it. It must never come from the browser, a request body or text a model wrote: a wrong id shows one person another person's projects.

## 4. Send the requests

Every request carries both headers:

```text
Authorization: Basic base64(assistant-svc:<service api_token>)
X-Kanboard-On-Behalf-Of-User-Id: 42
```

With the TypeScript MCP SDK, one transport per person (the server is stateless, so a new transport costs nothing):

```ts
const transport = new StreamableHTTPClientTransport(new URL("https://mcp.example.com/mcp"), {
  requestInit: {
    headers: {
      Authorization: `Basic ${serviceCredentials}`,
      "X-Kanboard-On-Behalf-Of-User-Id": String(person.kanboardUserId),
    },
  },
});
```

What the person can ask:

- "My tasks": `list_my_tasks` without a project (0.4.1) lists the person's open tasks in every project the person shares with the service account, in one call (at most `KANBOARD_MCP_ALL_PROJECTS_MAX` projects, default 50). With a project it lists that project only; `search_tasks` with `assigned_to_me: true` narrows any search. All of them use the id from the header.
- `me` in a search query is refused with `VALIDATION_ERROR: "me" is not available in a delegated search; use assigned_to_me: true or assignee:<username>.` Kanboard would read `me` as the service account.
- Every read tool works as described in the [Tools reference](../reference/tools.md#delegated-mode); write tools do not exist for these requests.

## 5. Handle the answers

| Answer | Meaning | What the assistant should do |
|--------|---------|------------------------------|
| `FORBIDDEN: the delegated user has no access to any project available to this server.` | The id shares no project with the service account, or belongs to nobody. It is `FORBIDDEN`, **not** `NOT_FOUND`, and the same text for both causes. | Tell the person that it has no access for them; check the link. |
| `NOT_FOUND: Task <id> not found.` / `NOT_FOUND: Project not found.` | The task or project does not exist, **or** the person may not see it. The two are deliberately the same. Rarely: Kanboard's answer about the task was larger than the server reads ([Troubleshooting](#troubleshooting)). | Say it was not found. Do not retry. |
| `UPSTREAM_ERROR: Kanboard's data changed while this result was read; repeat the call.` | A task of a list moved or was removed while it was read. | Repeat the call. |
| HTTP `503` with `Retry-After: 1` | The server is busy. Nothing was executed. | Wait the `Retry-After` seconds and send the same request again. |
| HTTP `403` / `400` | The request was refused before Kanboard was asked: see [Troubleshooting](#troubleshooting). | Fix the client; do not retry. |

## 6. When someone leaves

Remove their account in the assistant **and** its link to their Kanboard id. Disabling them in Kanboard is not enough: a disabled Kanboard user keeps their project roles, and the server cannot see that they are disabled ([why](../explanation/delegated-identity.md#the-one-exception-disabled-users)).

## Check against your Kanboard before go-live

The rules were read in the source of Kanboard v1.2.59 and tested against a fake Kanboard. Your installed version decides.

1. **Note your Kanboard version** (**Settings → About**).
2. **Run the delegation integration test** from a checkout of this repository. It only reads, and skips each case whose variable is not set:

   ```bash
   RUN_INTEGRATION=1 KANBOARD_URL=... KANBOARD_API_TOKEN=... KANBOARD_TEST_PROJECT_ID=... \
   KANBOARD_TEST_DELEGATION_USERNAME=assistant-svc KANBOARD_TEST_DELEGATION_API_TOKEN=... \
   KANBOARD_TEST_DELEGATION_MEMBER_ID=... npx vitest run tests/integration/delegation.int.test.ts
   ```

   `KANBOARD_TEST_PROJECT_ID` must name a project whose name or identifier contains `sandbox` or `test`, with the service account as Project Viewer in it. The other variables (`…_GROUP_MEMBER_ID`, `…_NON_MEMBER_ID`, `…_DISABLED_MEMBER_ID`, `…_FOREIGN_PROJECT_ID`, `…_FOREIGN_TASK_ID`, `…_MISSING_TASK_ID`) are listed at the top of `tests/integration/delegation.int.test.ts`. It checks: the service account's own `getMe` (active, role `app-user`) and projects; `getProjectUserRole` for a direct member, a group member, a non-member, an unknown id, a disabled member and a foreign project; that a task of a foreign project is refused; how a batch with one denied item is answered; `false` for an unknown project identifier or name; and that `me` in a search is the API caller.
3. **Check by hand what no test covers yet:**
   - A task whose `description` is `null` is read without error.
   - The service account is Project Viewer in **every** project it belongs to, never a custom project role. Kanboard refuses `getProjectUserRole` to a custom role (checked with 1.2.59), and because a person's projects are looked up in all of the service account's projects at once, one such project makes every call fail for everybody. It fails closed: nobody sees more than they may.
   - Comments above `app-user` visibility: whether a task's `nb_comments`, or a `comment:` search, reveals them to the person.
   - What Kanboard does to the service account after repeated failed logins: if it locks the account, someone who sends wrong passwords for its username can take the assistant offline.
   - On a MySQL-backed Kanboard: whether spellings of the service account's name beyond case, accents, trailing blanks and invisible format characters (`ß`, `æ`, `ı`, `ø`, `ł`) are accepted as that account. The server refuses only the spellings its fold covers (zero-width and other invisible format characters included); the others would be served as an ordinary account with the full view. Using them needs the service token too.

## Troubleshooting

| Symptom | Cause | Fix |
|---------|-------|-----|
| `403` `Forbidden: this account may only send requests on behalf of a Kanboard user. …` | The service account sent no `X-Kanboard-On-Behalf-Of-User-Id` | Send the header on every request, `initialize` and `tools/list` included. |
| `403` `Forbidden: this username is another spelling of an account that …` | The `Authorization` username differs from the listed one in case, accents, trailing blanks or invisible format characters (a soft hyphen, a zero-width space, a word joiner, a bidirectional mark) | Use the username exactly as in `KANBOARD_MCP_HTTP_DELEGATE_USERS`. |
| `403` `Forbidden: requests on behalf of another user are not enabled on this server.` | Delegation is off | Set `KANBOARD_MCP_HTTP_DELEGATION=true`. |
| `403` `Forbidden: this account may not send requests on behalf of another user.` | The account is not in `KANBOARD_MCP_HTTP_DELEGATE_USERS` | Add it, exactly as Kanboard writes it. |
| `400` `VALIDATION_ERROR: X-Kanboard-On-Behalf-Of-User-Id must be one positive integer, …` | A username, a leading zero, a sign, or the header twice | Send the numeric id once. |
| `400` `VALIDATION_ERROR: the header X-Kanboard-On-Behalf-Of is not supported. …` | The header of an earlier draft | Rename it to `X-Kanboard-On-Behalf-Of-User-Id` and send the id. |
| Tool result `FORBIDDEN: this account is not accepted for delegated requests: …` | Kanboard reports the service account as inactive, with another application role than "User", or under a username that is not exactly in the list | Fix the account in Kanboard, or the spelling in the list. The server's log names the `reason`. |
| Tool result `FORBIDDEN: a service account cannot send requests on behalf of itself.` | The header names the service account's own id | Link the person's id, not the service account's. |
| Tool result `FORBIDDEN: the delegated user has no access to any project available to this server.` | Wrong id, or no common project | Check the link (step 3) and the service account's projects. |
| Tool result `NOT_FOUND: Project not found.` for a project the person works in | The service account is not in it, or it is closed | Add the service account as Project Viewer; closed projects are never shown. |
| Tool result `NOT_FOUND: Task <id> not found.` for a task the person can open in Kanboard, and in the server's log a line at level `error` with `Kanboard's answer is larger than this server reads` | Kanboard's answer about that task (the task, or its comments, subtasks and tags) is larger than a quarter of `KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB`. In delegated mode that answers like a hidden task, so that its size never tells a hidden task from a missing one | Raise `KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB`, together with the heap and container limits ([Size the memory](./deploy-http-transport.md#size-the-memory)). |
| Tool result `AUTH_FAILED [getMe]: …` | Kanboard refuses the service account's credentials | Check its username and token; check whether Kanboard locked it. |

## See also

- [Delegated mode reference](../reference/delegated-mode.md)
- [Delegated identity](../explanation/delegated-identity.md)
- [Deploy the HTTP transport](./deploy-http-transport.md)
- [HTTP transport reference](../reference/http-transport.md)
