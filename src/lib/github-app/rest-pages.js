import { parseIssueRef } from '../rest-api.js';

/** A GitHub answer the read cannot use. */
export class GitHubReadError extends Error {
  constructor(what, response) {
    let message = '';
    try {
      message = JSON.parse(response.body.toString('utf8')).message ?? '';
    } catch {
      // not JSON: keep the status alone
    }
    super(`${what}: HTTP ${response.status}${message ? ` ${message}` : ''}`);
    this.status = response.status;
  }
}

export async function getJSON(credential, path, what, { allow404 = false } = {}) {
  const url = /^https?:/.test(path) ? path : `${credential.baseUrl}${path}`;
  const response = await credential.send({ url });
  if (allow404 && response.status === 404) return null;
  if (response.status !== 200) throw new GitHubReadError(what, response);
  return { data: JSON.parse(response.body.toString('utf8')), headers: response.headers };
}

/** The URL of a Link header's rel="next", if any. */
export function nextLink(link) {
  return /<([^>]+)>;\s*rel="next"/.exec(link || '')?.[1] ?? null;
}

export async function getPages(credential, path, what, list = data => data) {
  const items = [];
  const seen = new Set();
  for (let url = path; url;) {
    if (seen.has(url)) throw new Error(`${what}: GitHub's pagination repeats a page`);
    seen.add(url);
    const { data, headers } = await getJSON(credential, url, what);
    const page = list(data);
    if (!Array.isArray(page)) throw new Error(`${what}: expected a list`);
    items.push(...page);
    url = nextLink(headers.link);
  }
  return items;
}

/** The URL of a Link header's rel="last", if any. */
function lastLink(link) {
  return /<([^>]+)>;\s*rel="last"/.exec(link || '')?.[1] ?? null;
}

/**
 * Every item of a numbered-page list, such as an issue's comments, one per ID
 * in ID order. An item deleted during the read moves every later item one
 * place up. Read first to last, the item that moves onto an already read page
 * is skipped. Read from the last page down, then the first page again, it is
 * read twice at worst.
 */
export async function getPagesLastFirst(credential, path, what) {
  const read = async url => {
    const { data, headers } = await getJSON(credential, url, what);
    if (!Array.isArray(data)) throw new Error(`${what}: expected a list`);
    return { data, link: headers.link };
  };
  const first = await read(path);
  if (!nextLink(first.link)) return first.data;
  const lastUrl = lastLink(first.link);
  const last = lastUrl ? new URL(lastUrl) : null;
  const pages = Number(last?.searchParams.get('page'));
  if (!Number.isSafeInteger(pages) || pages < 2) throw new Error(`${what}: GitHub's pagination names no last page`);
  const items = new Map();
  for (let page = pages; page >= 1; page--) {
    last.searchParams.set('page', String(page));
    // The first page again by its first URL: unchanged, it answers from a 304.
    const { data } = await read(page === 1 ? path : last.href);
    for (const item of data) items.set(item.id, item);
  }
  return [...items.values()].sort((a, b) => a.id - b.id);
}

/** Resolve an issue URL or short reference to its conditional REST response. */
export async function readIssue(credential, url) {
  const { owner, repo, issue_number } = parseIssueRef(url);
  const ref = `${owner}/${repo}#${issue_number}`;
  const found = await getJSON(credential, `/repos/${owner}/${repo}/issues/${issue_number}`, `Reading ${ref}`, { allow404: true });
  if (!found) throw new Error(`${ref} does not exist or is not readable by the App.`);
  if (found.data.pull_request) throw new Error(`${ref} is a pull request, not an issue.`);
  return found.data;
}
