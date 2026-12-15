/**
 * list_issues and get_issue_details in App mode (docs/app-mode.md): REST
 * reads through the installation's lane, so an unchanged board or issue
 * answers from a 304. Entries are structured for muster Workflows: every
 * field they read is always present, `issue` is the issue's URL (which the
 * issue tools take as issueUrl), and `claim` is the winning claim marker or
 * null.
 */

import { BOARDS, DEFAULT_BOARD, resolveBoardId } from '../project.js';
import { buildProjectQuery } from '../items.js';
import { parseIssueRef } from '../rest-api.js';
import { graphQLWithAuth } from '../api.js';
export { GitHubReadError } from './rest-pages.js';
import { getJSON, getPages, getPagesLastFirst, nextLink, readIssue } from './rest-pages.js';
import { listRepositoryIssues, readBoardIssue, repositoryIssueFields } from './issue-board.js';
import { claimOf } from './claims.js';

/** list_issues' default limit, as in person mode. */
const DEFAULT_LIST_LIMIT = 50;
const PAGE_SIZE = 100;
/** The REST Projects API takes at most this many field IDs. */
const MAX_FIELD_IDS = 50;
/** How long a board's field list is used without asking GitHub again. */
const FIELDS_TTL_MS = 5 * 60_000;
const MAX_INDEX_ENTRIES = 20_000;

const ISSUE_BOARD_ITEMS_QUERY = `
  query($issueUrl: URI!) {
    resource(url: $issueUrl) {
      ... on Issue {
        projectItems(first: 50) {
          nodes { id fullDatabaseId project { id } }
        }
      }
    }
  }
`;

const BOARD_ITEM_ISSUE_QUERY = `
  query($id: ID!) {
    node(id: $id) {
      ... on ProjectV2Item {
        content { __typename ... on Issue { url } }
      }
    }
  }
`;

/** The text of a REST value that may be `{raw, html}`. */
function text(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  return value.raw ?? value.text ?? value.name ?? '';
}

/**
 * The board token of a board: set only for the one board of a user account
 * App mode reads with it (board-token.js).
 * @param {*} credential - The call's credential; a person's has none, nor has a plain token
 * @param {string} boardKey
 */
export function boardTokenOf(credential, boardKey) {
  const boardToken = credential?.appMode?.boardToken;
  return boardToken && boardToken.boardKey === boardKey ? boardToken : null;
}

/**
 * The credential a board's own reads (project, fields, items) go through, and
 * the board's REST path. For the board token's board, the token is checked
 * once and the App's repositories are read first, so the token's lane keeps
 * only their items; every other read of the call stays the App's.
 */
async function boardAccess(credential, boardKey) {
  const boardToken = boardTokenOf(credential, boardKey);
  if (!boardToken) return { boardCredential: credential, base: await boardPath(credential, BOARDS[boardKey]) };
  await boardToken.ready();
  const repos = await getPages(credential.forOwner(boardToken.owner), `/installation/repositories?per_page=${PAGE_SIZE}`,
    `Listing the App's repositories on ${boardToken.owner}`, data => data.repositories);
  const repositories = new Set(repos.map(repo => `${repo.owner.login}/${repo.name}`.toLowerCase()));
  if (!repositories.size) throw new Error(`The App's installation on ${boardToken.owner} reads no repository, so no item of the ${BOARDS[boardKey].name} can be shown`);
  return {
    boardCredential: credential.forBoardToken(repositories),
    base: boardToken.base,
    repositories,
    // Asked of GitHub too, so a page holds no other repository's items and
    // its count and cost tell nothing about them; the lane's cut stays the guarantee.
    repoTerm: `repo:${[...repositories].join(',')}`
  };
}

/** Terms of a Projects query, joined. */
const queryOf = (...terms) => terms.filter(Boolean).join(' ');

/** The REST path of a board: under /orgs or /users, by its owner's account type. */
async function boardPath(credential, board) {
  const appMode = credential.appMode;
  appMode.accountTypes ??= new Map();
  let type = appMode.accountTypes.get(board.owner);
  if (!type) {
    const { lane, installed } = await appMode.laneFor(board.owner);
    type = installed ? lane.accountType : null;
    if (!type) {
      const user = await getJSON(credential, `/users/${encodeURIComponent(board.owner)}`, `Reading the account ${board.owner}`);
      type = user.data.type;
    }
    appMode.accountTypes.set(board.owner, type);
  }
  const scope = type === 'User' ? 'users' : 'orgs';
  return `/${scope}/${encodeURIComponent(board.owner)}/projectsV2/${board.number}`;
}

/** A board's fields, in REST shape, read conditionally at most every FIELDS_TTL_MS. */
async function boardFields(credential, boardKey, base) {
  const appMode = credential.appMode;
  appMode.fieldsCache ??= new Map();
  const now = appMode.config.clock?.now() ?? Date.now();
  const cached = appMode.fieldsCache.get(boardKey);
  if (cached && now - cached.at < FIELDS_TTL_MS) return cached.fields;
  const fields = await getPages(credential, `${base}/fields?per_page=${PAGE_SIZE}`, `Reading the fields of the ${BOARDS[boardKey].name}`);
  appMode.fieldsCache.set(boardKey, { fields, at: now });
  return fields;
}

/** The board field types an entry's `fields` map shows. */
const LISTED_DATA_TYPES = new Set(['single_select', 'status', 'iteration', 'date', 'text', 'number']);

/** A REST field in the GraphQL shape buildProjectQuery reads. */
function queryField(field) {
  const dataType = String(field.data_type || '').toUpperCase();
  const singleSelect = dataType === 'SINGLE_SELECT' || dataType === 'STATUS';
  return {
    name: field.name,
    dataType,
    __typename: singleSelect ? 'ProjectV2SingleSelectField'
      : dataType === 'ITERATION' ? 'ProjectV2IterationField' : 'ProjectV2Field',
    // As in GraphQL, only a single-select field has options.
    ...(singleSelect ? { options: (field.options || []).map(option => ({ id: option.id, name: text(option.name), description: text(option.description) })) } : {}),
    // As in GraphQL, only an iteration field has a configuration.
    ...(dataType === 'ITERATION' ? {
      configuration: {
        iterations: (field.configuration?.iterations || []).map(iteration => ({ id: iteration.id, title: text(iteration.title) })),
        completedIterations: []
      }
    } : {})
  };
}

/**
 * The field IDs to ask item values for, at most 50: the listed types first
 * (Status and Priority among them), then the rest, never the title.
 */
function fieldIds(fields) {
  const wanted = fields.filter(field => field.data_type !== 'title');
  const listed = wanted.filter(field => LISTED_DATA_TYPES.has(field.data_type));
  const others = wanted.filter(field => !LISTED_DATA_TYPES.has(field.data_type));
  return [...listed, ...others].slice(0, MAX_FIELD_IDS).map(field => field.id).join(',');
}

/** A field value as text: options, iterations, dates, text and numbers. */
function fieldValueText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object' && !Array.isArray(value)) {
    if (value.name !== undefined) return text(value.name);
    if (value.title !== undefined) return text(value.title);
    return text(value);
  }
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

/** Board field values of an item: the compact map, Status and Priority. */
function itemFields(item, fields) {
  const map = {};
  for (const value of item.fields || []) {
    if (!LISTED_DATA_TYPES.has(value.data_type) || !value.name) continue;
    const shown = fieldValueText(value.value);
    if (shown) map[value.name] = shown;
  }
  const named = name => Object.entries(map).find(([key]) => key.toLowerCase() === name)?.[1] ?? '';
  const status = named('status');
  const priorityName = named('priority');
  const priorityField = fields.find(field => field.name?.toLowerCase() === 'priority');
  const options = (priorityField?.options || []).map(option => text(option.name));
  const index = options.indexOf(priorityName);
  return {
    fields: map,
    status,
    // Unset (or no Priority field) sorts after every set priority.
    priority: { name: priorityName, index: index === -1 ? options.length : index }
  };
}

/** owner/repo and number from an issue's html_url. */
function issueParts(htmlUrl) {
  const { owner, repo, issue_number } = parseIssueRef(htmlUrl);
  return { repo: `${owner}/${repo}`, number: issue_number };
}

function laterOf(a, b) {
  if (!a) return b ?? null;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

function firstAssignee(issue) {
  return issue.assignees?.[0]?.login ?? issue.assignee?.login ?? '';
}

/**
 * Map items with at most `limit` running at once. The lane sends one request
 * at a time anyway; a bounded number of waiting reads keeps a large board's
 * follow-up reads from filling the lane past its wait limit.
 */
async function mapLimited(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** Follow-up reads of one call waiting in the lane at once. */
const FOLLOW_UP_READS = 4;

function remember(map, key, value) {
  if (map.size >= MAX_INDEX_ENTRIES) map.delete(map.keys().next().value);
  map.set(key, value);
}

/** Read all comment pages through the repository owner's lane, in ID order. */
export function readIssueComments(credential, { owner, repo, issue_number }) {
  return getPagesLastFirst(credential,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issue_number}/comments?per_page=${PAGE_SIZE}`,
    `Reading the comments of ${owner}/${repo}#${issue_number}`);
}

/**
 * The winning claim on an issue, read again only when its updatedAt or its
 * comment count changed since the last read: a claim or its withdrawal adds
 * or removes a comment.
 */
async function claimFor(credential, issue) {
  if (!issue.comments) return null;
  const appMode = credential.appMode;
  const key = issue.html_url.toLowerCase();
  const cached = appMode.claimCache.get(key);
  if (cached && cached.updatedAt === issue.updated_at && cached.comments === issue.comments) return cached.claim;
  const comments = await readIssueComments(credential, parseIssueRef(issue.html_url));
  const claim = claimOf(comments, await appMode.app.app(), appMode.config.claimAppSlugs);
  remember(appMode.claimCache, key, { updatedAt: issue.updated_at, comments: issue.comments, claim });
  return claim;
}

/**
 * list_issues in App mode: the board's filter syntax as the REST Projects
 * API's `q`, every page a conditional request.
 * @param {Object} args - list_issues' validated arguments
 * @param {import('./app-mode.js').LaneCredential} credential
 */
export async function listIssuesAsApp(args, credential) {
  const boardKey = args.board || DEFAULT_BOARD;
  const board = BOARDS[boardKey];
  const limit = args.limit ?? DEFAULT_LIST_LIMIT;
  if (!Number.isInteger(limit) || limit < 0) {
    return { error: `limit must be a whole number of items (default ${DEFAULT_LIST_LIMIT}; 0 for every matching item), got ${JSON.stringify(args.limit)}.` };
  }

  if (board?.kind === 'issues') {
    const { page, nextCursor } = await listRepositoryIssues(board, args, limit, credential);
    const issues = await mapLimited(page, FOLLOW_UP_READS, issue =>
      listEntry(credential, issue, issue.node_id, repositoryIssueFields(board, issue)));
    return listResult(issues, 0, nextCursor);
  }
  resolveBoardId(boardKey);
  const { boardCredential, base, repoTerm } = await boardAccess(credential, boardKey);
  const fields = await boardFields(boardCredential, boardKey, base);
  const built = buildProjectQuery({
    repository: args.repository, filters: args.filters, exclude: args.exclude,
    emptyFields: args.emptyFields, nonEmptyFields: args.nonEmptyFields,
    assignee: args.assignee, label: args.label, state: args.state, keyword: args.keyword,
    milestone: args.milestone, type: args.type, parentIssue: args.parentIssue,
    updated: args.updated, created: args.created, closed: args.closed, reason: args.reason
  }, fields.map(queryField), board.owner);
  if (built.error) return { error: built.error };

  const emptyFields = (args.emptyFields || []).map(name => name.toLowerCase());
  const ids = fieldIds(fields);
  const entries = [];
  let hidden = 0;
  let after = args.cursor || null;
  let truncated = false;
  for (;;) {
    const params = new URLSearchParams();
    const q = queryOf(built.query, repoTerm);
    if (q) params.set('q', q);
    if (ids) params.set('fields', ids);
    params.set('per_page', String(limit ? Math.min(PAGE_SIZE, limit - entries.length) : PAGE_SIZE));
    if (after) params.set('after', after);
    const { data, headers } = await getJSON(boardCredential, `${base}/items?${params}`, `Reading the ${board.name}`);
    if (!Array.isArray(data)) throw new Error(`Reading the ${board.name}: expected a list of items`);
    for (const item of data) {
      if (item.archived_at || (item.content_type && item.content_type !== 'Issue')) continue;
      if (!item.content?.html_url) {
        hidden++;
        continue;
      }
      const values = itemFields(item, fields);
      // Server-side no:<field> is a heuristic of the field's query key; this
      // is its safety net, as in person mode.
      if (emptyFields.some(name => Object.keys(values.fields).some(key => key.toLowerCase() === name))) continue;
      entries.push({ item, values });
    }
    const next = nextLink(headers.link);
    after = next ? new URL(next).searchParams.get('after') : null;
    if (!after) break;
    if (limit && entries.length >= limit) {
      truncated = true;
      break;
    }
  }

  const appMode = credential.appMode;
  const issues = await mapLimited(entries, FOLLOW_UP_READS, async ({ item, values }) => {
    const issue = item.content;
    remember(appMode.itemIndex, `${boardKey} ${issue.html_url.toLowerCase()}`, { id: item.id, nodeId: item.node_id, url: issue.html_url });
    return listEntry(credential, issue, item.node_id, values, item.updated_at);
  });
  return listResult(issues, hidden, truncated ? after : null);
}

async function listEntry(credential, issue, itemId, values, itemUpdatedAt) {
  const { repo, number } = issueParts(issue.html_url);
  const entry = {
    issue: issue.html_url,
    id: itemId,
    itemId,
    title: issue.title ?? '',
    number,
    url: issue.html_url,
    repo,
    state: String(issue.state || '').toUpperCase(),
    closed: issue.state === 'closed',
    status: values.status,
    priority: values.priority,
    assignee: firstAssignee(issue),
    createdAt: issue.created_at ?? null,
    // The later of the issue's and its board item's update: a moved
    // Status changes the item, a comment or edit the issue.
    updatedAt: laterOf(issue.updated_at, itemUpdatedAt),
    fields: values.fields,
    claim: await claimFor(credential, issue)
  };
  if (issue.closed_at) entry.closedAt = issue.closed_at;
  const assignees = (issue.assignees || []).map(user => user.login).filter(Boolean);
  if (assignees.length) entry.assignees = assignees;
  const labels = (issue.labels || []).map(label => (typeof label === 'string' ? label : label.name)).filter(Boolean);
  if (labels.length) entry.labels = labels;
  const deps = issue.issue_dependencies_summary;
  if (deps?.blocked_by > 0) entry.openBlockedBy = deps.blocked_by;
  if (deps?.blocking > 0) entry.openBlocking = deps.blocking;
  return entry;
}

function listResult(issues, hidden, nextCursor) {
  const value = {
    count: issues.length,
    hidden,
    truncated: Boolean(nextCursor),
    ...(nextCursor ? { nextCursor } : {}),
    issues
  };
  return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
}

/** The issue URL of a board item ID, for get_issue_details called with itemId. */
async function issueUrlOfItem(credential, itemId) {
  const result = await graphQLWithAuth(BOARD_ITEM_ISSUE_QUERY, { id: itemId }, credential);
  const content = result?.node?.content;
  if (!content) throw new Error(`Board item '${itemId}' does not exist or is not readable by the App`);
  if (content.__typename !== 'Issue') throw new Error(`Board item '${itemId}' is a ${content.__typename}, not an issue`);
  return content.url;
}

/**
 * Board items through the board token, page by page, until `match` finds
 * one. Every item read is remembered, so the next read of it goes by its
 * number.
 */
async function findOnTokenBoard(boardCredential, boardKey, base, { q, ids }, match) {
  const appMode = boardCredential.appMode;
  const what = `Finding an item on the ${BOARDS[boardKey].name}`;
  for (let after = null; ;) {
    const params = new URLSearchParams({ per_page: String(PAGE_SIZE) });
    if (q) params.set('q', q);
    if (ids) params.set('fields', ids);
    if (after) params.set('after', after);
    const { data, headers } = await getJSON(boardCredential, `${base}/items?${params}`, what);
    if (!Array.isArray(data)) throw new Error(`${what}: expected a list of items`);
    for (const item of data) {
      const url = item.content?.html_url;
      if (url) remember(appMode.itemIndex, `${boardKey} ${url.toLowerCase()}`, { id: item.id, nodeId: item.node_id, url });
      if (match(item)) return item;
    }
    const next = nextLink(headers.link);
    after = next ? new URL(next).searchParams.get('after') : null;
    if (!after) return null;
  }
}

/**
 * The issue URL of a board item ID on the board token's board: from earlier
 * reads, else from the board itself. The App can't read the item's node.
 */
async function tokenBoardIssueUrlOfItem(credential, boardKey, itemId) {
  const { boardCredential, base, repositories, repoTerm } = await boardAccess(credential, boardKey);
  const prefix = `${boardKey} `;
  for (const [key, known] of credential.appMode.itemIndex) {
    if (key.startsWith(prefix) && known.nodeId === itemId && known.url && repositories.has(repositoryOfUrl(known.url))) return known.url;
  }
  const item = await findOnTokenBoard(boardCredential, boardKey, base, { q: repoTerm }, candidate => candidate.node_id === itemId);
  if (!item) throw new Error(`Board item '${itemId}' is not an item of the ${BOARDS[boardKey].name} from one of the App's repositories`);
  if (!item.content?.html_url || !/^issue$/i.test(item.content_type ?? '')) {
    throw new Error(`Board item '${itemId}' is a ${item.content_type}, not an issue`);
  }
  return item.content.html_url;
}

/** The lowercase owner/name of an issue URL. */
function repositoryOfUrl(url) {
  const { owner, repo } = parseIssueRef(url);
  return `${owner}/${repo}`.toLowerCase();
}

/** The board item of an issue, read conditionally once its number is known. */
async function boardItemOf(credential, boardKey, base, fields, issueUrl, repositories) {
  const appMode = credential.appMode;
  const key = `${boardKey} ${issueUrl.toLowerCase()}`;
  const ids = fieldIds(fields);
  const read = async known => {
    const found = await getJSON(credential, `${base}/items/${known.id}${ids ? `?fields=${ids}` : ''}`, `Reading the ${BOARDS[boardKey].name} item of ${issueUrl}`, { allow404: true });
    return found?.data ?? null;
  };

  const known = appMode.itemIndex.get(key);
  if (known) {
    const item = await read(known);
    if (item) return item;
    appMode.itemIndex.delete(key);
  }
  if (repositories) {
    // Once per issue: its item number, among its repository's items on the
    // board, when the repository is one of the App's.
    const repository = repositoryOfUrl(issueUrl);
    if (!repositories.has(repository)) return null;
    const lower = issueUrl.toLowerCase();
    return findOnTokenBoard(credential, boardKey, base, { q: `repo:${repository}`, ids },
      item => item.content?.html_url?.toLowerCase() === lower);
  }
  // Once per issue: its item number, from the issue's own project items.
  const result = await graphQLWithAuth(ISSUE_BOARD_ITEMS_QUERY, { issueUrl }, credential);
  const node = result?.resource?.projectItems?.nodes?.find(item => item?.project?.id === BOARDS[boardKey].id);
  if (!node?.fullDatabaseId) return null;
  const found = { id: node.fullDatabaseId, nodeId: node.id };
  remember(appMode.itemIndex, key, found);
  return read(found);
}

/** The parent issue: its URL and owner, or null. */
async function parentOf(credential, issue, repo, number) {
  let parent;
  if ('parent_issue_url' in issue) {
    if (!issue.parent_issue_url) return null;
    parent = await getJSON(credential, issue.parent_issue_url, `Reading the parent of ${repo}#${number}`, { allow404: true });
  } else {
    parent = await getJSON(credential, `/repos/${repo}/issues/${number}/parent`, `Reading the parent of ${repo}#${number}`, { allow404: true });
  }
  if (!parent?.data?.html_url) return null;
  return { issue: parent.data.html_url, assignee: firstAssignee(parent.data) };
}

/** The open issues that block this one. */
async function openBlockersOf(credential, issue, repo, number) {
  if (issue.issue_dependencies_summary && !issue.issue_dependencies_summary.blocked_by) return [];
  const blockers = await getPages(credential, `/repos/${repo}/issues/${number}/dependencies/blocked_by?per_page=${PAGE_SIZE}`, `Reading what blocks ${repo}#${number}`);
  return blockers
    .filter(blocker => blocker.state === 'open' && blocker.html_url)
    .map(blocker => ({ issue: blocker.html_url, title: blocker.title ?? '' }));
}

/**
 * get_issue_details in App mode, by issueUrl (or itemId): the issue, its
 * board item, parent, open blockers and claim, each a conditional read.
 * @param {Object} args - get_issue_details' validated arguments
 * @param {import('./app-mode.js').LaneCredential} credential
 */
export async function getIssueDetailsAsApp(args, credential) {
  const boardKey = args.board || DEFAULT_BOARD;
  const board = BOARDS[boardKey];
  const repositoryBoard = board?.kind === 'issues';
  if (!repositoryBoard) resolveBoardId(boardKey);
  const issue = repositoryBoard
    ? await readBoardIssue(board, args, credential)
    : await readIssue(credential, args.issueUrl ?? await (boardTokenOf(credential, boardKey)
      ? tokenBoardIssueUrlOfItem(credential, boardKey, args.itemId)
      : issueUrlOfItem(credential, args.itemId)));
  const { repo, number } = issueParts(issue.html_url);
  const app = await credential.appMode.app.app();
  const [{ itemId, itemUpdatedAt, values }, parent, openBlockedBy, claim] = await Promise.all([
    repositoryBoard
      ? { itemId: issue.node_id, values: repositoryIssueFields(board, issue) }
      : projectIssueFields(credential, boardKey, issue),
    parentOf(credential, issue, repo, number),
    openBlockersOf(credential, issue, repo, number),
    claimFor(credential, issue)
  ]);

  const value = {
    issue: issue.html_url,
    itemId,
    board: boardKey,
    number,
    title: issue.title ?? '',
    body: issue.body ?? '',
    url: issue.html_url,
    repo,
    author: issue.user?.login ?? '',
    state: String(issue.state || '').toUpperCase(),
    closed: issue.state === 'closed',
    closedAt: issue.closed_at ?? null,
    // Closed by the workspace App: a workflow's doing, not a person's.
    closedByApp: issue.state === 'closed' && issue.closed_by?.login === app.bot,
    assignee: firstAssignee(issue),
    assignees: (issue.assignees || []).map(user => user.login).filter(Boolean),
    labels: (issue.labels || []).map(label => (typeof label === 'string' ? label : label.name)).filter(Boolean),
    createdAt: issue.created_at ?? null,
    updatedAt: laterOf(issue.updated_at, itemUpdatedAt),
    status: values.status,
    priority: values.priority,
    fields: values.fields,
    parent,
    openBlockedBy,
    claim
  };
  return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
}

async function projectIssueFields(credential, boardKey, issue) {
  const { boardCredential, base, repositories } = await boardAccess(credential, boardKey);
  const fields = await boardFields(boardCredential, boardKey, base);
  const item = await boardItemOf(boardCredential, boardKey, base, fields, issue.html_url, repositories);
  return { itemId: item?.node_id ?? null, itemUpdatedAt: item?.updated_at, values: itemFields(item ?? {}, fields) };
}

/**
 * The board token's board's fields in the GraphQL shape listFields answers,
 * for get_board_schema and the schema resource: read through the board token.
 * @param {import('./app-mode.js').LaneCredential} credential
 * @param {string} boardKey
 */
export async function tokenBoardFields(credential, boardKey) {
  const { boardCredential, base } = await boardAccess(credential, boardKey);
  return (await boardFields(boardCredential, boardKey, base)).map(queryField);
}
