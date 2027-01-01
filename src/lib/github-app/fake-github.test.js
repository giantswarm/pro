/**
 * A fake GitHub for App mode's tests: App JWT endpoints, installation tokens,
 * the REST Projects API with a small `q` matcher, issues, comments, parents,
 * dependencies and repository planning statuses. It answers conditional requests like
 * GitHub: an unchanged answer is a 304 that leaves x-ratelimit-used alone.
 * Classic personal access tokens (ghp_) read boards as GitHub lets them: with
 * X-OAuth-Scopes on every answer but a 304, and an item's content only with
 * `repo`. An installation token can't read a board of a user account.
 * A person's user access token of an App (ghu_) reads and writes what both the
 * person and the App's installation on the account reach, and lists only its
 * App's installations; its comments are the person's, through the App.
 * A token minted for named repositories is refused every other one, each
 * taken as private. Every request is recorded, with the token it carried.
 *
 * Named *.test.js so it is never published; its own test below checks the
 * conditional behaviour the other tests rely on.
 */

import { createHash, generateKeyPairSync, createVerify } from 'node:crypto';
import { createServer } from 'node:http';
import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import { fileURLToPath } from 'node:url';

/** A fresh RSA key pair for an App: the private key as PEM, for the key file. */
export function appKeyPair() {
  return generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
}

const etagOf = body => `W/"${createHash('sha1').update(body).digest('hex')}"`;

const includesName = (names, name) => names.some(known => known.toLowerCase() === name.toLowerCase());

/** The query key a board field filters by, as GitHub's Projects filter names it. */
const queryKey = name => name.toLowerCase().replace(/\s+/g, '-');

/** Split a Projects query into terms, keeping quoted values whole. */
function terms(q) {
  return (q.match(/-?[\w-]+:(?:"(?:\\.|[^"\\])*"|[^\s,]+)(?:,(?:"(?:\\.|[^"\\])*"|[^\s,]+))*|\S+/g) || []);
}

function values(list) {
  return (list.match(/"(?:\\.|[^"\\])*"|[^,]+/g) || []).map(v => v.startsWith('"') ? JSON.parse(v) : v);
}

export class FakeGitHub {
  constructor() {
    this.apps = new Map();          // appId -> { publicKey, slug, id }
    this.installations = new Map(); // account login (lower) -> { id, appId, account, type, permissions }
    this.tokens = new Map();        // token -> { installationId, permissions, repositories? }
    this.classicTokens = new Map(); // ghp_ token -> { login, scopes, contentless?, exhausted? }
    this.userTokens = new Map();    // ghu_ token -> { id, login, appId, repositories? }
    this.budget = new Map();        // installationId -> { core, graphql } used
    this.boards = new Map();        // `${owner}/${number}` -> board
    this.issues = new Map();        // 'o/r#n' -> issue
    this.planningStatuses = new Map(); // owner/repo -> statuses in display order
    this.maxPageSize = 100;
    this.comments = new Map();      // 'o/r#n' -> [comment]
    this.blockedBy = new Map();     // 'o/r#n' -> ['o/r#n']
    this.requests = [];
    this.nextCommentId = 1000;
    this.tokenCount = 0;
    this.clock = () => Date.parse('2026-11-28T09:00:00Z');
    this.failNext = null;
  }

  async start() {
    this.server = createServer((req, res) => this.handle(req, res));
    await new Promise(resolve => this.server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${this.server.address().port}`;
    return this;
  }

  async stop() {
    await new Promise(resolve => this.server.close(resolve));
  }

  addApp({ id, slug, publicKey }) {
    this.apps.set(String(id), { id, slug, publicKey });
  }

  install({ appId, id, account, type = 'Organization', permissions, repositories = [] }) {
    this.installations.set(`${appId} ${account.toLowerCase()}`, {
      id, appId: String(appId), account, type, repositories,
      permissions: permissions ?? { issues: 'write', organization_projects: 'read', metadata: 'read', pull_requests: 'write' }
    });
  }

  /**
   * A person's user access token of an App.
   * @param {string} token - ghu_…
   * @param {{id: number, login: string, appId: number, repositories?: Object<string, string[]>}} person -
   *   `repositories` by account: what the person reaches there; unset, every repository of the installation
   */
  addUserToken(token, person) {
    this.userTokens.set(token, person);
  }

  /** The installation of an App on an account, or undefined. */
  installationOf(appId, account) {
    return this.installations.get(`${appId} ${String(account).toLowerCase()}`);
  }

  /** The repositories of an installation a person reaches. */
  reachable(person, installation) {
    const own = person.repositories?.[installation.account];
    return own ? installation.repositories.filter(name => own.includes(name)) : installation.repositories;
  }

  addBoard({ owner, number, nodeId, fields, ownerType = 'Organization', ownerId }) {
    const board = { owner, number, nodeId, fields, ownerType, ownerId, items: [] };
    this.boards.set(`${owner}/${number}`.toLowerCase(), board);
    return board;
  }

  addIssue(ref, issue = {}) {
    const [, owner, repo, number] = /^([^/]+)\/([^#]+)#(\d+)$/.exec(ref);
    const full = {
      number: Number(number),
      node_id: `I_${this.issues.size + 1}`,
      status: null,
      title: `Issue ${ref}`,
      body: '',
      state: 'open',
      user: { login: 'someone', type: 'User' },
      assignees: [],
      labels: [],
      created_at: '2026-11-01T00:00:00Z',
      updated_at: '2026-11-20T00:00:00Z',
      closed_at: null,
      closed_by: null,
      parent_issue_url: null,
      issue_dependencies_summary: { blocked_by: 0, blocking: 0, total_blocked_by: 0, total_blocking: 0 },
      ...issue,
      html_url: `https://github.com/${owner}/${repo}/issues/${number}`,
      url: `${this.url}/repos/${owner}/${repo}/issues/${number}`
    };
    this.issues.set(ref, full);
    this.comments.set(ref, this.comments.get(ref) ?? []);
    return full;
  }

  addItem(board, ref, fieldValues = {}, { id, draft = false } = {}) {
    const itemId = id ?? 900 + board.items.length;
    const item = { id: itemId, node_id: `PVTI_${itemId}`, ref, draft, fieldValues, updated_at: '2026-11-21T00:00:00Z' };
    board.items.push(item);
    return item;
  }

  addComment(ref, { body, user = { login: 'someone', type: 'User' }, appId, id = this.nextCommentId++ } = {}) {
    const comment = {
      id,
      body,
      user,
      created_at: '2026-11-22T00:00:00Z',
      html_url: `https://github.com/${ref.replace('#', '/issues/')}#issuecomment-${id}`
    };
    if (appId !== undefined) comment.performed_via_github_app = { id: appId, slug: this.apps.get(String(appId))?.slug };
    this.comments.get(ref).push(comment);
    const issue = this.issues.get(ref);
    issue.updated_at = new Date(Date.parse(issue.updated_at) + 60_000).toISOString();
    return comment;
  }

  /** One numbered page of an issue's comments, linking the next and the last page as GitHub does. */
  commentPage(ref, url) {
    const comments = this.comments.get(ref);
    const page = Number(url.searchParams.get('page') || 1);
    const size = Number(url.searchParams.get('per_page') || 30);
    const body = comments.slice((page - 1) * size, page * size);
    const pages = Math.ceil(comments.length / size);
    if (page >= pages) return { body };
    const to = number => {
      const link = new URL(url);
      link.searchParams.set('page', String(number));
      return link.href;
    };
    return { body, link: `<${to(page + 1)}>; rel="next", <${to(pages)}>; rel="last"` };
  }

  /** Requests of one kind, for assertions. */
  requestsTo(pattern) {
    return this.requests.filter(r => pattern.test(`${r.method} ${r.path}`));
  }

  issueContent(ref) {
    const issue = this.issues.get(ref);
    return { ...issue, comments: this.comments.get(ref).length };
  }

  itemJson(board, item, fieldIds, { content = true } = {}) {
    const fields = board.fields
      .filter(field => fieldIds.length === 0 ? field.data_type === 'title' : fieldIds.includes(String(field.id)))
      .map(field => {
        const raw = item.fieldValues[field.name];
        let value = null;
        if (field.data_type === 'single_select' && raw !== undefined) {
          const option = field.options.find(o => o.name.raw === raw);
          value = { id: option.id, name: option.name, color: 'GRAY', description: { raw: '', html: '' } };
        } else if (raw !== undefined) {
          value = raw;
        }
        return { id: field.id, name: field.name, data_type: field.data_type, value };
      });
    return {
      id: item.id,
      node_id: item.node_id,
      content_type: item.draft ? 'DraftIssue' : 'Issue',
      content: item.draft ? { title: 'A private draft', body: 'draft notes' } : content ? this.issueContent(item.ref) : null,
      created_at: '2026-11-01T00:00:00Z',
      updated_at: item.updated_at,
      archived_at: null,
      fields
    };
  }

  matches(board, item, q) {
    const issue = this.issues.get(item.ref) ?? { state: 'open' };
    for (const term of terms(q)) {
      const negated = term.startsWith('-');
      const [key, ...rest] = (negated ? term.slice(1) : term).split(':');
      const list = values(rest.join(':'));
      let hit;
      if (key === 'is') hit = list.includes(issue.state);
      else if (key === 'repo') hit = list.some(repo => item.ref?.toLowerCase().startsWith(`${repo.toLowerCase()}#`));
      else if (key === 'no') hit = list.every(name => item.fieldValues[board.fields.find(f => queryKey(f.name) === name)?.name] === undefined);
      else if (key === 'parent-issue') hit = list.some(ref => issue.parent_issue_url === `${this.url}/repos/${ref.replace('#', '/issues/')}`);
      else {
        const field = board.fields.find(f => queryKey(f.name) === key);
        if (!field) return false;
        hit = list.includes(item.fieldValues[field.name]);
      }
      if (hit === negated) return false;
    }
    return true;
  }

  /** A classic token's requests: boards only, X-OAuth-Scopes on every answer but a 304. */
  handleClassic(req, res, url, record, grant) {
    if (!grant) {
      record.status = 401;
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'Bad credentials' }));
      return;
    }
    const used = this.budget.get(`user ${grant.login}`) ?? { core: 0 };
    this.budget.set(`user ${grant.login}`, used);
    const limit = () => ({
      'x-ratelimit-limit': '5000',
      'x-ratelimit-used': String(grant.exhausted ? 5000 : used.core),
      'x-ratelimit-remaining': String(grant.exhausted ? 0 : 5000 - used.core),
      'x-ratelimit-reset': String(Math.floor(this.clock() / 1000) + 3600),
      'x-ratelimit-resource': 'core'
    });
    const scopes = grant.scopes === null ? {} : { 'x-oauth-scopes': grant.scopes };
    const send = (status, data, headers = {}) => {
      record.status = status;
      res.writeHead(status, { 'content-type': 'application/json', ...scopes, ...limit(), ...headers });
      res.end(JSON.stringify(data));
    };
    const answer = (body, link) => {
      const text = JSON.stringify(body);
      const etag = etagOf(text);
      if (req.headers['if-none-match'] === etag) {
        // As GitHub: no X-OAuth-Scopes with a 304.
        record.status = 304;
        res.writeHead(304, { etag, ...limit() });
        res.end();
        return;
      }
      used.core++;
      send(200, body, { etag, ...(link ? { link } : {}) });
    };
    if (grant.exhausted) return send(403, { message: 'API rate limit exceeded for user ID 1.' });
    const match = /^\/(?:(?:users|orgs)\/([^/]+)|user\/(\d+))\/projectsV2\/(\d+)(\/fields|\/items(?:\/(\d+))?)?$/.exec(url.pathname);
    if (req.method !== 'GET' || !match) return send(404, { message: 'Not Found' });
    const board = match[1]
      ? this.boards.get(`${match[1]}/${match[3]}`.toLowerCase())
      : [...this.boards.values()].find(b => String(b.ownerId) === match[2] && String(b.number) === match[3]);
    if (!board) return send(404, { message: 'Not Found' });
    // GitHub's Link headers name a user's board by the owner's ID.
    const linkTo = params => {
      const next = new URL(url);
      if (board.ownerType === 'User') next.pathname = next.pathname.replace(/^\/users\/[^/]+\//, `/user/${board.ownerId}/`);
      for (const [name, value] of Object.entries(params)) next.searchParams.set(name, value);
      return `<${next.href}>; rel="next"`;
    };
    const size = Math.min(Number(url.searchParams.get('per_page') || 30), this.maxPageSize);
    const start = Number(url.searchParams.get('after') ? Buffer.from(url.searchParams.get('after'), 'base64url').toString() : 0);
    const after = String(start + size);
    const cursor = Buffer.from(after).toString('base64url');
    if (!match[4]) {
      return answer({ id: board.number, node_id: board.nodeId, number: board.number, title: 'A board',
        owner: { login: board.owner, id: board.ownerId, type: board.ownerType } });
    }
    if (match[4] === '/fields') {
      return answer(board.fields.slice(start, start + size), start + size < board.fields.length ? linkTo({ after: cursor }) : undefined);
    }
    const fieldIds = (url.searchParams.get('fields') || '').split(',').filter(Boolean);
    const json = item => this.itemJson(board, item, fieldIds, { content: !grant.contentless && grant.scopes?.split(',').map(s => s.trim()).includes('repo') });
    if (match[5]) {
      const item = board.items.find(i => String(i.id) === match[5]);
      return item ? answer(json(item)) : send(404, { message: 'Not Found' });
    }
    const listed = board.items.filter(item => this.matches(board, item, url.searchParams.get('q') || ''));
    return answer(listed.slice(start, start + size).map(json), start + size < listed.length ? linkTo({ after: cursor }) : undefined);
  }

  verifyJwt(header) {
    const jwt = /^Bearer (.+)$/.exec(header || '')?.[1];
    if (!jwt) return null;
    const [head, payload, signature] = jwt.split('.');
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
    const app = this.apps.get(String(claims.iss));
    if (!app) return null;
    const ok = createVerify('RSA-SHA256').update(`${head}.${payload}`).verify(app.publicKey, signature, 'base64url');
    return ok ? app : null;
  }

  async handle(req, res) {
    const url = new URL(req.url, this.url);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? Buffer.concat(chunks).toString() : '';
    const auth = req.headers.authorization || '';
    const token = /^Bearer (ghs_\S+)$/.exec(auth)?.[1] ?? null;
    const classic = /^Bearer (ghp_\S+)$/.exec(auth)?.[1] ?? null;
    const userToken = /^Bearer (ghu_\S+)$/.exec(auth)?.[1] ?? null;
    const record = {
      method: req.method, path: url.pathname, search: url.search, auth, token, classic, userToken,
      installation: token ? this.tokens.get(token)?.installationId : undefined,
      ifNoneMatch: req.headers['if-none-match'], body, status: 0
    };
    this.requests.push(record);
    const send = (status, data, headers = {}) => {
      record.status = status;
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(data === undefined ? '' : JSON.stringify(data));
    };

    if (this.failNext) {
      const fail = this.failNext;
      this.failNext = null;
      send(fail.status, { message: fail.message }, fail.headers);
      return;
    }

    // --- App endpoints, with the App's JWT ---
    if (url.pathname.startsWith('/app') || /^\/(orgs|users)\/[^/]+\/installation$/.test(url.pathname)) {
      const app = this.verifyJwt(auth);
      if (!app) return send(401, { message: 'A JSON web token could not be decoded' });
      if (url.pathname === '/app') return send(200, { id: app.id, slug: app.slug });
      const install = /^\/(orgs|users)\/([^/]+)\/installation$/.exec(url.pathname);
      if (install) {
        const found = this.installations.get(`${app.id} ${install[2].toLowerCase()}`);
        const kind = found?.type === 'User' ? 'users' : 'orgs';
        if (!found || kind !== install[1]) return send(404, { message: 'Not Found' });
        return send(200, { id: found.id, account: { login: found.account, type: found.type }, permissions: found.permissions });
      }
      const mint = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(url.pathname);
      if (mint && req.method === 'POST') {
        const found = [...this.installations.values()].find(i => String(i.id) === mint[1] && i.appId === String(app.id));
        if (!found) return send(404, { message: 'Not Found' });
        const { permissions: requested, repositories } = body ? JSON.parse(body) : {};
        if (repositories && !repositories.every(name => includesName(found.repositories, name))) {
          return send(422, { message: 'There is at least one repository that does not exist or is not accessible to the parent installation.' });
        }
        const value = `ghs_${found.id}_${++this.tokenCount}`;
        this.tokens.set(value, { installationId: found.id, permissions: requested ?? found.permissions, repositories });
        return send(201, { token: value, expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: requested ?? found.permissions });
      }
      return send(404, { message: 'Not Found' });
    }

    if (classic) return this.handleClassic(req, res, url, record, this.classicTokens.get(classic));

    // --- Installation endpoints, and a person's through their App ---
    const person = userToken ? this.userTokens.get(userToken) : null;
    const grant = person ? { person, permissions: { issues: 'write' } } : token ? this.tokens.get(token) : null;
    if (!grant) return send(401, { message: 'Bad credentials' });
    // The installation a request on an account goes through: a token's own, or a person's App's there.
    const installationFor = account => (person
      ? this.installationOf(person.appId, account)
      : [...this.installations.values()].find(i => i.id === grant.installationId));
    const budgetKey = person ? `user ${person.login}` : grant.installationId;
    const used = this.budget.get(budgetKey) ?? { core: 0, graphql: 0 };
    this.budget.set(budgetKey, used);
    const resource = url.pathname === '/graphql' ? 'graphql' : 'core';
    const limitHeaders = () => ({
      'x-ratelimit-limit': '5000',
      'x-ratelimit-used': String(used[resource]),
      'x-ratelimit-remaining': String(5000 - used[resource]),
      'x-ratelimit-reset': String(Math.floor(this.clock() / 1000) + 3600),
      'x-ratelimit-resource': resource
    });

    const reaches = name => !grant.repositories || includesName(grant.repositories, name);
    const repository = /^\/repos\/[^/]+\/([^/]+)/.exec(url.pathname)?.[1];
    if (repository && !reaches(repository)) return send(404, { message: 'Not Found' });

    if (url.pathname === '/graphql') {
      used.graphql++;
      const { query, variables } = JSON.parse(body);
      if (query.includes('planningStatuses')) {
        const statuses = this.planningStatuses.get(`${variables.owner}/${variables.repo}`) ?? [];
        const start = Number(variables.after ?? 0);
        const end = start + Math.min(variables.first, this.maxPageSize);
        const connection = { nodes: statuses.slice(start, end), pageInfo: { hasNextPage: end < statuses.length, endCursor: String(end) } };
        return send(200, { data: { repository: { planningStatuses: connection } } }, limitHeaders());
      }
      if (query.includes('setIssueStatus')) {
        const entry = [...this.issues].find(([, issue]) => issue.node_id === variables.issueId);
        const status = this.planningStatuses.get(entry?.[0].split('#')[0])?.find(s => s.id === variables.statusId);
        if (!status || grant.permissions.issues !== 'write') return send(403, { message: 'Cannot set this status' });
        const issue = entry[1];
        issue.status = status;
        return send(200, { data: { setIssueStatus: { issue: { id: issue.node_id } } } }, limitHeaders());
      }
      if (query.includes('... on Issue { url }')) {
        const issue = [...this.issues].find(([ref, i]) => i.node_id === variables.id && !i.pull_request && reaches(/\/([^#]+)#/.exec(ref)[1]))?.[1];
        return send(200, { data: { node: issue ? { url: issue.html_url } : null } }, limitHeaders());
      }
      if (/projectItems/.test(query)) {
        const ref = variables.issueUrl.replace('https://github.com/', '').replace('/issues/', '#');
        const nodes = [];
        for (const board of this.boards.values()) {
          for (const item of board.items) {
            if (item.ref === ref) nodes.push({ id: item.node_id, fullDatabaseId: String(item.id), project: { id: board.nodeId } });
          }
        }
        return send(200, { data: { resource: this.issues.has(ref) ? { projectItems: { nodes } } : null } }, limitHeaders());
      }
      return send(200, { data: {} }, limitHeaders());
    }

    const labelPath = /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/labels(?:\/(.+))?$/.exec(url.pathname);
    if (labelPath && ['POST', 'DELETE'].includes(req.method)) {
      if (grant.permissions.issues !== 'write') return send(403, { message: 'Issues write required' });
      const issue = this.issues.get(`${labelPath[1]}#${labelPath[2]}`);
      if (!issue) return send(404, { message: 'Issue not found' });
      const names = issue.labels.map(label => label.name);
      if (req.method === 'POST') {
        for (const name of JSON.parse(body).labels) {
          if (!names.some(n => n.toLowerCase() === name.toLowerCase())) issue.labels.push({ name });
        }
      } else {
        const name = decodeURIComponent(labelPath[3]).toLowerCase();
        issue.labels = issue.labels.filter(label => label.name.toLowerCase() !== name);
      }
      used.core++;
      return send(200, issue.labels, limitHeaders());
    }

    if (!['GET', 'HEAD'].includes(req.method)) {
      const denied = () => send(403, { message: 'Resource not accessible by integration' });
      const account = /^\/repos\/([^/]+)\//.exec(url.pathname)?.[1];
      const installation = installationFor(account);
      if (grant.permissions?.issues !== 'write' || !installation) return denied();
      const post = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)\/comments$/.exec(url.pathname);
      if (req.method === 'POST' && post && installation.account === post[1]) {
        const ref = `${post[1]}/${post[2]}#${post[3]}`;
        if (!this.issues.has(ref)) return send(404, { message: 'Not Found' });
        const app = this.apps.get(installation.appId);
        const comment = this.addComment(ref, {
          body: JSON.parse(body).body, appId: app.id,
          user: person ? { login: person.login, type: 'User' } : { login: `${app.slug}[bot]`, type: 'Bot' }
        });
        return send(201, comment, limitHeaders());
      }
      const del = /^\/repos\/([^/]+)\/([^/]+)\/issues\/comments\/(\d+)$/.exec(url.pathname);
      if (req.method === 'DELETE' && del && installation.account === del[1]) {
        for (const [ref, comments] of this.comments) {
          if (!ref.startsWith(`${del[1]}/${del[2]}#`)) continue;
          const index = comments.findIndex(c => c.id === Number(del[3]));
          if (index < 0) continue;
          comments.splice(index, 1);
          return send(204, undefined, limitHeaders());
        }
        return send(404, { message: 'Not Found' });
      }
      return denied();
    }

    const answer = data => {
      const text = JSON.stringify(data.body);
      const etag = etagOf(text);
      if (req.headers['if-none-match'] === etag) {
        record.status = 304;
        res.writeHead(304, { etag, ...limitHeaders() });
        res.end();
        return;
      }
      used.core++;
      record.status = 200;
      res.writeHead(200, { 'content-type': 'application/json', etag, ...(data.link ? { link: data.link } : {}), ...limitHeaders() });
      res.end(text);
    };

    const paged = (items, wrap = page => page) => {
      const size = Math.min(Number(url.searchParams.get('per_page') ?? 30), this.maxPageSize);
      const page = Number(url.searchParams.get('page') ?? 1);
      const next = new URL(url);
      next.searchParams.set('page', page + 1);
      return answer({ body: wrap(items.slice((page - 1) * size, page * size)),
        link: page * size < items.length ? `<${next.href}>; rel="next"` : undefined });
    };
    if (url.pathname === '/installation/repositories') {
      if (person) return send(403, { message: 'You must authenticate with an installation access token in order to list repositories for an installation.' });
      const install = [...this.installations.values()].find(i => i.id === grant.installationId);
      const repos = install.repositories.filter(reaches).map(name => ({ name, owner: { login: install.account } }));
      return paged(repos, repositories => ({ total_count: repos.length, repositories }));
    }

    if (person && url.pathname === '/user') {
      return answer({ body: { id: person.id, login: person.login, type: 'User' } });
    }
    if (person && url.pathname === '/user/installations') {
      const app = this.apps.get(String(person.appId));
      const found = [...this.installations.values()]
        .filter(i => i.appId === String(person.appId) && this.reachable(person, i).length > 0)
        .map(i => ({ id: i.id, app_id: Number(i.appId), app_slug: app.slug, account: { login: i.account, type: i.type } }));
      return paged(found, installations => ({ total_count: found.length, installations }));
    }
    const userRepos = /^\/user\/installations\/(\d+)\/repositories$/.exec(url.pathname);
    if (person && userRepos) {
      const install = [...this.installations.values()].find(i => String(i.id) === userRepos[1] && i.appId === String(person.appId));
      if (!install) return send(404, { message: 'Not Found' });
      const repos = this.reachable(person, install).map(name => ({ name, owner: { login: install.account } }));
      return paged(repos, repositories => ({ total_count: repos.length, repositories }));
    }

    const repoIssues = /^\/repos\/([^/]+\/[^/]+)\/issues$/.exec(url.pathname);
    if (repoIssues) {
      // As for a private repository: invisible outside the token's installation,
      // and to a person outside what they reach of it.
      const [repoOwner, repoName] = repoIssues[1].split('/');
      const install = installationFor(repoOwner);
      const visible = install ? (person ? this.reachable(person, install) : install.repositories) : [];
      if (!install || install.account.toLowerCase() !== repoOwner.toLowerCase() || !visible.some(name => name.toLowerCase() === repoName.toLowerCase())) {
        return send(404, { message: 'Not Found' });
      }
      const state = url.searchParams.get('state') ?? 'open';
      const assignee = url.searchParams.get('assignee');
      const labels = url.searchParams.get('labels')?.toLowerCase().split(',') ?? [];
      const issues = [...this.issues.keys()].filter(ref => ref.startsWith(`${repoIssues[1]}#`)).map(ref => this.issueContent(ref));
      return paged(issues.filter(issue => (state === 'all' || issue.state === state)
        && (!assignee || issue.assignees.some(user => user.login === assignee))
        && labels.every(name => issue.labels.some(label => label.name.toLowerCase() === name))));
    }

    const boardMatch = /^\/(orgs|users)\/([^/]+)\/projectsV2\/(\d+)(\/fields|\/items(?:\/(\d+))?)$/.exec(url.pathname);
    if (boardMatch) {
      const board = this.boards.get(`${boardMatch[2]}/${boardMatch[3]}`.toLowerCase());
      if (!board) return send(404, { message: 'Not Found' });
      // GitHub gives Apps no permission for a board of a user account.
      if (board.ownerType === 'User') return send(403, { message: 'Resource not accessible by integration' });
      if (boardMatch[4] === '/fields') return answer({ body: board.fields });
      const fieldIds = (url.searchParams.get('fields') || '').split(',').filter(Boolean);
      if (boardMatch[5]) {
        const item = board.items.find(i => String(i.id) === boardMatch[5]);
        return item ? answer({ body: this.itemJson(board, item, fieldIds) }) : send(404, { message: 'Not Found' });
      }
      const q = url.searchParams.get('q') || '';
      const listed = board.items.filter(item => this.matches(board, item, q));
      const perPage = Number(url.searchParams.get('per_page') || 30);
      const start = Number(url.searchParams.get('after') ? Buffer.from(url.searchParams.get('after'), 'base64url').toString() : 0);
      const page = listed.slice(start, start + perPage).map(item => this.itemJson(board, item, fieldIds));
      let link;
      if (start + perPage < listed.length) {
        const next = new URL(url);
        next.searchParams.set('after', Buffer.from(String(start + perPage)).toString('base64url'));
        link = `<${next.href}>; rel="next"`;
      }
      return answer({ body: page, link });
    }

    const issueMatch = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)(\/comments|\/parent|\/dependencies\/blocked_by)?$/.exec(url.pathname);
    if (issueMatch) {
      const ref = `${issueMatch[1]}/${issueMatch[2]}#${issueMatch[3]}`;
      if (!this.issues.has(ref)) return send(404, { message: 'Not Found' });
      if (!issueMatch[4]) return answer({ body: this.issueContent(ref) });
      if (issueMatch[4] === '/comments') return answer(await this.commentPage(ref, url, grant.installationId));
      if (issueMatch[4] === '/parent') {
        const parentUrl = this.issues.get(ref).parent_issue_url;
        const parentRef = parentUrl?.replace(`${this.url}/repos/`, '').replace('/issues/', '#');
        return parentRef ? answer({ body: this.issueContent(parentRef) }) : send(404, { message: 'Not Found' });
      }
      return answer({ body: (this.blockedBy.get(ref) ?? []).map(other => this.issueContent(other)) });
    }

    const pulls = /^\/repos\/([^/]+)\/([^/]+)\/pulls$/.exec(url.pathname);
    if (pulls) return answer({ body: [{ number: 7, state: 'open' }] });
    const user = /^\/users\/([^/]+)$/.exec(url.pathname);
    if (user) {
      // An account the fake knows keeps its kind; any other is a user.
      const login = user[1].toLowerCase();
      const type = [...this.installations.values()].find(i => i.account.toLowerCase() === login)?.type
        ?? [...this.boards.values()].find(b => b.owner.toLowerCase() === login)?.ownerType ?? 'User';
      return answer({ body: { login: user[1], type } });
    }
    return send(404, { message: 'Not Found' });
  }
}

// Only when this file is the one under test, not when another test imports it.
if (fileURLToPath(import.meta.url) === process.argv[1]) describe('FakeGitHub', () => {
  const github = new FakeGitHub();
  after(() => github.stop());

  it('answers an unchanged read with a 304 that spends no primary budget', async () => {
    await github.start();
    const { publicKey } = appKeyPair();
    github.addApp({ id: 1, slug: 'fixture', publicKey });
    github.install({ appId: 1, id: 11, account: 'org-a' });
    github.tokens.set('ghs_test', { installationId: 11 });
    github.addIssue('org-a/repo#1');
    const get = headers => fetch(`${github.url}/repos/org-a/repo/issues/1`, { headers: { authorization: 'Bearer ghs_test', ...headers } });
    const first = await get();
    const etag = first.headers.get('etag');
    const used = first.headers.get('x-ratelimit-used');
    const second = await get({ 'if-none-match': etag });
    assert.strictEqual(second.status, 304);
    assert.strictEqual(second.headers.get('x-ratelimit-used'), used);
  });
});
