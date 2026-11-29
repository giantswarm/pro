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

/** Resolve an issue URL or short reference to its conditional REST response. */
export async function readIssue(credential, url) {
  const { owner, repo, issue_number } = parseIssueRef(url);
  const ref = `${owner}/${repo}#${issue_number}`;
  const found = await getJSON(credential, `/repos/${owner}/${repo}/issues/${issue_number}`, `Reading ${ref}`, { allow404: true });
  if (!found) throw new Error(`${ref} does not exist or is not readable by the App.`);
  if (found.data.pull_request) throw new Error(`${ref} is a pull request, not an issue.`);
  return found.data;
}
