# App mode

In App mode, pro acts on GitHub as one organization's own GitHub App, never
as a person. Unattended runs use it. A run has no person behind it, so it
reads the board and its issues as the organization's App, within that App
installation's API budget. No other organization and no person shares that
budget.

One pro serves one organization. It runs in that organization's own forge
namespace, `forge-<org>`, never in the organization's namespace, whose Helm
ServiceAccount reads every Secret there. It holds only that organization's
App key. `devctl serve` runs next to it in
the same pod and sends its GitHub requests through pro's lanes.
[forge-lane.md](forge-lane.md) is the contract between the two.

## Configuration

App mode is on when `PRO_APP_ID` is set. The server refuses to start in App
mode when `GITHUB_API_TOKEN`, `GITHUB_OAUTH_CLIENT_ID` or `OAUTH_BEARER_ONLY`
is set too, so no person's token is ever within reach.

| Variable | Required | Meaning |
|---|---|---|
| `PRO_APP_ID` | yes | The App's ID or client ID |
| `PRO_APP_PRIVATE_KEY_FILE` | yes | The App's private key, a PEM file mounted from the organization's Secret. It is read again at each token mint, so a rotated key needs no restart. |
| `PRO_APP_OWNER` | yes | The home account: the organization or user the App and the boards live on |
| `PRO_APP_ORGANIZATION` | yes | The organization the App belongs to: the only one whose calls it serves |
| `PRO_APP_CALLER_ISSUER` | over HTTP | The installation's Dex, which issues the callers' tokens ([Callers](#callers)) |
| `PRO_APP_CALLER_AUDIENCE` | over HTTP | pro's own Dex client, `forge-pro` |
| `PRO_APP_CALLER_CLIENTS` | over HTTP | The organization's principal clients at Dex, comma-separated, e.g. `acme-principal`: they map a token to `PRO_APP_ORGANIZATION` |
| `GITHUB_API_URL` | no | GitHub's REST API root, default `https://api.github.com` |
| `PRO_FORGE_REST_POINTS_PER_MINUTE` | no | The REST pace, default 600, at most 900 |
| `PRO_FORGE_GRAPHQL_POINTS_PER_MINUTE` | no | The GraphQL pace, default 1,000, at most 2,000 |
| `PRO_FORGE_CACHE_MB` | no | Each lane's conditional cache, default 64 |
| `PRO_FORGE_LANE_ADDRESS` | no | The loopback lane endpoint for devctl, for example `127.0.0.1:8081` |
| `PRO_FORGE_WRITES` | no | `true` lets writes through. Unset, every write is refused. |

In the chart, `app.enabled: true` sets these from `app.*` and runs one
replica with strategy `Recreate`. It mounts the key Secret into pro's
container only. `extraContainers` adds `devctl serve`, and
`service.extraPorts` exposes its MCP port.

## What the App needs

| Permission | For |
|---|---|
| Organization projects: read | the board of an organization |
| Issues: read | issues, their comments (claims), parents and dependencies |
| Metadata: read | always granted |
| Pull requests, Checks, Commit statuses, Actions, Contents: read | devctl's PR verdicts, through the lane |

With writes off, pro asks each token for `read` on every permission the
installation grants. A token minted while writes are off can't write, whatever the App
may do.

## Callers

pro learns the calling organization from one place: a verified token for its
own audience. It never takes it from an argument, a header or a repository
owner.

**Where the token comes from.** The organization's principal is a Dex client
acting as itself. muster obtains its token with client_credentials and
`scope=openid audience:server:client_id:forge-pro`. It sends that token as
`Authorization: Bearer` on every request to an MCPServer with
`spec.auth.principalAudience: forge-pro`, and renews it before expiry. That
MCPServer is reached only as its namespace's principal, never by a person.
pro's Dex client lists the principal clients in `trustedPeers`.

**What pro checks:**

- **The signature,** against the keys of `PRO_APP_CALLER_ISSUER` (the
  installation's Dex), read through OIDC discovery. RS256, RS384, RS512,
  ES256 and ES384 are accepted.
- **`iss`** must be that issuer.
- **`aud`** must contain `PRO_APP_CALLER_AUDIENCE`, pro's own Dex client
  `forge-pro`. A token for `forge-devctl` isn't enough.
- **`exp` and `nbf`** must make it current, with 30 seconds of skew.
- **`azp`** must be one of `PRO_APP_CALLER_CLIENTS`, the organization's
  principal clients. Dex adds no organization claim, so this configured
  mapping is what makes the call `PRO_APP_ORGANIZATION`'s.
- **`sub`** must be Dex's subject of that client acting as itself: base64url,
  unpadded, of the protobuf `{user_id: <client>}` without a connector, that
  is the bytes `0x0a, length, client`. So a person who signed in through the
  principal client is refused.

Any other call is answered 401 before any GitHub request: another
organization's token, a token without the claim, a person's token, a wrong
audience. So a caller never reaches another organization's App. Every tool
call and resource read checks the verified organization once more. The
caller's token is used only for the check and never goes to GitHub.

Over stdio there is no caller to check: the local process is trusted.

**muster's side lands separately.** Forwarding the principal's token to an
MCPServer with `spec.auth.principalAudience` comes in a muster change for
giantswarm/muster#1730. Until it lands, runs can't call App mode over HTTP:
pro has no other way to verify the organization, and it doesn't fall back to
trusting the network.

## Tools

pro serves every tool in App mode, with the same names and arguments:

- **`list_issues`** reads the board through the REST Projects API, with the
  board's filter syntax as `q`. It reads every page conditionally, so an
  unchanged board answers from `304`s and costs no primary budget.
- **`get_issue_details`** takes the issue's `issueUrl` (a URL or
  `owner/repo#N`, on `board`, default `roadmap`) or a board `itemId`. Its
  reads are all REST and conditional: the issue, its board item, its parent,
  its open blockers and its comments. It reads the comments only when the
  issue has some, and again only when its update time or comment count
  changed. Its first read of an issue also finds the board item's number,
  in one GraphQL call.
- **Every other read** sends its GraphQL or REST requests through the same
  lanes, as the App. GraphQL requests go to the home installation's lane.
- **The writes** stay listed with their write annotations, so muster's dry
  run can hold and record them. While `PRO_FORGE_WRITES` is unset they
  refuse to run, before any GitHub call. The lane refuses writes too
  ([forge-lane.md](forge-lane.md#while-writes-are-off)).

A read answers `structuredContent` (the same JSON as its text) and `_meta`:

- `nextPollMs`: when to poll this read again. muster's triggers and
  observations pace by it.
- `forge`: `{rest, graphql}`, the points this call cost.

A call names its priority class in `_meta["giantswarm.io/priority"]`:
`merge`, `write`, `continuing` (the default for reads), `starting` or
`metrics`.

### `list_issues` entries

Every field a run reads is always present:

| Field | |
|---|---|
| `issue` | The issue's URL: a trigger's key and subject, which `get_issue_details`, `update_issue_field` and the claim tools take as `issueUrl` |
| `itemId` (and `id`) | The board item's node ID |
| `title`, `number`, `url`, `repo` | |
| `state`, `closed` | `OPEN` or `CLOSED`; `closed` as a boolean |
| `status` | The board's Status option, `''` when unset |
| `priority` | `{name, index}`: the board's Priority option and its position among the options (0 first); unset is `{name: '', index: <option count>}` |
| `assignee` | The first assignee's login, `''` when none |
| `createdAt`, `updatedAt` | `updatedAt` is the later of the issue's and its board item's update, so a moved Status changes it too |
| `fields` | The item's single-select, iteration, date, text and number values |
| `claim` | The winning claim, or `null` ([Claims](#claims)) |
| `closedAt`, `assignees`, `labels`, `openBlockedBy`, `openBlocking` | Only when set. The last two are counts. |

Next to `issues` come `count`, `hidden` (items whose content the App can't
read), `truncated` and `nextCursor`.

### `get_issue_details`

| Field | |
|---|---|
| `issue`, `itemId`, `board`, `number`, `title`, `body`, `url`, `repo`, `author` | |
| `state`, `closed`, `closedAt` | |
| `closedByApp` | Closed by this organization's own App: a run's doing, not a person's |
| `status`, `priority`, `fields` | From its item on `board`; `''`, the unset priority and `{}` when it isn't on the board |
| `assignee`, `assignees`, `labels` | |
| `createdAt`, `updatedAt` | `updatedAt` as in `list_issues` |
| `parent` | `{issue, assignee}` of the parent issue, or `null` |
| `openBlockedBy` | The open issues that block it: a list of `{issue, title}` |
| `claim` | The winning claim, or `null` |

## Claims

A claim is a marker comment that a GitHub App writes on the issue. It says
which installation executes the issue:

```
<!-- forge-claim {"installation":12345678,"organization":"acme","runner":"r1","host":"h1","key":"…"} -->
```

- **Who counts.** Only a comment that an App wrote counts. A person's comment
  that copies a marker is ignored.
- **Who wins.** When several claims stand, the lowest comment ID wins.
- **What a read answers.** `{ours, installation, organization, runner, host,
  by, commentId, commentUrl, createdAt, claims}`:
  - `ours` is true when this organization's App wrote the winning claim.
  - `claims` counts the standing claims.
- **Writing claims.** `claim_issue` and `unclaim_issue` write and withdraw
  claims. They come in a later change.

## Boards owned by a user account

GitHub's documentation says installation tokens can't read a board owned by
a user account. Its OpenAPI description lists the endpoints as available to
Apps. pro reads such a board under `/users/{user}/projectsV2/{number}`,
through the App's installation on that user.

One read-only call with an installation token decides which is true. The
App must be installed on the user account. Run it with App mode's variables
set and `PRO_APP_OWNER` set to the user:

```bash
node --input-type=module -e '
import { Forge, forgeConfigFromEnv } from "./src/lib/forge/forge.js";
const forge = new Forge(forgeConfigFromEnv(process.env));
const r = await forge.credential().send({ url: `${forge.apiUrl}/users/${forge.homeOwner}/projectsV2?per_page=1` });
console.log(r.status, r.body.toString().slice(0, 300));'
```

A `200` means App mode can serve the person's board. A `403` or `404` means
it can't. The person's private repos and board then move into a personal
organization, where the App reads everything.

**Answer:** not yet run against GitHub. It needs a test App installed on a
user account.
