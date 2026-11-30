# App mode

In App mode, unattended runs read boards and issues as the installation's
workspace GitHub App. Calls that use the same GitHub App installation share
its API budget.

pro runs once per platform installation in its own namespace. Its copy of
the workspace App key lives only in a Secret there. Only pro mounts it.
`devctl serve` runs in the same pod and sends its GitHub requests through
pro's lanes. [GitHub lane](github-lane.md) describes their shared API.

## Configuration

App mode is on when `PRO_APP_ID` is set. The server refuses to start in App
mode when `GITHUB_API_TOKEN`, `GITHUB_OAUTH_CLIENT_ID` or `OAUTH_BEARER_ONLY`
is set too, so no person's token is ever within reach.

| Variable | Required | Meaning |
|---|---|---|
| `PRO_APP_ID` | yes | The App's ID or client ID |
| `PRO_APP_PRIVATE_KEY_FILE` | yes | The App's private key, a PEM file mounted from the Secret in pro's namespace. It is read again at each token mint, so a rotated key needs no restart. |
| `PRO_APP_OWNER` | yes | The home account: the organization or user the App and the boards live on |
| `PRO_APP_ORGANIZATION` | yes | The organization identified by the configured principal clients |
| `PRO_CLAIM_APP_SLUGS` | no | Comma-separated App slugs whose claims this workspace accepts. See [Claims](#claims). |
| `PRO_APP_CALLER_ISSUER` | over HTTP | The installation's Dex, which issues the callers' tokens ([Callers](#callers)) |
| `PRO_APP_CALLER_AUDIENCE` | over HTTP | pro's own Dex client (chart default `pro`) |
| `PRO_APP_CALLER_CLIENTS` | over HTTP | The organization's principal clients at Dex, comma-separated, e.g. `org-a-principal`: they map a token to `PRO_APP_ORGANIZATION` |
| `GITHUB_API_URL` | no | GitHub's REST API root, default `https://api.github.com` |
| `PRO_REST_POINTS_PER_MINUTE` | no | The REST pace, default 600, at most 900 |
| `PRO_GRAPHQL_POINTS_PER_MINUTE` | no | The GraphQL pace, default 1,000, at most 2,000 |
| `PRO_CACHE_MB` | no | Each lane's conditional cache, default 64 |
| `PRO_LANE_ADDRESS` | no | The loopback lane endpoint for devctl, for example `127.0.0.1:8081` |
| `PRO_WRITES` | no | `true` lets writes through. Unset, every write is refused. |

In the chart, set `PRO_CLAIM_APP_SLUGS` through `env`.
`app.enabled: true` configures the workspace App from `app.*` and runs one
replica with strategy `Recreate`. It mounts the key Secret into pro's
container only. `extraContainers` adds `devctl serve`, and
`service.extraPorts` exposes its MCP port.

## Network policies

With `app.enabled: true`, the chart installs a Kubernetes NetworkPolicy for
ingress and a CiliumNetworkPolicy for egress. Both select this release's pods.
The Cilium policy requires the Cilium CRD and its DNS proxy. Set
`networkPolicy.enabled: false` when the installation supplies its own policies.
With App mode off (the chart default), the chart creates no network policies.
Existing cluster and namespace policies continue to govern pro's traffic.

| Source | Destination | Allowed traffic |
| --- | --- | --- |
| muster | pro | TCP to `service.port` (default 8080) |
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
| Issues: write | Status updates and posting and withdrawing claims, when `PRO_WRITES=true` |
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
the principal is unknown, a person signed in, or the audience is wrong.
Every tool call and resource read checks the verified organization again.
The caller's token stays in pro.

Over stdio there is no caller to check: the local process is trusted.

**muster's side lands separately.** Forwarding the principal's token to an
MCPServer with `spec.auth.principalAudience` comes in a muster change for
giantswarm/muster#1730. Until it lands, runs can't call App mode over HTTP:
pro has no other way to verify the organization, and it doesn't fall back to
trusting the network.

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
- **The writes** stay listed with their write annotations, so muster's dry
  run can hold and record them. While `PRO_WRITES` is unset they
  refuse to run, before any GitHub call. The lane refuses writes too
  ([github-lane.md](github-lane.md#while-writes-are-off)).

A repository issue board serves `list_issues`, `get_issue_details`,
`get_board_schema`, its schema resource and `update_issue_field` for Status.
It reads issue pages through conditional REST requests. Status comes from
mapped labels or the repository issue's own status. Repository issue boards
have been tested against the fake GitHub only. Validation with an installation
token is pending. See [Repository issue boards](extra-boards.md#repository-issue-boards).

A read answers `structuredContent` (the same JSON as its text) and `_meta`:

- `nextPollMs`: when to poll this read again. muster's triggers and
  observations pace by it.
- `github`: `{rest, graphql}`, the points this call cost.

A call names its priority class in `_meta["giantswarm.io/priority"]`:
`merge`, `write`, `continuing` (the default for reads), `starting` or
`metrics`.

### `list_issues` entries

Every field a run reads is always present:

| Field | |
|---|---|
| `issue` | The issue's URL: a trigger's key and subject, which `get_issue_details`, `update_issue_field` and the claim tools take as `issueUrl` |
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
| `closedByApp` | Closed by the workspace App: a run's doing, not a person's |
| `status`, `priority`, `fields` | From its item on `board` (on a repository issue board, the same values as `list_issues`). `''`, the unset priority and `{}` when it isn't on the board |
| `assignee`, `assignees`, `labels` | |
| `createdAt`, `updatedAt` | `updatedAt` as in `list_issues` |
| `parent` | `{issue, assignee}` of the parent issue, or `null` |
| `openBlockedBy` | The open issues that block it: a list of `{issue, title}` |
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

Both tools are listed in every mode. Running them requires App mode,
`PRO_WRITES=true` and an installation on the repository owner. Both return
the same JSON in the text response and in `structuredContent`.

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
import { AppMode, appModeConfigFromEnv } from "./src/lib/github-app/app-mode.js";
const appMode = new AppMode(appModeConfigFromEnv(process.env));
const r = await appMode.credential().send({ url: `${appMode.apiUrl}/users/${appMode.homeOwner}/projectsV2?per_page=1` });
console.log(r.status, r.body.toString().slice(0, 300));'
```

A `200` means App mode can serve the person's board. A `403` or `404` means
it can't.

A personal setup needs no organization either way. Its repositories stay on
the user account, the App is installed there on named repositories only, and
the board is those repositories' issues rather than a Projects board: a
[repository issue board](extra-boards.md#repository-issue-boards) reads their
labels or issue statuses through the App's repository access.

**Answer:** not yet run against GitHub. It needs a test App installed on a
user account.
