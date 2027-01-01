# App mode

In App mode, pro reaches GitHub through the installation's workspace GitHub
App, for two kinds of caller at once, told apart by the bearer of each
request:

- **An organization's principal**, for unattended runs, acts as the App's
  installation ([Callers](#callers)). Calls that use the same installation
  share its API budget.
- **A person**, who brings their own user access token of the App, acts as
  themselves through the App ([Persons](#persons)).

pro runs once per platform installation in its own namespace. Its copy of
the workspace App key lives only in a Secret there. Only pro mounts it.
`devctl serve` runs in the same pod and sends its GitHub requests through
pro's lanes. [GitHub lane](github-lane.md) describes their shared API.

## Configuration

App mode is on when `PRO_APP_ID` is set. The server refuses to start in App
mode when `GITHUB_API_TOKEN` or `GITHUB_OAUTH_CLIENT_ID` is set too: pro
reaches GitHub only through the App, as its installation or with a person's
own user access token of it, which arrives only as the bearer of that
person's request. `OAUTH_BEARER_ONLY` may stay set; App mode serves persons
anyway. The one exception is the
[board token](#a-board-owned-by-a-user-account), which reads one board owned
by a user account and nothing else.

| Variable | Required | Meaning |
|---|---|---|
| `PRO_APP_ID` | yes | The App's ID or client ID |
| `PRO_APP_PRIVATE_KEY_FILE` | yes | The App's private key, a PEM file mounted from the Secret in pro's namespace. It is read again at each token mint, so a rotated key needs no restart. |
| `PRO_APP_OWNER` | yes | The home account: the organization or user the App and the boards live on |
| `PRO_APP_ORGANIZATION` | yes | The organization identified by the configured principal clients |
| `PRO_APP_REPOSITORIES` | no | The only repositories the installation's tokens cover: comma-separated, `owner/name` or a name on `PRO_APP_OWNER`. Unset, they cover every repository of the installation. See [Repositories](#repositories). |
| `PRO_CLAIM_APP_SLUGS` | no | Comma-separated App slugs whose claims this workspace accepts. See [Claims](#claims). |
| `PRO_APP_CALLER_ISSUER` | over HTTP | The installation's Dex, which issues the callers' tokens ([Callers](#callers)) |
| `PRO_APP_CALLER_AUDIENCE` | over HTTP | pro's own Dex client (chart default `pro`) |
| `PRO_APP_CALLER_CLIENTS` | over HTTP | The organization's principal clients at Dex, comma-separated, e.g. `org-a-principal`: they map a token to `PRO_APP_ORGANIZATION` |
| `GITHUB_APP_SLUG` | no | The App's slug: a person's bearer must be their user access token of this App. pro reads the slug from `GET /app` at the first person's call; this must match it, and stands in for it while `GET /app` fails. See [Persons](#persons). |
| `OAUTH_ISSUER_URL` | no | pro's public URL. Set, pro serves protected resource metadata for persons and names it in its 401 challenges. |
| `GITHUB_API_URL` | no | GitHub's REST API root, default `https://api.github.com` |
| `PRO_REST_POINTS_PER_MINUTE` | no | The REST pace, default 600, at most 900 |
| `PRO_GRAPHQL_POINTS_PER_MINUTE` | no | The GraphQL pace, default 1,000, at most 2,000 |
| `PRO_CACHE_MB` | no | Each lane's conditional cache, default 64 |
| `PRO_LANE_ADDRESS` | no | The loopback lane endpoint for devctl, for example `127.0.0.1:8081` |
| `PRO_WRITES` | no | `true` lets the App's installation write. Unset, every write as the installation is refused. A person's writes go with their own grant: GitHub decides. |
| `PRO_BOARD_TOKEN_BOARD`, `PRO_BOARD_TOKEN_FILE` | no | One board owned by a user account, read with a board token. See [A board owned by a user account](#a-board-owned-by-a-user-account). |

In the chart, set `PRO_CLAIM_APP_SLUGS` through `env`, and `GITHUB_APP_SLUG`
and `OAUTH_ISSUER_URL` through `app.slug` and `app.publicUrl`.
`app.enabled: true` configures the workspace App from `app.*` and runs one
replica with strategy `Recreate`. It mounts the key Secret into pro's
container only. `extraContainers` adds `devctl serve`, and
`service.extraPorts` exposes its MCP port.

## Repositories

An App is often installed on every repository of an organization, while the
principal's work needs a few. `PRO_APP_REPOSITORIES` (`app.repositories` in
the chart) names them. pro then asks GitHub for installation tokens that
cover these repositories alone. So GitHub itself refuses every other private
repository, to pro's tools and to `devctl serve`, whose requests go out with
the same tokens. It doesn't matter how a request names its target: by URL, by
node ID or in a GraphQL query.

- **At least one repository must be on `PRO_APP_OWNER`.** An account with none
  listed counts as one the App isn't installed on, and no token is minted for
  its installation.
- **A mistake closes the access.** pro refuses to start when the variable is
  set and names no repository. When GitHub doesn't know one of the names, for
  example after a rename, it mints no token and every request on that account
  fails with GitHub's reason.
- **Public repositories stay readable,** as for everyone.
- **Permissions of the organization stay as they are.** With Projects read, the
  principal still reads the organization's boards; GitHub leaves out the
  content of items from other private repositories.
- **A parent or blocker in another private repository looks like none.** GitHub
  leaves it out without saying so: `parent` is `null`, and the blocker is
  missing from `openBlockedBy`. When a run decides by them, list those
  repositories too.
- **Persons aren't limited by it.** Their own grant decides.

While it is unset, pro logs a warning at startup.

## Network policies

With `app.enabled: true`, the chart installs a Kubernetes NetworkPolicy for
ingress and a CiliumNetworkPolicy for egress. Both select this release's pods.
The Cilium policy requires the Cilium CRD and its DNS proxy. Set
`networkPolicy.enabled: false` when the installation supplies its own policies.
With App mode off (the chart default), the chart creates no network policies.
Existing cluster and namespace policies continue to govern pro's traffic.

| Source | Destination | Allowed traffic |
| --- | --- | --- |
| muster | pro | TCP to `service.port` (default 8080), for principals and persons |
| muster | devctl in the same pod as pro | TCP to the target of the `devctl` entry in `service.extraPorts`, when present |
| pro pod | Cluster DNS | TCP and UDP queries for `api.github.com` and the Dex issuer hostname |
| pro pod | `api.github.com` | TCP 443 for the GitHub API |
| pro pod | Dex | OIDC discovery and signing keys on the HTTPS port in `app.callers.issuer` (default 443) |

The caller must match both `networkPolicy.muster.namespace` (default
`agent-platform`, where the agent platform installs muster) and
`networkPolicy.muster.podLabels` (default `app.kubernetes.io/name: muster`;
labels you set replace the default rather than add to it). Use `networkPolicy.devctlServicePortName` if the devctl Service port has another
name. The policy follows its numeric or named `targetPort`, or its `port` when
`targetPort` is omitted. If you change pro's listener port, set `HTTP_PORT` in
`env` to match `service.port`. devctl reaches pro's lane over pod loopback,
which needs no ingress or egress rule. The chart tests include a
[two-container values example](../helm/pro/tests/values/app.yaml).

The default resolver is `k8s-app: kube-dns` in `kube-system`, on port 53.
Adjust `networkPolicy.dns` for another resolver. The pod uses `ndots:1` so
queries for the fully qualified issuer and GitHub names reach the resolver
before Kubernetes tries search suffixes.

By default, the issuer must have a fully qualified HTTPS hostname, with its
signing keys served on the same host and port. When that hostname resolves to
an in-cluster Service, Cilium needs a rule for the backend pods. Set
`networkPolicy.dexEndpoint.enabled: true` and configure its `namespace`
(default `agent-platform`, as muster's),
`podLabels` (default `app.kubernetes.io/name: dex`) and pod `port`. This
replaces the issuer FQDN rule. GitHub continues to use an exact `toFQDNs`
match.

Labels you set in `podLabels` replace the default rather than add to it. That
matters when the issuer's hostname resolves to an in-cluster gateway or load
balancer. Cilium translates the address to the proxy pods before it evaluates
egress, so the rule has to select those pods, which carry no
`app.kubernetes.io/name: dex`. For example, for an Envoy Gateway named
`internal`:

```yaml
networkPolicy:
  dexEndpoint:
    enabled: true
    namespace: envoy-gateway-system
    podLabels:
      gateway.envoyproxy.io/owning-gateway-name: internal
    port: 10443
```

## What the App needs

| Permission | For |
|---|---|
| Organization projects: read | the board of an organization |
| Issues: read | issues, their comments (claims), parents and dependencies |
| Issues: write | Status updates and posting and withdrawing claims, when `PRO_WRITES=true`; a person's issue writes |
| Metadata: read | always granted |
| Pull requests, Checks, Commit statuses, Actions, Contents: read | devctl's PR verdicts, through the lane |

With writes off, pro asks each token for `read` on every permission the
installation grants, and [Repositories](#repositories) limits where. A token minted while writes are off can't write, whatever the App
may do.

A person's user access token can do what both the App and the person may:
the App's permissions cap what pro does for a person, and the person's own
access caps it further.

## Callers

This section is about an organization's principal, which acts as the App's
installation. A person's request is told apart by its bearer, a user access
token of the App, and checked as [Persons](#persons) describes.

pro learns the calling organization from one place: a verified token for its
own audience. It never takes it from an argument, a header or a repository
owner.

**Where the token comes from.** The organization's principal is a Dex client
acting as itself. muster obtains its token with client_credentials and
`scope=openid audience:server:client_id:pro`. It sends that token as
`Authorization: Bearer` on every request to an MCPServer with
`spec.auth.principalAudience: pro`, and renews it before expiry. That
MCPServer is reached only as its namespace's principal, never by a person.
pro's Dex client lists the principal clients in `trustedPeers`.

**What pro checks:**

- **The signature,** against the keys of `PRO_APP_CALLER_ISSUER` (the
  installation's Dex), read through OIDC discovery. RS256, RS384, RS512,
  ES256 and ES384 are accepted.
- **`iss`** must be that issuer.
- **`aud`** must contain `PRO_APP_CALLER_AUDIENCE`, pro's own Dex client
  (default `pro` in the chart). A token for `devctl` isn't enough.
- **`exp` and `nbf`** must make it current, with 30 seconds of skew.
- **`azp`** must be one of `PRO_APP_CALLER_CLIENTS`, the organization's
  principal clients. Dex adds no organization claim, so this configured
  mapping is what makes the call `PRO_APP_ORGANIZATION`'s.
- **`sub`** must be Dex's subject of that client acting as itself: base64url,
  unpadded, of the protobuf `{user_id: <client>}` without a connector, that
  is the bytes `0x0a, length, client`. So a person who signed in through the
  principal client is refused.

pro returns 401 before any GitHub request if a required claim is missing,
the principal is unknown, a person signed in, or the audience is wrong. A
bearer that is neither a signed token nor a person's user access token
(`ghu_…`) is answered 401 too. Every tool call and resource read of a
principal checks the verified organization again. The caller's token stays
in pro.

Over stdio there is no caller to check: the local process is trusted.

**muster's side lands separately.** Forwarding the principal's token to an
MCPServer with `spec.auth.principalAudience` comes in a muster change for
giantswarm/muster#1730. Until it lands, nothing can call App mode over HTTP:
pro has no other way to verify the organization, and it doesn't fall back to
trusting the network.

## Persons

The same process serves a person next to the organization's principal. A
person reaches pro through muster with their grant of pro's GitHub App, and
needs no Dex token for pro.

**The bearer.** A person's request carries their user access token of the
App (`ghu_…`) as `Authorization: Bearer`. muster holds that grant for the
person and refreshes it.

**What pro checks.** Before it uses the token, pro asks GitHub whose it is
(`GET /user`) and which installations it reaches (`GET /user/installations`).
GitHub lists only the issuing App's installations for a user access token,
so they must all be pro's own App's: the App of `PRO_APP_ID`. pro reads its
slug from `GET /app` with the App's JWT, once.
A token of another App, an OAuth App or a personal access token is answered
401. A verified token is believed for five minutes.

pro reads the slug at the first person's request, never at startup, so a
GitHub outage doesn't stop the pod or the principal's calls. While the slug
is unknown, a person's request is answered 500 with the reason, before their
token goes anywhere, and pro tries `GET /app` again after a minute.
`GITHUB_APP_SLUG` stands in for it while `GET /app` fails. If it names
another App than the key's, pro refuses every person and logs why.

**How pro acts.** With the person's own token: GitHub sees the person acting
through the App, and decides what they may read and write. pro never serves
a person's request with an installation token or the board token. Each
person gets a lane of their own, keyed by their GitHub user ID. It has the
same pacing, refusals and conditional cache as an installation's lane, at
`PRO_REST_POINTS_PER_MINUTE` and `PRO_GRAPHQL_POINTS_PER_MINUTE`, and spends
the person's own rate budget. Its cache holds up to an eighth of
`PRO_CACHE_MB`. No cached answer is shared between persons, or between a
person and the App. A person's lane and caches are dropped after 30 minutes
without a request.

**What a person gets.** The same tools, resources and answers as the
principal, including `_meta.nextPollMs` and `_meta.github` from their own
lane:

- **Writes.** `PRO_WRITES` governs the App's installation only. A person's
  writes go with their grant: GitHub allows or refuses each one, as in
  bearer-only mode.
- **The organization.** A person's request isn't checked against
  `PRO_APP_ORGANIZATION`, which names the principal's organization.
- **Repository issue boards.** A board without `repositories` reads the
  repositories the person reaches in the App's installation on its owner
  (`GET /user/installations/{id}/repositories`).
  See [Repository issue boards](extra-boards.md#repository-issue-boards).
- **Claims.** A person reads claims as the principal does.
  [`claim_issue` and `unclaim_issue`](#claims) refuse a person's request
  before any GitHub request.
- **A board owned by a user account.** No App can read one, a person's grant
  through it included. A person's read of the board token's board goes to
  GitHub with their own token, and GitHub refuses it.

**Discovery.** With `OAUTH_ISSUER_URL`, pro serves RFC 9728 protected
resource metadata at `/.well-known/oauth-protected-resource[/mcp]`, naming
`https://github.com/login/oauth` as the authorization server, as bearer-only
mode does. Its 401 challenges point at it. Without `OAUTH_ISSUER_URL`, pro
serves none, and its 401 challenges are as before.

Over stdio there are no persons.

## Tools

For Projects V2 boards, pro serves every tool in App mode with the usual names and arguments.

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
- **The writes** stay listed with their write annotations, so a caller can
  tell them from the reads. While `PRO_WRITES` is unset they
  refuse to run for the principal, before any GitHub call. The lane refuses writes too
  ([github-lane.md](github-lane.md#while-writes-are-off)). A person's
  writes go with their own grant.

A repository issue board serves `list_issues`, `get_issue_details`,
`get_board_schema`, its schema resource and `update_issue_field` for Status.
It reads issue pages through conditional REST requests. Status comes from
mapped labels or the repository issue's own status. Repository issue boards
have been tested against the fake GitHub only. Validation with an installation
token is pending. See [Repository issue boards](extra-boards.md#repository-issue-boards).

A read answers `structuredContent` (the same JSON as its text) and `_meta`:

- `nextPollMs`: when to poll this read again. A caller that polls the
  read paces by it.
- `github`: `{rest, graphql}`, the points this call cost.

A call names its priority class in `_meta["giantswarm.io/priority"]`:
`merge`, `write`, `continuing` (the default for reads), `starting` or
`metrics`.

### `list_issues` entries

Every field a muster Workflow reads is always present:

| Field | |
|---|---|
| `issue` | The issue's URL, which `get_issue_details`, `update_issue_field` and the claim tools take as `issueUrl` |
| `itemId` (and `id`) | The board item's node ID, or the issue's node ID on a repository issue board |
| `title`, `number`, `url`, `repo` | |
| `state`, `closed` | `OPEN` or `CLOSED`; `closed` as a boolean |
| `status` | The board's Status option, `''` when unset |
| `priority` | `{name, index}`: the board's Priority option and its position among the options (0 first); unset is `{name: '', index: <option count>}` |
| `assignee` | The first assignee's login, `''` when none |
| `createdAt`, `updatedAt` | `updatedAt` is the later of the issue's and its board item's update, so a moved Status changes it too |
| `fields` | The item's single-select, iteration, date, text and number values |
| `claim` | The winning claim, or `null` ([Claims](#claims)) |
| `closedAt`, `assignees`, `labels`, `openBlockedBy`, `openBlocking` | Only when set. The last two are counts. |

On a repository issue board, `fields` is `{}`, `priority` is
`{name: '', index: 0}`, and `updatedAt` comes from the issue itself.

Next to `issues` come `count`, `hidden` (items whose content the App can't
read), `truncated` and `nextCursor`.

### `get_issue_details`

| Field | |
|---|---|
| `issue`, `itemId`, `board`, `number`, `title`, `body`, `url`, `repo`, `author` | |
| `state`, `closed`, `closedAt` | |
| `closedByApp` | Closed by the workspace App: a workflow's doing, not a person's |
| `status`, `priority`, `fields` | From its item on `board` (on a repository issue board, the same values as `list_issues`). `''`, the unset priority and `{}` when it isn't on the board |
| `assignee`, `assignees`, `labels` | |
| `createdAt`, `updatedAt` | `updatedAt` as in `list_issues` |
| `parent` | `{issue, assignee}` of the parent issue, or `null`, also when the App can't read it |
| `openBlockedBy` | The open issues that block it: a list of `{issue, title}`, without those the App can't read |
| `claim` | The winning claim, or `null` |

## Claims

A claim is a marker comment that a GitHub App writes on the issue. It says
which installation executes the issue:

```
<!-- pro-claim {"installation":12345678,"organization":"org-a","runner":"r1","host":"h1"} -->
```

- **Who counts.** The workspace App's own markers always count. A foreign
  marker must come from a bot attributed to a GitHub App or with a login
  ending in `[bot]`. GitHub Actions markers are ignored. Set
  `PRO_CLAIM_APP_SLUGS` to accept foreign claims only from the listed Apps,
  for example `org-a-app,org-b-app`. An empty list accepts only the workspace
  App. Use the same list of participating Apps across workspaces sharing issues.
- **Who wins.** When several claims stand, the lowest comment ID wins.
- **What a read answers.** `{ours, installation, organization, runner, host,
  by, commentId, commentUrl, createdAt, claims}`:
  - `ours` is true when the workspace App wrote the winning claim.
  - `claims` counts the standing claims.
- **Claim an issue.** `claim_issue` takes a required `issueUrl` (an issue URL
  or `owner/repo#number`) and optional `runner` and `host` strings. It returns
  `{won, claim}`, with `won` true when the workspace App owns the winner.
  If a claim already stands, the tool skips the post. Otherwise it posts a
  marker with the repository owner's installation ID and `PRO_APP_ORGANIZATION`.
  It reads the listing up to three times to find that marker before deciding
  who won. If the marker stays invisible, the tool returns a retryable error
  with the posted comment ID. If an earlier marker from the same workspace wins,
  the call withdraws its redundant post. Before reporting a foreign winner, it
  deletes all its own visible markers, including leftovers from earlier calls.
  A failed deletion reports the comment ID so the caller can retry `claim_issue`.
- **Withdraw a claim.** `unclaim_issue` takes the same required `issueUrl`.
  It deletes every claim comment written by the workspace App and returns
  `{removed, claim}`. `removed` counts the deletions and `claim` is the
  remaining winner, or `null`. A repeat can return zero deletions.

Both tools are listed in every mode. Running them requires App mode, an
organization's principal as the caller, `PRO_WRITES=true` and an installation
on the repository owner. Both return the same JSON in the text response and
in `structuredContent`.

**Not for persons.** A marker written with a person's grant is that
person's comment, attributed to the App. Counting it would let anyone who has
authorized the App and may comment on an issue where the App is installed
write a claim that reads as the workspace's own. A claim would no longer say
which installation executes the issue. So only App bots' markers count, and
pro refuses to write one for a person.

## A board owned by a user account

No GitHub App can read a Projects board owned by a user account. Apps get a
permission for organization boards only, and GitHub refuses an installation
token on `/users/{user}/projectsV2/…`. App mode can read one such board with a
personal access token instead: the **board token**. Every other read stays the
App's: the issues, their comments and claims, parents, blockers and pull
requests.

**Configuration.** Both variables, or neither:

| Variable | Meaning |
|---|---|
| `PRO_BOARD_TOKEN_BOARD` | The board, as `users/<user>/projects/<number>` (or its `https://github.com/` URL). It must also be a Projects entry of `PRO_EXTRA_BOARDS`, with the same owner and number and the board's node ID. |
| `PRO_BOARD_TOKEN_FILE` | The token's file, mounted from a Secret in pro's namespace. It is read again for every request, so a rotated token needs no restart. |

In the chart, set `app.boardToken.board`. The token comes from the Secret
`app.boardToken.secret.name` (default `pro-board-token`), key
`app.boardToken.secret.key` (default `token`), mounted into pro's container
only. Add the board to `PRO_EXTRA_BOARDS` through `env`.

pro refuses to start when:

- the board belongs to an organization, or the setting names more than one
  board;
- the board isn't exactly one entry of `PRO_EXTRA_BOARDS`, or its node ID
  differs from GitHub's;
- the token isn't a classic personal access token (`ghp_…`) whose scopes are
  exactly `repo` and `read:project`. A fine-grained token can't read a user's
  board;
- the App isn't installed on the board's owner, or `PRO_APP_REPOSITORIES` names
  no repository on it.

**The risk.** A token with only `read:project` sees the board's items without
their content: no title, no URL, no repository. So the board token needs
`repo` too, and `repo` is full read and write access to every private
repository its person can reach. Whoever reads the Secret holds that access.
Use a dedicated token for this alone, keep the Secret in pro's namespace, and
revoke the token when the board isn't needed any more.

**How pro narrows it.** The token goes through a lane of its own, never
through the lane endpoint devctl uses:

- **Only the board.** It sends only `GET` requests for the board's project,
  fields and items, including one item by ID. GitHub's page links name the
  board under `/user/<owner ID>/projectsV2/<number>`; that form is allowed
  once the start check has read the owner's ID. Any other method, path or
  query parameter is refused before it reaches GitHub, and logged without
  the token. No GraphQL request uses it.
- **Exactly its scopes.** Every answer's `X-OAuth-Scopes` must name exactly
  `repo` and `read:project`, in any order. Otherwise the read fails. GitHub
  sends no `X-OAuth-Scopes` with a `304`, so a cached answer is revalidated
  only within five minutes of the last check. After that the lane reads it
  anew, for its scopes.
- **Only the App's repositories.** An item stays only when its repository is
  one the App's installation on the board's owner can read
  (`GET /installation/repositories`, read for every call). Every board query
  asks GitHub for those repositories only (`repo:a,b`), so a page's size and
  cost say nothing about other items. Draft issues and any item from another
  repository are also dropped before anything is cached, logged, counted or
  answered. The board can hold issues of other private repositories, and
  those never leave pro. A repository removed from the installation drops
  out on the next call.
- **No redirects.** The token's lane follows none: a redirect is an error.
- **No quiet gaps.** An item without its content, such as a redacted one, is
  an error, not an empty board. So is a spent rate budget: GitHub's refusal
  pauses the token's lane, and reads fail until the reset.
- **Never shown.** The token never appears in logs, errors, tool output or a
  cache key.

On that board, pro serves `list_issues`, `get_issue_details`,
`get_board_schema` and its schema resource. Other board tools and its
overview resource are refused. The board token's reads keep the lane's
conditional requests and pacing, at `PRO_REST_POINTS_PER_MINUTE`. They spend
the person's own rate budget, not the App's.

A personal setup needs no organization: its repositories stay on the user
account, and the App is installed there on named repositories only. Without
a board token, a [repository issue board](extra-boards.md#repository-issue-boards)
reads their labels or issue statuses as the board.
