# Giant Swarm Portfolio Roadmap Organizer (PRO)

An MCP server for managing Giant Swarm's project boards on GitHub Projects V2.

## Overview

PRO exposes Giant Swarm project boards to AI assistants via the [Model Context Protocol](https://modelcontextprotocol.io/). It supports multiple boards:

- **Roadmap Board** ([#273](https://github.com/orgs/giantswarm/projects/273)) -- Company quarterly goals (rocks), team/SIG/WG issues
- **Customer Board** ([#345](https://github.com/orgs/giantswarm/projects/345)) -- Customer-related activities and requests from private customer repositories

The server provides tools for listing, filtering, creating, and updating issues on either board, along with per-board schema resources that describe the available fields and their valid values. Field filtering is generic -- the LLM reads the board's schema resource to discover available fields, then passes arbitrary field name/value pairs as filters.

## Requirements

- Node.js 20+
- GitHub Personal Access Token with `project:write` and `repo:write` scopes

## Installation

```bash
git clone https://github.com/giantswarm/pro.git
cd pro
npm install
```

To make the `pro` command available globally (required for the MCP client config and self-update), install it into your user path -- no `sudo` needed:

**Option A: Using nvm or fnm (recommended)**

If you manage Node.js with [nvm](https://github.com/nvm-sh/nvm) or [fnm](https://github.com/Schniz/fnm), npm's global prefix is already in your home directory:

```bash
npm install -g .
```

**Option B: Configure npm's global prefix**

Without a version manager, npm's default global prefix is a system path. Redirect it to a user-local directory:

```bash
npm config set prefix ~/.local
```

Make sure `~/.local/bin` is in your `PATH` (add to `~/.bashrc` or `~/.zshrc`):

```bash
export PATH="$HOME/.local/bin:$PATH"
```

Then install:

```bash
npm install -g .
```

**Option C: Use the full path in MCP config**

If you prefer not to install globally, point your MCP client config directly at the checkout:

```json
{
  "mcpServers": {
    "giantswarm-pro": {
      "command": "node",
      "args": ["/path/to/pro/bin/index.js"],
      "env": {
        "GITHUB_API_TOKEN": "your-github-token"
      }
    }
  }
}
```

Note: this skips the global binary, so `pro --self-update` won't be available.

## Configuration

### HTTP transport authentication

With `--transport=streamable-http` the server picks one of four modes:

| Mode | Configuration | Who holds the GitHub credential |
| --- | --- | --- |
| Env token | `GITHUB_API_TOKEN` only | the server (one identity for every caller) |
| OAuth 2.1 | `GITHUB_OAUTH_CLIENT_ID` + `GITHUB_OAUTH_CLIENT_SECRET` (+ `OAUTH_ISSUER_URL`) | this server, acting as authorization server in front of GitHub; each caller signs in through it |
| Bearer-only | `OAUTH_BEARER_ONLY=true` (+ `OAUTH_ISSUER_URL`) | the caller: every `/mcp` request carries a GitHub token as bearer, verified via the GitHub API and used for that request. No `/authorize`, `/token`, `/register`; `/.well-known/oauth-protected-resource[/mcp]` names `https://github.com/login/oauth` as the authorization server. Made for an MCP aggregator such as muster that holds the person's GitHub grant itself. |
| App | `PRO_APP_ID` and the App's key, `PRO_APP_CALLER_*` (+ `GITHUB_APP_SLUG`, `OAUTH_ISSUER_URL`) | the GitHub App, for two callers chosen by the bearer of each request: an organization's principal (a Dex token for pro's audience) acts as the App's installation; a person (their user access token of the App, `ghu_…`) acts with that token through the App. See [App mode](docs/app-mode.md). |

In the OAuth and bearer-only modes, and for a person in App mode, GitHub
calls run as the caller, so board changes are attributed to the person.
Scoped tokens (classic OAuth, classic PAT) must cover `repo`, `project` and
`read:org` (a wider scope counts: `admin:org` or `write:org` for
`read:org`); GitHub App user-to-server tokens and fine-grained PATs have no
scopes -- GitHub reports an empty scope list for them -- and are accepted as
they are, GitHub enforcing their permissions on each call.

### Environment Variables

- `GITHUB_API_TOKEN` (required for stdio and the env-token HTTP mode): GitHub PAT with `project:write` and `repo:write` scopes.
- `OAUTH_BEARER_ONLY` (optional, HTTP transport): `true` selects the bearer-only mode described above.
- `GITHUB_APP_SLUG` (optional, bearer-only and App mode): the slug of the GitHub App whose user access tokens alone are accepted (`giantswarm-pro`, pro's own App, installed on every repository of the organization). Every write is then the person's own, capped by that App's permissions on the repository at hand; a token of another App, an OAuth App or a PAT is answered 401. In App mode pro reads the slug from `GET /app`; this must match it, and stands in while that read fails.
- `HTTP_PORT` (optional): Port for HTTP transport (default: 8080).
- `PRO_EXTRA_BOARDS` (optional): JSON object of further boards to serve next to the built-in ones; see [Extra boards](docs/extra-boards.md).
- Set `PRO_APP_ID` to enable App mode: pro reaches GitHub through the installation's workspace GitHub App, as its installation for an organization's principal and with their own user access token for a person. See [App mode](docs/app-mode.md) and [The GitHub lane](docs/github-lane.md).
- `PRO_VERSION` (set by the Helm chart): the version the server reports in its startup log and MCP `serverInfo`, the image tag the chart deploys. Unset, the server reports the `package.json` version, which the npm package carries from its release tag; a checkout reports `0.0.0-dev`.

## Transport Modes

The server supports two transport modes, selected via the `--transport` flag:

### stdio (default)

For local AI client integration (Claude Desktop, Cursor, Continue):

```bash
node bin/index.js
# or explicitly:
node bin/index.js --transport=stdio
```

### Streamable HTTP

For remote deployment (Kubernetes, Docker):

```bash
node bin/index.js --transport=streamable-http
```

This starts an HTTP server on port 8080 (configurable via `HTTP_PORT`) with:
- `POST/GET/DELETE /mcp` -- MCP streamable HTTP endpoint
- `GET /healthz` -- Liveness probe (always 200)
- `GET /readyz` -- Readiness probe (200 when MCP server is connected)

### MCP Client Configuration (stdio)

Add to your MCP client config (e.g., Claude Desktop, Cursor, Continue):

```json
{
  "mcpServers": {
    "giantswarm-pro": {
      "command": "pro",
      "args": [],
      "env": {
        "GITHUB_API_TOKEN": "your-github-token"
      }
    }
  }
}
```

See `mcp-config-example.json` for a template.

**Claude Desktop config locations:**
- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows: `%APPDATA%\Claude\claude_desktop_config.json`

### Kubernetes Deployment

A Helm chart is available for deploying PRO in Kubernetes with the streamable HTTP transport.

**Prerequisites:**

1. Create a namespace:
   ```bash
   kubectl create namespace mcp-pro
   ```

2. Create a secret with your GitHub token (requires `project:write` and `repo:write` scopes):
   ```bash
   kubectl -n mcp-pro create secret generic pro-github-token \
     --from-literal=token=your-github-token
   ```

**Install:**

```bash
helm install pro ./helm/pro -n mcp-pro
```

**Verify:**

```bash
kubectl -n mcp-pro get pods
kubectl -n mcp-pro port-forward svc/pro 8080:8080
curl http://localhost:8080/healthz   # {"status":"ok"}
curl http://localhost:8080/readyz    # {"status":"ready"}
```

The Helm chart configures `--transport=streamable-http` automatically. The deployment includes liveness (`/healthz`) and readiness (`/readyz`) probes, runs as a non-root user, and enforces a read-only root filesystem.

**Key Helm values:**

| Value | Default | Description |
|-------|---------|-------------|
| `image.repository` | `gsoci.azurecr.io/giantswarm/pro` | Container image registry and name |
| `image.tag` | `default .Chart.AppVersion` | Image tag |
| `service.port` | `8080` | Service port |
| `env` | GitHub token from secret | Environment variables for the container |
| `ingress.enabled` | `false` | Enable ingress (disabled by default) |

### Docker

```bash
docker run -d \
  -p 8080:8080 \
  -e GITHUB_API_TOKEN=your-github-token \
  gsoci.azurecr.io/giantswarm/pro:v1.2.15
```

The container defaults to `--transport=streamable-http`.

## Boards

| Board | Project | Description |
|-------|---------|-------------|
| `roadmap` | [#273](https://github.com/orgs/giantswarm/projects/273) | Company quarterly goals, team/SIG/WG issues |
| `customer` | [#345](https://github.com/orgs/giantswarm/projects/345) | Customer activities and requests from private repos |

An installation can add boards of its own, such as a team's or a person's board, with `PRO_EXTRA_BOARDS`: see [Extra boards](docs/extra-boards.md).

The `board` parameter defaults to `"roadmap"` on every board-scoped tool for backward compatibility. Tools that resolve purely by item ID (e.g. `get_issue_details`, `update_issue_labels`) don't take a `board` parameter at all.

## MCP Tools

### Read Tools

- **`get_board_schema`** -- Describe a board's fields for a UI: name, type (`singleSelect`, `iteration`, `date`, `text`, `other`), the options of single-select fields and the iterations of iteration fields. The `{board}://schema` resource as a tool result.
- **`get_item_by_issue`** -- Find the board item of one GitHub issue or pull request of any repository on the board (URL, `owner/repo#N`, or owner/repo/number) without scanning the board; `item: null` with a `reason` when the issue is not on the board, does not resolve, or is no issue.
- **`list_issues`** -- List and filter issues from a project board using generic field filters. Specify `board` to choose the board (`"roadmap"` or `"customer"`). Use `filters` (a field name-to-value map) to filter by any field: single-select options (comma-separated for OR), iteration titles or `@current`/`@next`/`@previous`, date and number comparisons (`">2026-01-01"`, `"1..3"`), exact text; it is the only place for a field filter, and any other top-level argument the tool does not declare is refused with an error naming it, like every other tool's. `exclude` takes the same keys (plus the issue filter names `repository`, `assignee`, `label`, `milestone`, `type`, `parentIssue`, `updated`, `created`, `closed`, `reason`) and leaves matching items out. `milestone`, `type` (issue type) and `parentIssue` filter on those issue attributes. Use `emptyFields` to find items missing specific field values, `nonEmptyFields` for items that have them. Read the board's schema resource first to discover available fields and valid options.
  An item with open dependencies carries their counts as `openBlockedBy` and `openBlocking`. The counts come in a request of their own: an issue whose counts cannot be read just carries none, and when the request fails the list stays and `dependencyCountsError` names why.
  Migration: earlier releases took an unknown top-level string argument as a field filter (so a misspelled argument silently became one). A call like `list_issues(board="roadmap", Team="Honey Badger")` is now `list_issues(board="roadmap", filters={"Team": "Honey Badger"})`; the refusal says so for a capitalized field name. The undeclared `project` alias of `board` is gone as well. Returns at most `limit` items (default 50; `0` for every matching item), reading the board only as far as the limit needs. Next to `count`, the result carries `hidden` (matching items left out because their content could not be read, e.g. issues in private repos the server's GitHub identity cannot access) and `totalCount` (GitHub's count for the server-side query, including unreadable items, draft issues and pull requests); a cut result says so with `truncated: true` and a `nextCursor`, which the next call passes as `cursor` with the same filters to continue.

- **`get_issue_details`** -- Get full details for a specific item: repository metadata, title, body text, comments with timestamps, assignees, labels, dates, all field values, and the issue's relations (`blockedBy`, `blocking`, `relatesTo`: the first 50 of each with their state; `hidden` counts the related issues the caller cannot read, and a list with more than were read says `truncated: true` and its `totalCount`). The relations come in a request of their own: when it fails, the rest of the details stay and `relationsError` names why; a pull request or draft carries neither. Board-independent (queries by item ID).

- **`list_issue_relations`** -- List the issues that block an issue (`blockedBy`), that it blocks (`blocking`) and that it relates to (`relatesTo`), with their state; the first 100 of each (`hidden` counts the related issues the caller cannot read; a list with more than were read says `truncated: true` and its `totalCount`). Takes any issue as `issueUrl` (URL or `owner/repo#N`), on a board or not. Parent/child links stay with `list_sub_issues` and `get_parent_issue`.

- **`list_issue_comments`** -- Fetch comments for multiple board items in a single call. Board-independent (queries by item ID). Resolves each item to its underlying issue and returns comment author/timestamps/body, with an optional `since` cutoff. Each comment includes `createdAt`, plus `updatedAt` when it differs from `createdAt` (i.e. the comment was edited). Bounded response: max 25 `itemIds` per call, newest 20 comments per issue by default (override with `maxPerIssue`), and long comment bodies are truncated with an explicit indicator. Without `since`, "newest" means newest by creation time, and per-issue REST pagination is capped (surfaced via a `truncatedPages` flag if more comments exist); with `since`, "newest" means newest by last-updated time, so a recently-edited older comment isn't dropped in favor of an untouched newer one, and its `updatedAt` shows why. The response's `itemCount` counts result items (including error entries), not comments.

- **`get_server_version`** -- The running server's name, version (the release tag, as in the MCP `serverInfo`) and `isDevBuild`.
- **`get_issue_timeline`** -- Get the compact activity timeline for a board item's underlying issue: label changes, assignments, milestones, renames, cross-references, and close reasons. Board-independent (queries by item ID). Optional `since`/`until`/`eventTypes` filters (applied client-side; malformed `since`/`until` values return an error). When more than 200 events qualify, only the most recent 200 are returned, with a `truncated` flag.
- **`list_status_changes`** -- List the board Status changes of one repository's issues in one call: per change the issue, the board (`board`, or `null` with `projectNumber` for a project pro does not serve), `from` and `to` (the option names GitHub recorded at the time), `actor` and `createdAt`, oldest first, with optional `since`/`until`/`board` filters. A Status change does not bump an issue's `updatedAt`, so this is how to see board movement since a date. Scans the open issues (newest first, at most `maxIssues`, default 300; `0` for all), or with `state: "closed"` the closed issues updated since `since`; `truncated` says more issues exist, `timelineTruncated` names issues with more than 50 Status changes whose older ones in the window were not read. Needs one GraphQL request per 50 issues.

### Write Tools

- **`update_issue_field`** -- Update a single-select, iteration or date field value. Name the item by `itemId` or by the issue as `issueUrl` (URL or `owner/repo#N`); provide human-readable field and option names; the server resolves them to GitHub node IDs. Specify `board` to target the correct board.

- **`create_issue_in_project`** -- Create a new GitHub Issue in a repository and add it to a board. Optionally set initial status, assignees, and labels. Public issues in `giantswarm/roadmap` require `confirmPublicSafe=true`. Labels must already exist in the repository -- non-existent labels are rejected before the issue is created rather than being auto-created. If applying labels fails *after* the issue has already been created and added to the board, the issue is not rolled back -- the response reports `success: true` with a `warning` explaining that labels were not applied.

- **`add_existing_issue`** -- Add an existing GitHub issue to a board by URL or node ID.

- **`add_issue_relation`** / **`remove_issue_relation`** -- Set or remove a relation between two issues of any repository: `issueUrl`, `relation` (`"blocked_by"`: `relatedIssueUrl` blocks `issueUrl`; `"blocking"`: `issueUrl` blocks `relatedIssueUrl`; `"relates_to"`) and `relatedIssueUrl`. A dependency set this way shows on both issues in GitHub, unlike a "Blocked by" line in an issue body.

- **`archive_item`** -- Archive a project item from the active board view.

- **`close_issue`** -- Close the GitHub issue underlying a single project item. Board-independent (queries by item ID). Accepts an optional `stateReason` (`"completed"` or `"not_planned"`, defaults to `"completed"`; any other value returns an error) and an optional `comment` posted before closing. Comments on issues in public repos require `confirmPublicSafe=true`. One item per call -- no bulk close. Closing the issue does not update the board's Status field; unless the board has GitHub's built-in "item closed -> set Status" workflow enabled, pair this with `update_issue_field` if the board Status should reflect the closure.

- **`reopen_issue`** -- Reopen the GitHub issue underlying a single project item. Board-independent (queries by item ID). Accepts an optional `comment` posted before reopening. Comments on issues in public repos require `confirmPublicSafe=true`. One item per call -- no bulk reopen. Reopening the issue does not update the board's Status field; unless the board has GitHub's built-in "item closed -> set Status" workflow enabled, pair this with `update_issue_field` if the board Status should reflect the reopening.

- **`update_issue_labels`** -- Add and/or remove labels on the issue underlying a project item. Board-independent (queries by item ID). At least one of `addLabels`/`removeLabels` is required. Labels being added must already exist in the repository -- non-existent labels are rejected with a clear error instead of being auto-created. `added` and `removed` in the response both reflect effective changes only -- labels not already present pre-call for `added`, labels that were actually present pre-call for `removed` -- rather than echoing the requested sets.

## MCP Resources

Resources are provided per board. Read the schema resource before querying to understand the available fields and their valid option values.

| Resource | Description |
|----------|-------------|
| `roadmap://schema` | Field schema for the Roadmap Board |
| `roadmap://overview` | Stats and status distribution for the Roadmap Board |
| `customer://schema` | Field schema for the Customer Board |
| `customer://overview` | Stats and status distribution for the Customer Board |

## Repository Safety Guidance

- `giantswarm/roadmap` is public. Use it only for sanitized, public-safe issue content.
- `giantswarm/giantswarm` is internal/private. Use it for internal and customer-specific operational details.
- Customer board issues live in private customer repositories (e.g. `giantswarm/<customer>`). The board itself is a public GitHub project, but issue content is only visible to users with repository access.
- The server enforces an explicit confirmation (`confirmPublicSafe=true`) before creating issues in `giantswarm/roadmap`, and before posting a comment via `close_issue`/`reopen_issue` on an issue in any public repository.

## Example Conversations

**Roadmap -- Product Owner Workflow:**
```
You: "Show me all roadmap issues for Team Honey Badger that are missing a function field"
AI:  [Reads roadmap://schema, then uses list_issues with board="roadmap", filters={"Team": "Honey Badger"}, emptyFields=["Function"]]

You: "Set the function for issue PVTI_xxx to 'Security'"
AI:  [Uses update_issue_field with board="roadmap"]
```

**Customer Board -- Account Engineer Workflow:**
```
You: "Show me all customer issues that are blocked"
AI:  [Reads customer://schema, then uses list_issues with board="customer", filters={"Status": "Blocked"}]

You: "What customer issues are assigned to Team Tenet?"
AI:  [Uses list_issues with board="customer", filters={"Team": "Tenet"}]
```

**Cross-board Workflow:**
```
You: "Create a new feature request in the customer repo and add it to the customer board"
AI:  [Uses create_issue_in_project with board="customer"]

You: "Add issue https://github.com/giantswarm/example/issues/42 to the roadmap board"
AI:  [Uses add_existing_issue with board="roadmap"]
```

## Library Usage

The board core is importable as `@giantswarm-io/pro`, independent of the MCP server. Consumers (e.g. the Backstage roadmap backend plugin) get the same board registry, GraphQL queries, and field semantics the MCP server uses.

```bash
npm install @giantswarm-io/pro
# or, before the package is on npm / for unreleased versions:
npm install github:giantswarm/pro#v1.2.53
```

```js
import {
  BOARDS, resolveBoardId,
  listItems, getItemByID, updateItemField,
  listFields, findFieldByName, findMatchingOption,
  listSubIssues, addSubIssue, removeSubIssue, getParentIssue
} from '@giantswarm-io/pro';

const boardId = resolveBoardId('roadmap');

// Reads -- every function accepts an optional per-request token as its last
// argument (falls back to the GITHUB_API_TOKEN environment variable).
const { data } = await listItems({ boardId, filters: { Team: 'Hornet🐝' }, token });
const item = await getItemByID('PVTI_xxx', token);

// Writes -- resolve field and option names to node IDs, then mutate.
const field = await findFieldByName('Status', boardId, token);
const option = findMatchingOption(field.options, 'In Progress ⛏️');
await updateItemField('PVTI_xxx', field.id, { singleSelectOptionId: option.id }, boardId, token);

// Sub-issues (REST) -- targets take explicit owner/repo/issue_number,
// child issues are referenced by their integer ID (use resolveIssueId).
await addSubIssue({ owner: 'giantswarm', repo: 'giantswarm', issue_number: 1234, subIssueId: 987654321 }, token);
```

The exported surface is defined in [`src/index.js`](src/index.js). The MCP server and CLI are not part of the library entry point.

### Releases

The `Publish package` workflow runs on every GitHub Release (created automatically by the Auto-release workflow), sets the package version from the release tag, attaches the npm tarball to the release, and publishes `@giantswarm-io/pro` to npm (skipped while the `NPM_TOKEN` repository secret is not configured).

## Development

Install the npm dependencies first: a fresh clone or git worktree has no `node_modules`, and every test fails until `npm ci` ran. `make test` does it for you when `node_modules` is missing.

```bash
# Install the dependencies (once per clone or worktree)
npm ci

# Run the tests
make test

# Start the MCP server locally (stdio)
node bin/index.js

# Start with HTTP transport
node bin/index.js --transport=streamable-http
```

## License

Copyright (c) 2025 Giant Swarm GmbH. All Rights Reserved.
