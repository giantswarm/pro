# The forge lane

In App mode ([app-mode.md](app-mode.md)), pro acts on GitHub as one
organization's GitHub App. `devctl serve` acts as the same App for pull
requests, CI verdicts and releases. GitHub budgets each App installation on
its own:

- **The REST primary limit** is 5,000 requests an hour, more for large
  organizations. A `304 Not Modified` answer costs none of it.
- **The GraphQL primary limit** is a separate budget of points.
- **The secondary limits** are 900 points a minute for REST and 2,000 for
  GraphQL. GitHub doesn't report them, and a `304` probably counts against
  them.

GitHub asks integrations to send one client's requests serially, never
concurrently. So every request either server makes for an installation goes
through one **lane**: a serial queue with pacing, a conditional cache and the
installation's token. This document is the contract between pro and
`devctl serve` for sharing it.

## Decisions

### One forge deployment per organization, in a namespace of its own

- Each organization's forge runs in its own namespace, `forge-<org>`, never
  in the organization's own namespace:
  - The organization's Helm ServiceAccount reads every Secret in the
    organization's namespace, so the App key can't live there.
  - In `forge-<org>`, the key Secret is mounted only by pro's container.
  - The namespace holds the organization's key, its lanes, its network
    policy and its RBAC, apart from every other organization's.
- So an installation of the agent platform (gazelle, for example) runs one
  forge deployment per organization, not one forge server for all of them.
- A shared `forge` namespace with one deployment per organization was
  rejected. It would put every organization's key in one namespace, behind
  one RBAC boundary.
- **Network policy:**
  - Ingress comes from muster only, to the MCP ports of pro and devctl.
  - The lane endpoint is loopback and needs no ingress at all.
  - Egress goes to GitHub's API and to the callers' OIDC issuer.

### Two processes, one pod, pro owns the lanes

- pro (Node) and `devctl serve` (Go) stay two processes. They run as two
  containers of the organization's forge pod. muster sees them as two MCP
  servers, `pro` and `devctl`.
- pro owns every lane of the organization's App, one per installation.
  devctl owns none. It sends its GitHub requests to pro's lane endpoint, a
  plain HTTP stand-in for `https://api.github.com` that listens on loopback
  only (`PRO_FORGE_LANE_ADDRESS`, for example `127.0.0.1:8081`).
- devctl's GitHub clients change only their base URL: REST at
  `http://127.0.0.1:8081/`, GraphQL at `http://127.0.0.1:8081/graphql`.
- Rejected alternatives:
  - **A split budget,** with each process holding the key and its own queue.
    That makes two queues and two caches for one installation, against
    GitHub's advice to send requests serially. Each process would also have
    to hold the key.
  - **A third lane process.** pro needs the lane for its own reads anyway,
    so a separate process adds a component without adding a guarantee.
  - **devctl owning the lane.** That would work too. pro owns it because
    spike S6's lane already exists in pro, and moving it gains nothing.
  - **One process.** That would mean porting pro's board handling to Go or
    devctl's verdict engine to Node.

### The token never leaves pro

- pro mounts the App's private key from the organization's Secret. Only pro's
  container mounts it, and devctl's container has no volume for it.
- pro signs an App JWT and mints installation tokens itself. It caches each
  token until five minutes before it expires, and two requests never mint
  for the same installation at once.
- With writes off (`PRO_FORGE_WRITES` unset, as in phase 1), a token is
  minted with `read` on every permission the installation grants. So even
  the token itself can't write.
- The lane drops every incoming `Authorization`, `Cookie` and `Host` header,
  and sets `Authorization: Bearer <installation token>` on the request it
  sends upstream.
- devctl sends no GitHub credential. It never receives a token, because no
  answer of the lane carries one.
- The lane refuses the paths that mint, list or revoke credentials
  (`/app`, `/app/*`, `/installation/*`, `/applications/*`, `/authorizations`),
  whatever the method.
- Only processes in the pod can reach the loopback address, and the pod holds
  pro and devctl alone. So the lane endpoint takes no credential of its own.

### The calling organization comes only from a verified token

- pro and devctl each learn the calling organization from one place: a token
  for their own audience, verified on every MCP request.
- It never comes from an argument, a header such as `X-Forge-Owner`, or a
  repository owner. [app-mode.md](app-mode.md#callers) has the claims.
- The token is the organization's principal client's own, from the
  installation's Dex:
  - `aud` contains the forge server's own Dex client: `forge-pro` or
    `forge-devctl`.
  - `azp` is one of the organization's principal clients. Configuration maps
    it to the organization, because Dex adds no organization claim.
  - `sub` is Dex's subject of that client acting as itself.
- Each server refuses a call whose verified organization isn't its App's,
  before any GitHub request. A token for pro's audience doesn't work at
  devctl, and the other way round.
- The pod holds one organization's App, so the lane endpoint serves only that
  App. `X-Forge-Owner` and a path's account choose among that App's
  installations, never another App.

### Which lane a request takes

- A REST request takes the lane of the account in its path:
  `/repos/{owner}/…`, `/orgs/{org}/…` or `/users/{user}/…`.
- A GraphQL request, or a REST path without an account, names the account in
  `X-Forge-Owner`. Without that header the lane answers `400`.
- pro looks up the App's installation on that account with the App JWT and
  caches the answer.
- An account without an installation of the App gets the home installation's
  lane (`PRO_APP_OWNER`), for reads only. Any installation token can read
  public repositories, and GitHub answers `404` for anything private. A
  write there is refused with `403`. Writing to other accounts' public repos
  is phase 2's case, and it doesn't go through the App.

### Priority classes

A request names its class in `X-Forge-Priority`. pro's own tool calls take
theirs from the MCP request's `_meta["giantswarm.io/priority"]`.

| Class | For | Default for |
|---|---|---|
| `merge` | merges and repairs | |
| `write` | every other write | requests that aren't reads |
| `continuing` | observations of runs that hold a lease | GET, HEAD, GraphQL queries |
| `starting` | observations of runs that wait to start, and trigger sources | |
| `metrics` | metrics and reports | |

- The lane sends the oldest request of the highest waiting class whose
  budget allows it now.
- Under saturation, lower classes wait first and are refused first.

### Pacing

- REST and GraphQL are paced and accounted apart:
  - **REST:** `PRO_FORGE_REST_POINTS_PER_MINUTE`, default 600, at most 900.
    A GET or HEAD costs 1 point and any other method 5.
  - **GraphQL:** `PRO_FORGE_GRAPHQL_POINTS_PER_MINUTE`, default 1,000, at most
    2,000. A query costs 1 point and a mutation 5.
- Consecutive requests of one kind are spaced by
  `cost × 60,000 / pointsPerMinute` ms. Writes are also at least one second
  apart.
- Pacing doesn't burst. A restarted lane starts paced, so it can't exceed
  the share in the minute after a restart.
- One request is in flight per lane at a time. That caps a lane at about
  `60,000 / latency` requests a minute, below the share when GitHub is slow.
- Every request is charged, a `304` included. Whether GitHub counts a `304`
  against the secondary limit is unmeasured, so the lane assumes it does.
- Each answer's `x-ratelimit-resource`, `x-ratelimit-remaining` and
  `x-ratelimit-reset` update that resource's primary budget.
- When the remaining primary budget falls below 10% of the limit, the lane
  refuses `starting` and `metrics` until the reset. That keeps the rest for
  merges, writes and running work.

### Conditional cache

- Each lane has its own bounded LRU cache of GET answers, keyed by URL and
  `Accept`. An entry holds the status, body, `ETag`, `Last-Modified` and
  `Link`.
- A cached request goes upstream with `If-None-Match` (or
  `If-Modified-Since`). On a `304`, the lane answers with the cached `200`
  and `X-Forge-Cache: hit`.
- A caller that sent its own `If-None-Match`, matching the current ETag, gets
  the `304`.
- GraphQL is a POST and isn't cached. GitHub has no conditional GraphQL
  requests.
- No cache entry, token or queue is shared between lanes. So two
  installations never share one, and two organizations, each with its own
  pod and App, never do.

### Saturation

- **Not queued at all.** A request waits for its lane at most
  `X-Forge-Max-Wait-Ms` (default 20,000). The lane first estimates the wait
  from the points queued ahead of it, at its class or higher. When that
  estimate exceeds the request's limit, the lane refuses the request at
  once, before any GitHub call. It answers:
  - `429` with `Retry-After`;
  - `X-Forge-Lane-Refused: saturated` and `X-Forge-Retry-After-Ms`;
  - a JSON body `{"message", "retryAfterMs"}`.
- **Waited too long.** A request that has waited past its limit is dropped
  with the same answer.
- **GitHub pushed back.** A `403` or `429` that names a rate limit pauses the
  whole lane:
  - for `Retry-After` and at least 60 seconds;
  - until `x-ratelimit-reset` when the remaining budget is 0.

  While the lane is paused, it refuses every request with
  `429 X-Forge-Lane-Refused: paused`. GitHub's own answer that caused the
  pause is passed to its caller unchanged.
- **Primary reserve.** Below the reserve, `starting` and `metrics` get
  `429 X-Forge-Lane-Refused: reserve`.
- **Observations.** A read that a trigger or observation polls answers
  `_meta.nextPollMs`, so muster spaces its polls instead of filling the queue:

  ```
  nextPollMs = max(10,000, 60,000 × roundPoints / (0.8 × pointsPerMinute), pause left)
  ```

  - `roundPoints` is the points one poll of every observation active on the
    lane costs.
  - An observation is active when it was polled in the last 15 minutes.
  - The 0.8 keeps a fifth of the pace for merges, writes and one-off reads.

  devctl's `pr_wait` with a zero timeout answers `nextPollMs` by the same
  rule. After each evaluation, it reports what the evaluation cost:
  `GET /_forge/lane?owner=<account>&observation=<key>&restPoints=<n>&graphqlPoints=<n>`.
  The answer holds `nextPollMs`, which devctl passes on, and the lane's
  numbers: `{installation, restPointsPerMinute, graphqlPointsPerMinute,
  roundPoints, observations, pausedForMs, queued, writes, stats}`.

### Writes in phase 1

With `PRO_FORGE_WRITES` unset, phase 1 makes no write, behind three locks:

1. The lane refuses every method other than GET and HEAD, and every GraphQL
   document holding a mutation. It answers
   `403 X-Forge-Lane-Refused: writes-off`.
2. pro's write tools stay listed with their write annotations, so muster can
   hold and record them, but they refuse to run.
3. The installation token can only read.

### A second replica

- Phase 1 runs one replica per organization, with strategy `Recreate`. So
  exactly one process holds each lane, even during a rollout.
- A restart empties the cache. The first poll of each observation after a
  restart costs primary budget once.
- **Not built:** when a second replica is needed, each installation's lane
  goes to one holder through a Kubernetes Lease, `pro-lane-<installation>`.
  A replica that doesn't hold the Lease forwards that installation's
  requests to the holder. It forwards through an in-cluster lane endpoint
  that checks the forwarding pod's ServiceAccount token. A non-holder never
  mints a token or sends to GitHub. If it can't reach the holder, it answers
  `429 X-Forge-Lane-Refused: no-holder` with a retry. Splitting the pace
  between replicas was rejected: it would bring back two queues and two
  caches for one installation.

## The lane endpoint, for devctl

| | |
|---|---|
| Address | `PRO_FORGE_LANE_ADDRESS` on loopback; no endpoint without it |
| Paths | GitHub's REST paths and `/graphql`, as on `https://api.github.com` |
| Request headers kept | `Accept`, `Content-Type`, `X-GitHub-Api-Version`, `If-None-Match`, `If-Modified-Since` |
| Request headers of the lane | `X-Forge-Owner`, `X-Forge-Priority`, `X-Forge-Max-Wait-Ms` |
| Answer | GitHub's status, body and its `Content-Type`, `ETag`, `Last-Modified`, `Link`, `Retry-After`, `X-RateLimit-*` and `X-GitHub-Request-Id` headers. `Link` is rewritten to the lane's address. Plus `X-Forge-Cache: hit` or `miss`. |
| Refusals by the lane | `X-Forge-Lane-Refused: saturated`, `paused`, `reserve` (429); `writes-off`, `forbidden-path`, `not-installed` (403); `no-owner` (400); `upstream` (502), with a JSON `{"message"}` that go-github reads |
| Lane state | `GET /_forge/lane?owner=<account>`, with `&observation=<key>&restPoints=<n>&graphqlPoints=<n>` to record one poll |
