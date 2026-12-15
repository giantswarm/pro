/** A board of repository issues. All issue reads and label writes use REST. */
import { fetchPaginated, graphQLWithAuth } from '../api.js';
import { findMatchingOption } from '../fields.js';
import { parseIssueRef, addLabelsToIssue, removeLabelFromIssue } from '../rest-api.js';
import { getPages, readIssue } from './rest-pages.js';

const REPOSITORY_STATUSES = `
  query($owner: String!, $repo: String!, $first: Int!, $after: String) {
    repository(owner: $owner, name: $repo) {
      planningStatuses(first: $first, after: $after) {
        nodes { id name category { key } }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
`;
const ISSUE_URL = `query($id: ID!) { node(id: $id) { ... on Issue { url } } }`;
const SET_STATUS = `
  mutation($issueId: ID!, $statusId: ID!) {
    setIssueStatus(input: {issueId: $issueId, statusId: $statusId}) { issue { id } }
  }
`;

const PAGE_SIZE = 100;
const STATUS_TTL_MS = 5 * 60_000;
const SUPPORTED = 'Status, state, assignee and labels';

async function repositoriesOf(board, credential) {
  if (board.repositories) return board.repositories;
  const repos = credential.person
    ? await reachableRepositories(board.owner, credential)
    : await getPages(credential.forOwner(board.owner), `/installation/repositories?per_page=${PAGE_SIZE}`,
      `Listing installation repositories for ${board.owner}`, data => data.repositories);
  return repos.filter(repo => repo.owner.login.toLowerCase() === board.owner.toLowerCase()).map(repo => repo.name);
}

/**
 * The repositories of the App's installation on `owner` that a person
 * reaches, read with their own grant: a user access token can't list
 * /installation/repositories.
 */
async function reachableRepositories(owner, credential) {
  const { login } = credential.person;
  const installations = await getPages(credential, `/user/installations?per_page=${PAGE_SIZE}`,
    `Listing the App's installations ${login} reaches`, data => data.installations);
  const installation = installations.find(found => sameName(found.account?.login ?? '', owner));
  if (!installation) throw new Error(`${login} reaches no installation of the App on ${owner}`);
  return getPages(credential, `/user/installations/${installation.id}/repositories?per_page=${PAGE_SIZE}`,
    `Listing the repositories ${login} reaches through the App on ${owner}`, data => data.repositories);
}

const labelOptions = board => Object.entries(board.labels).map(([name, label]) => ({ name, label }));
const labelsOf = issue => (issue.labels ?? []).map(label => typeof label === 'string' ? label : label.name);
const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();

function statusOf(board, issue) {
  if (board.signal === 'status') return issue.status?.name ?? '';
  const labels = labelsOf(issue);
  return labelOptions(board).find(option => labels.some(label => sameName(label, option.label)))?.name ?? '';
}

export function repositoryIssueFields(board, issue) {
  return { status: statusOf(board, issue), priority: { name: '', index: 0 }, fields: {} };
}

async function repositoryStatuses(owner, repo, credential) {
  const { appMode } = credential;
  appMode.statusesCache ??= new Map();
  const key = `${owner}/${repo}`.toLowerCase();
  const cached = appMode.statusesCache.get(key);
  const now = appMode.config.clock?.now() ?? Date.now();
  if (cached && now < cached.until) return cached.options;

  const options = await fetchPaginated(REPOSITORY_STATUSES, { owner, repo, first: PAGE_SIZE },
    result => result.repository.planningStatuses, credential.forOwner(owner));
  appMode.statusesCache.set(key, { options, until: now + STATUS_TTL_MS });
  return options;
}

export async function issueBoardOptions(board, credential) {
  if (board.signal === 'label') return labelOptions(board);
  const options = new Map();
  for (const repo of await repositoriesOf(board, credential)) {
    for (const { name, category } of await repositoryStatuses(board.owner, repo, credential)) {
      if (!options.has(name)) options.set(name, { name, category: category.key });
    }
  }
  return [...options.values()];
}

function filterTerms(entries, board) {
  return Object.entries(entries).map(([key, value]) => {
    const field = key.toLowerCase();
    if (!['status', 'state', 'assignee', 'labels'].includes(field)) {
      throw new Error(`Unknown filter '${key}' on a repository issue board. Supported fields: ${SUPPORTED}.`);
    }
    const options = field === 'status' && board.signal === 'label' ? labelOptions(board) : null;
    const exact = options && findMatchingOption(options, value);
    const values = exact ? [exact.name] : value.split(',').map(part => part.trim());
    if (field === 'state' && !values.every(v => ['open', 'closed', 'all'].includes(v.toLowerCase()))) {
      throw new Error('The state filter accepts open, closed or all');
    }
    if (options) {
      return { field, resolved: true, values: values.map(name => {
        if (!name) return '';
        const option = findMatchingOption(options, name);
        if (!option) throw new Error(`Unknown Status '${name}' on ${board.name}`);
        return option.name;
      }) };
    }
    return { field, values };
  });
}

function matches({ field, values, resolved }, issue, status) {
  if (field === 'status') {
    if (resolved) return values.includes(status);
    return values.some(value => value === '' ? !status : findMatchingOption([{ name: status }], value));
  }
  let actual;
  if (field === 'state') actual = [issue.state, 'all'];
  if (field === 'assignee') actual = (issue.assignees ?? []).map(user => user.login);
  if (field === 'labels') actual = labelsOf(issue);
  return values.some(value => actual.some(name => sameName(value, name)));
}

export async function listRepositoryIssues(board, args, limit, credential) {
  const { filters = {}, exclude = {}, state, assignee, label, cursor } = args;
  const accepted = ['board', 'filters', 'exclude', 'state', 'assignee', 'label', 'limit', 'cursor'];
  const other = Object.keys(args).filter(key => !accepted.includes(key));
  if (other.length) {
    throw new Error(`Repository issue board '${args.board}' supports filters on ${SUPPORTED}. Unsupported: ${other.join(', ')}.`);
  }
  const offset = Number(cursor ?? 0);
  if (cursor !== undefined && (!/^\d+$/.test(cursor) || !Number.isSafeInteger(offset))) {
    throw new Error('cursor must be the nextCursor of a repository issue board list');
  }
  const include = filterTerms(filters, board);
  if (state) include.push(...filterTerms({ state }, board));
  if (assignee) include.push(...filterTerms({ assignee }, board));
  if (label) include.push(...filterTerms({ labels: label }, board));
  const omit = filterTerms(exclude, board);
  const states = include.find(term => term.field === 'state')?.values ?? ['open'];
  const params = new URLSearchParams({ state: states.length === 1 ? states[0].toLowerCase() : 'all', per_page: PAGE_SIZE });
  // REST requires every label in its query. An OR within a field stays local.
  const requiredLabels = new Set();
  for (const { field, values } of include) {
    if (values.length !== 1 || !values[0]) continue;
    if (field === 'labels') requiredLabels.add(values[0]);
    if (field === 'status' && board.signal === 'label') {
      const { label } = findMatchingOption(labelOptions(board), values[0]);
      if (!label.includes(',')) requiredLabels.add(label);
    }
  }
  if (requiredLabels.size) params.set('labels', [...requiredLabels].join(','));

  const page = [];
  let matched = 0;
  for (const repo of await repositoriesOf(board, credential)) {
    const path = `/repos/${board.owner}/${repo}/issues?${params}`;
    for (const issue of await getPages(credential, path, `Reading issues of ${board.owner}/${repo}`)) {
      if (issue.pull_request) continue;
      const origin = parseIssueRef(issue.html_url);
      if (!sameName(origin.owner, board.owner) || !sameName(origin.repo, repo)) {
        throw new Error(`${board.owner}/${repo} returned an issue from ${origin.owner}/${origin.repo}. Check the board's repositories.`);
      }
      const status = statusOf(board, issue);
      if (include.every(term => matches(term, issue, status)) && !omit.some(term => matches(term, issue, status))) {
        if (matched++ < offset) continue;
        if (limit && page.length === limit) return { page, nextCursor: String(offset + limit) };
        page.push(issue);
      }
    }
  }
  return { page, nextCursor: null };
}

/** Resolve and check board membership before using the issue as a board item. */
export async function readBoardIssue(board, args, credential) {
  if (Boolean(args.issueUrl) === Boolean(args.itemId)) throw new Error('Pass either issueUrl or itemId for a repository issue board');
  let url = args.issueUrl;
  if (args.itemId) {
    const { node } = await graphQLWithAuth(ISSUE_URL, { id: args.itemId }, credential.forOwner(board.owner));
    if (!node?.url) throw new Error(`No readable issue with itemId '${args.itemId}'`);
    url = node.url;
  }
  const { owner, repo } = parseIssueRef(url);
  const repos = await repositoriesOf(board, credential);
  const onBoard = (owner, repo) => sameName(owner, board.owner) && repos.some(name => sameName(name, repo));
  if (!onBoard(owner, repo)) throw new Error(`${owner}/${repo} is outside repository issue board '${board.name}'`);
  const data = await readIssue(credential, url);
  // A repository rename or issue transfer can redirect the REST read elsewhere.
  const canonical = parseIssueRef(data.html_url);
  if (!onBoard(canonical.owner, canonical.repo) || (args.itemId && data.node_id !== args.itemId)) {
    throw new Error(`${url} no longer identifies an issue on repository issue board '${board.name}'`);
  }
  return data;
}

export async function updateRepositoryIssueStatus(board, args, credential) {
  const value = args.clear ? '' : args.value;
  if (typeof value !== 'string' || (value === '' && board.signal === 'status')) {
    throw new Error(`A Status option name is required on ${board.name} for the ${board.signal} signal`);
  }
  const issue = await readBoardIssue(board, args, credential);
  const { owner, repo } = parseIssueRef(issue.html_url);
  const options = board.signal === 'label' ? labelOptions(board) : await repositoryStatuses(owner, repo, credential);
  const option = findMatchingOption(options, value);
  if (value && !option) throw new Error(`Unknown Status '${value}' for ${owner}/${repo}. Available: ${options.map(o => o.name).join(', ')}`);

  if (board.signal === 'label') {
    await setMappedLabels(issue, options, option, credential);
  } else {
    const writer = credential.forOwner(owner);
    await graphQLWithAuth(SET_STATUS, { issueId: issue.node_id, statusId: option.id }, writer);
  }
  const result = { success: true, itemId: issue.node_id, field: 'Status',
    ...(option ? { value: option.name } : { cleared: true }) };
  return { content: [{ type: 'text', text: JSON.stringify(result) }] };
}

// Two calls changing the same issue must finish their add/remove sequence
// in order. Waiting writers re-read the labels even if the prior write failed.
async function setMappedLabels(issue, options, selected, credential) {
  const { labelWrites } = credential.appMode;
  const previous = labelWrites.get(issue.node_id);
  const apply = async () => {
    const { owner, repo, issue_number } = parseIssueRef(issue.html_url);
    const current = previous ? await readIssue(credential, issue.html_url) : issue;
    if (current.node_id !== issue.node_id) throw new Error(`${issue.html_url} no longer identifies the same issue`);
    const labels = labelsOf(current);
    const has = label => labels.some(name => sameName(name, label));
    if (selected && !has(selected.label)) {
      await addLabelsToIssue(owner, repo, issue_number, [selected.label], credential);
    }
    for (const option of options) {
      if (option !== selected && has(option.label)) {
        await removeLabelFromIssue(owner, repo, issue_number, option.label, credential);
      }
    }
  };
  const pending = previous ? previous.then(apply, apply) : apply();
  labelWrites.set(issue.node_id, pending);
  try {
    await pending;
  } finally {
    if (labelWrites.get(issue.node_id) === pending) labelWrites.delete(issue.node_id);
  }
}
