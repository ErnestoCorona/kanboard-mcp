# Delegated identity

Delegated mode lets one service account read Kanboard for many people, each of whom sees no more than Kanboard shows them. This page explains why it exists, what the server trusts, and where its boundary is. The exact contract (header, variables, refusals, texts) is in the [Delegated mode reference](../reference/delegated-mode.md); the setup is in [Serve an assistant on behalf of users](../how-to/serve-an-assistant-on-behalf-of-users.md).

---

## Why it exists

An assistant that answers questions about the board for a whole team needs to read Kanboard as each person who asks. The two ways that already exist do not fit:

| Way | Why it does not fit |
|-----|---------------------|
| Every person gives the assistant their own API token (mode 2) | Works, and stays supported. But people who never paste a token could not use the assistant at all. |
| One shared account for the assistant | Everybody would see everything that account sees, whatever they may see themselves. |
| The application token (`jsonrpc`) | Administrator rights on every project. Never for this. |

Delegated mode is the third way: the assistant authenticates as one ordinary Kanboard account (the *service account*) and names, per request, the person it asks for. The server answers only what that person may see.

## The trust model

- **The header only narrows.** The person's id is believed only because the request authenticates as an account the operator listed. Everything is read with the service account's own token, so every answer is a subset of what that token can read anyway. Whoever holds the service token can already read everything the service account sees: delegated mode adds no power to it, it removes some.
- **The server never trusts a username in this mode.** A Project Viewer cannot ask Kanboard which id a username belongs to, a username can be all digits, and a MySQL-backed Kanboard compares usernames without case or accents. So the header carries the numeric user id, and only an id.
- **The client vouches for the person.** The server cannot check that the person behind the request is the one the id names. That is the client's job: its own sign-in decides who is asking, and its administrators decide which Kanboard id belongs to whom. A wrong link shows one person another person's projects.
- **A listed account is never served without the header.** If a client loses the header through a bug, it gets `403`, not the service account's full view. The same holds for every other spelling of a listed name that Kanboard may accept for it (`Svc`, `svc `, or `svc` with a zero-width space in it, for `svc`): it is refused with or without the header.
- **The service account must be an ordinary user.** Kanboard filters comments by the *caller's* application role. A service account with the role "Manager" or "Administrator" would show restricted comments to everyone, so the server requires `app-user` and refuses anything else.
- **Read only.** A write would be recorded in Kanboard under the service account's name, not the person's. A delegated request has no write tools.

## The project set is the boundary

Kanboard has no per-task read permission: whoever has any role in a project can read all of it. Custom project roles restrict what someone may *do*, not what they may read. So the only thing that has to be right for confidentiality is the set of projects:

```text
visible = active projects of the service account  ∩  projects in which the person has a role
```

Everything the server releases is checked against that set, at one place in the code (a handler that allows a fixed list of read calls and refuses everything else):

- A call that names a project is refused before Kanboard hears of it when the project is not in the set, and every row Kanboard returns must carry that project.
- Data reached by a task id (the task, its tags, comments, subtasks) is released only when a lookup of the task that ran *after* the read places it in a visible project. The project of a task is never remembered, so a task that moves out is gone from the next call on.

The other rules are about correct answers, not about secrecy. `me` in a search is refused because Kanboard would read it as the service account: a spelling the check missed would give a *wrong* answer (the service account's tasks inside a visible project), never a task the person may not read.

## Not visible looks like not there

If "you may not see this" and "this does not exist" gave different answers, anybody could probe which task ids exist in projects they are not in. So a task outside the person's projects, a task in a project the service account is not in, and a task id nobody has all give the same `NOT_FOUND: Task <id> not found.`, byte for byte; the same for projects. So does a task whose answer is larger than the server reads, even one the person may see: Kanboard's answer for a hidden task can be that large, its answer for a missing one never is.

The one deliberate exception is a person who shares **no** project with the service account (or an id that belongs to nobody, which the server cannot tell apart): every tool call answers `FORBIDDEN`. Empty lists would look like "you have nothing to do", which is wrong; `FORBIDDEN` says the request cannot be served at all.

## Fail closed, and briefly remembered

The person's projects are asked from Kanboard with the service account's token: who the account is, its projects, and the person's role in each. If any part of that fails (a timeout, an error, an answer of an unexpected shape), the tool call fails. The server never guesses and never falls back to the service account's view.

The answer is remembered for at most 60 seconds, per service credentials and person, so a question that takes several tool calls pays for the lookup once. The price: a person removed from a project can still read it for up to that long. `KANBOARD_MCP_HTTP_DELEGATION_CACHE_SECONDS` can shorten it, down to no cache at all.

## What the person sees less than in the web interface

The bar is "never more than the person sees in Kanboard". Where the server cannot know exactly, it shows less:

| Case | Why |
|------|-----|
| **Application administrators** see only the projects they are a member of (and the service account is in). In the web interface they see every project. | The API has no "is this user an administrator" question for a Viewer, and `getProjectUserRole` reports memberships only. |
| **Closed projects** are never shown. | The service account's project list (`getMyProjects`) holds active projects only. |
| **Comments above `app-user` visibility** are hidden, also from managers and administrators. | Kanboard filters comments by the caller's application role, and the caller is the service account. A task's `nb_comments` may still count them: one of the [checks before go-live](../how-to/serve-an-assistant-on-behalf-of-users.md#check-against-your-kanboard-before-go-live). |
| **`creator_username`** is usually `null`. | No API a normal user may call gives another user's login; it is known only when the creator is also the assignee of a task in the same result. The creator's display name is still given. |
| **Projects the service account is not in** do not exist for the person. | Everything is read with the service account's token. |

## The one exception: disabled users

A **disabled** Kanboard user keeps their project roles, and `getProjectUserRole` still answers their role. A Project Viewer cannot see whether a user is disabled. So for a disabled person the server shows their projects as before, although they can no longer log into the web interface.

The gate is the client's own sign-in: a person who left must lose their account in the client, and the link from that account to their Kanboard id must be removed. Disabling them in Kanboard alone is not enough.

## What it does not protect against

- **A leaked service token.** It reads everything the service account sees, with or without this server. Keep the service account a Project Viewer in the projects the assistant needs, and nothing more.
- **A wrong link** between a client account and a Kanboard id. The server serves the id it is given.
- **Spellings of the service account's name that Kanboard's database equates beyond case, accents, trailing blanks and invisible format characters** (some MySQL collations equate `ß` and `ss`, for example). Served as an ordinary account, they get that account's full view through this server. Using such a spelling needs the service token as well.

## See also

- [Delegated mode reference](../reference/delegated-mode.md)
- [Serve an assistant on behalf of users](../how-to/serve-an-assistant-on-behalf-of-users.md)
- [The access-control model](./access-control.md)
- [Authentication modes](./authentication-modes.md)
