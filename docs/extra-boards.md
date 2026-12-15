# Extra boards

PRO serves the `roadmap` and `customer` boards out of the box. An installation
can add GitHub Projects V2 boards and, in App mode, repository issue boards
by setting `PRO_EXTRA_BOARDS` where the server starts.

## Projects V2 boards

`PRO_EXTRA_BOARDS` is a JSON object of board key to board:

```json
{
  "team": {
    "id": "PVT_kwDOAbCdEf4AaBbCc",
    "number": 7,
    "owner": "octo-org",
    "name": "Team Board"
  }
}
```

| Property | Required | Meaning |
|----------|----------|---------|
| `kind` | no | `"project"` (the default) |
| `id` | yes | The project's node ID (`PVT_...`) |
| `number` | yes | The project's number, as in its URL |
| `owner` | yes | The user or organization a short repository name resolves to on this board: `repository: "myrepo"` means `<owner>/myrepo` |
| `name` | no | Display name in resource listings and messages; defaults to `<Key> Board` |

The project's node ID is in the output of the GitHub CLI:

```bash
gh project view 7 --owner octo-org --format json --jq .id
```

A board key is lowercase letters, digits and hyphens, starting with a letter,
because it is also the scheme of the board's resources (`team://schema`). The
built-in keys `roadmap` and `customer` cannot be redefined. The server refuses
to start on a value it cannot read (invalid JSON, a missing or unknown
property), naming the board and the property.

For a stdio client the variable goes next to the token:

```json
{
  "mcpServers": {
    "giantswarm-pro": {
      "command": "pro",
      "args": [],
      "env": {
        "GITHUB_API_TOKEN": "your-github-token",
        "PRO_EXTRA_BOARDS": "{\"team\":{\"id\":\"PVT_kwDOAbCdEf4AaBbCc\",\"number\":7,\"owner\":\"octo-org\"}}"
      }
    }
  }
}
```

### What an extra project board gets

- Its key is a value of the `board` argument of every board-scoped tool
  (`list_issues`, `get_board_schema`, `get_item_by_issue`,
  `update_issue_field`, `create_issue_in_project`, `add_existing_issue`,
  `archive_item`).
- Its `{key}://schema` and `{key}://overview` resources. The schema is read
  from the board, so its fields can differ from the built-in boards'; it names
  `<owner>/<repository>` as the repository pattern and carries no content
  policy.
- Short repository names resolve to the board's `owner` in `list_issues`'
  `repository` filter and in `create_issue_in_project`. On the built-in boards
  they resolve to `giantswarm`, as before.

`roadmap` stays the default board of every tool. The tools that work by item
ID or issue URL alone (`get_issue_details`, `close_issue`, the sub-issue and
relation tools, ...) need no board and work for items of any board.

### Project board access

The server reads and writes an extra board as whoever its GitHub calls run as:
the `GITHUB_API_TOKEN` in stdio and env-token mode, the caller in the OAuth and
bearer-only modes. A private board is visible only to the people GitHub shows it
to, so on a shared deployment every caller sees the board's key, but only those
with access to the project can use it.

In App mode, the workspace App reads an organization's board for the
organization's principal, and a person reads it with their own grant of the
App ([Persons](app-mode.md#persons)). No App can read a board owned by a user
account: for the principal, one such board can be read with a board token, see
[A board owned by a user account](app-mode.md#a-board-owned-by-a-user-account).

## Repository issue boards

In App mode, a board with `"kind": "issues"` serves the issues of repositories
under one user or organization, to the organization's principal and to
persons alike. It needs an `owner` and takes no project `id` or `number`. Its
optional `name` defaults to `<Key> Board`.

```json
{
  "inbox": {
    "kind": "issues",
    "owner": "user-a",
    "repositories": ["repo-a", "repo-b"],
    "signal": "label",
    "labels": { "Up Next": "up-next", "Waiting": "on-hold" }
  },
  "work": { "kind": "issues", "owner": "user-a", "signal": "status" }
}
```

Set `repositories` to a list of short repository names to restrict the board.
Omit it to include every repository the App's installation on `owner` can read.
For a person, that is the repositories of the installation the person reaches,
read with their grant (`GET /user/installations/{id}/repositories`).
pro reads the repository list and each repository's issue pages
conditionally. Unchanged pages cost no primary rate-limit points.

| `signal` | How pro reads Status | How `update_issue_field` writes Status |
| --- | --- | --- |
| `label` (default) | The first option in `labels` whose label the issue carries, or `''` when none match. The default mapping is `{"Up Next": "up-next"}`. | Adds the selected label and removes other mapped labels on the issue. An empty `value` or `clear: true` removes all mapped labels. Other labels are preserved. |
| `status` | The name of the repository issue's GitHub status, or `''` when unset. Omit `labels` with this signal. | Looks up the option in the issue's repository and sets its GitHub status. GitHub requires a status name for this update. |

Setting a repository status can close or reopen the issue to match that status.
GitHub can set a repository issue's status to Todo when someone is assigned,
and to In progress or In review when a pull request is linked. Those actions
leave labels alone. Repository issue statuses are in public preview.

- `list_issues` takes `Status`, `state`, `assignee` and `labels` in `filters`
  and `exclude`. It lists open issues by default, skips pull requests, and
  accepts `closed` or `all` in a `state` filter. Comma-separated values match
  any value within a field. A match on any excluded field leaves the issue
  out. For example, use `{"board":"inbox","filters":{"Status":"Up Next"}}`
  or `{"board":"work","filters":{"Status":"Todo"}}`. Option names accept the
  same case and emoji variations as project field options.
- `get_issue_details` and `update_issue_field` accept an `issueUrl` or an
  `itemId`, the issue's node ID. Supply the board key with either form.
  Updates only support `Status`. The principal's need `PRO_WRITES=true`; a
  person's go with their own grant, and GitHub decides.
- `get_board_schema` and `{key}://schema` show one field, `Status`. Label
  options carry their label in configuration order. Repository status options
  carry their category key. pro reads them in repository order and keeps the
  first occurrence of each name. Each repository's options are cached for
  five minutes. An update uses the options available in the target repository.

Other tools are refused when called on a repository issue board. pro also
refuses to start with this board kind outside App mode: it reads such a board
only through the App, as its installation or with a person's grant of it, and
without the App's key (`PRO_APP_ID`) it has neither. Bearer-only mode serves
persons with their token directly, through no lane, which reads no repository
issue board.
