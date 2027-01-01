/**
 * App mode end to end against a fake GitHub: pro's MCP server as the
 * workspace App, through its lanes. No person's token exists here and
 * nothing is written to GitHub.
 */

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FakeGitHub, appKeyPair } from './fake-github.test.js';

// An extra board on a user account, read when the modules load.
process.env.PRO_APP_ID = '41';
process.env.PRO_EXTRA_BOARDS = JSON.stringify({
  mine: { id: 'PVT_userboard', number: 5, owner: 'octocat', name: 'My Board' },
  labels: { kind: 'issues', owner: 'user-a', labels: { 'Up Next': 'up-next', Waiting: 'on-hold' } },
  statuses: { kind: 'issues', owner: 'user-a', repositories: ['repo-a', 'repo-b'], signal: 'status' },
  unreadable: { kind: 'issues', owner: 'user-a', repositories: ['repo-a', 'repo-x'] },
  uninstalled: { kind: 'issues', owner: 'user-z' }
});
delete process.env.GITHUB_API_TOKEN;

const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
const { createMCPServer, PRIORITY_META_KEY } = await import('../mcp/server.js');
const { tools } = await import('../mcp/tools.js');
const { AppMode, appModeConfigFromEnv } = await import('./app-mode.js');
const { startLaneServer, parseLaneAddress } = await import('./lane-server.js');

const ROADMAP = { owner: 'giantswarm', number: 273, nodeId: 'PVT_kwDOAHNM9M4ABvWx' };
const option = (id, raw) => ({ id, name: { raw, html: raw }, description: { raw: '', html: '' }, color: 'GRAY' });
const FIELDS = [
  { id: 1, name: 'Title', data_type: 'title' },
  { id: 2, name: 'Status', data_type: 'single_select', options: [option('s1', 'Backlog 📦'), option('s2', 'Up Next ➡️'), option('s3', 'In Progress ⛏️')] },
  { id: 3, name: 'Team', data_type: 'single_select', options: [option('t1', 'Hornet🐝'), option('t2', 'Honey Badger')] },
  { id: 4, name: 'Kind', data_type: 'single_select', options: [option('k1', 'Story 📑'), option('k2', 'Task 🗒️'), option('k3', 'Feature 💫'), option('k4', 'Bug 🐞'), option('k5', 'Epic 🎯')] },
  { id: 5, name: 'Priority', data_type: 'single_select', options: [option('p0', 'P0'), option('p1', 'P1'), option('p2', 'P2')] },
  { id: 6, name: 'Severity', data_type: 'single_select', options: [option('v1', 'High'), option('v2', 'Low')] }
];
const UP_NEXT = { filters: { Team: 'Hornet🐝', Status: 'Up Next ➡️', Kind: 'Story 📑,Task 🗒️,Feature 💫,Bug 🐞' }, limit: 0 };

let github;
let dir;
const apps = {};

async function app(id, slug) {
  const { publicKey, privateKey } = appKeyPair();
  github.addApp({ id, slug, publicKey });
  const keyFile = join(dir, `${slug}.pem`);
  await writeFile(keyFile, privateKey, { mode: 0o600 });
  apps[slug] = { id, keyFile };
  return apps[slug];
}

function appModeFor(slug, options = {}) {
  return new AppMode({ appId: apps[slug].id, privateKeyFile: apps[slug].keyFile, homeOwner: 'giantswarm', organization: slug.replace(/-app$/, ''), apiUrl: github.url, ...options });
}

async function connect(appMode) {
  const server = createMCPServer({ appMode });
  const client = new Client({ name: 'test', version: '0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return client;
}

describe('App mode', () => {
  let roadmap;

  before(async () => {
    github = await new FakeGitHub().start();
    dir = await mkdtemp(join(tmpdir(), 'pro-app-mode-'));
    await app(41, 'org-a-app');
    await app(42, 'org-b-app');
    github.install({ appId: 41, id: 4101, account: 'giantswarm', permissions: { issues: 'write', organization_projects: 'read', metadata: 'read', pull_requests: 'write', workflows: 'write' } });
    github.install({ appId: 42, id: 4201, account: 'giantswarm' });
    github.install({ appId: 41, id: 4102, account: 'octocat', type: 'User', permissions: { organization_projects: 'read', issues: 'write' } });

    roadmap = github.addBoard({ ...ROADMAP, fields: FIELDS });
    for (let n = 1; n <= 103; n++) {
      github.addIssue(`giantswarm/roadmap#${n}`);
      github.addItem(roadmap, `giantswarm/roadmap#${n}`, { Status: 'Up Next ➡️', Team: 'Hornet🐝', Kind: 'Story 📑', Priority: 'P1' });
    }
    github.addIssue('giantswarm/roadmap#200');
    github.addItem(roadmap, 'giantswarm/roadmap#200', { Status: 'Backlog 📦', Team: 'Hornet🐝', Kind: 'Story 📑' });
    github.addIssue('giantswarm/roadmap#201');
    github.addItem(roadmap, 'giantswarm/roadmap#201', { Status: 'Up Next ➡️', Team: 'Honey Badger', Kind: 'Story 📑' });
  });

  after(async () => {
    await github.stop();
    await rm(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    github.requests = [];
  });

  it('lists the board as the App from the board filter, with structured entries', async () => {
    const client = await connect(appModeFor('org-a-app'));
    const result = await client.callTool({ name: 'list_issues', arguments: { board: 'roadmap', ...UP_NEXT } });
    assert.strictEqual(result.isError, undefined, result.content?.[0]?.text);
    const value = result.structuredContent;
    assert.strictEqual(value.count, 103);
    assert.deepStrictEqual(JSON.parse(result.content[0].text), value);
    const first = value.issues[0];
    assert.strictEqual(first.issue, 'https://github.com/giantswarm/roadmap/issues/1');
    assert.strictEqual(first.status, 'Up Next ➡️');
    assert.strictEqual(first.closed, false);
    assert.strictEqual(first.claim, null);
    assert.strictEqual(first.assignee, '');
    assert.deepStrictEqual(first.priority, { name: 'P1', index: 1 });
    assert.strictEqual(first.updatedAt, '2026-11-21T00:00:00Z', 'the later of issue and item update');

    // Every GitHub call was the App's: JWT for App endpoints, the
    // installation's token for the rest, never a person's.
    for (const request of github.requests) {
      if (request.path.startsWith('/app') || request.path.endsWith('/installation')) {
        assert.match(request.auth, /^Bearer ey/, `${request.method} ${request.path}`);
      } else {
        assert.strictEqual(request.installation, 4101, `${request.method} ${request.path} carried ${request.auth}`);
      }
    }
    const items = github.requestsTo(/^GET \/orgs\/giantswarm\/projectsV2\/273\/items$/);
    assert.strictEqual(items.length, 2, 'two pages of 100');
    assert.strictEqual(new URLSearchParams(items[0].search).get('q'),
      'team:"Hornet🐝" status:"Up Next ➡️" kind:"Story 📑","Task 🗒️","Feature 💫","Bug 🐞"');
    const mint = github.requestsTo(/^POST \/app\/installations\/4101\/access_tokens$/)[0];
    assert.deepStrictEqual(JSON.parse(mint.body).permissions, { issues: 'read', organization_projects: 'read', metadata: 'read', pull_requests: 'read' },
      'with writes off the token can only read; workflows has no read level and is left out');
    assert.ok(result._meta.nextPollMs >= 10_000);
    assert.deepStrictEqual(result._meta.github, { rest: 3, graphql: 0 }, 'fields and two pages');
  });

  it('answers an unchanged board from 304s that cost no primary budget', async () => {
    const client = await connect(appModeFor('org-a-app'));
    await client.callTool({ name: 'list_issues', arguments: UP_NEXT });
    const before = github.budget.get(4101).core;
    github.requests = [];

    const again = await client.callTool({ name: 'list_issues', arguments: UP_NEXT });
    assert.strictEqual(again.structuredContent.count, 103);
    const pages = github.requestsTo(/projectsV2\/273\/items$/);
    assert.deepStrictEqual(pages.map(p => p.status), [304, 304]);
    assert.ok(pages.every(p => p.ifNoneMatch), 'conditional');
    assert.strictEqual(github.budget.get(4101).core, before, 'no primary budget spent');
    assert.strictEqual(github.requestsTo(/\/fields$/).length, 0, 'the field list is reused');
    assert.strictEqual(github.requestsTo(/access_tokens$/).length, 0, 'the token is reused, not minted per call');
  });

  it('reads the issue by its URL: Status, priority, parent, open blockers and the claim', async () => {
    const ref = 'giantswarm/roadmap#300';
    github.addIssue('giantswarm/epics#1', { assignees: [{ login: 'epic-owner' }] });
    github.addIssue('giantswarm/roadmap#301', { state: 'open', title: 'Open blocker' });
    github.addIssue('giantswarm/roadmap#302', { state: 'closed', title: 'Closed blocker' });
    github.addIssue(ref, {
      parent_issue_url: `${github.url}/repos/giantswarm/epics/issues/1`,
      issue_dependencies_summary: { blocked_by: 1, total_blocked_by: 2, blocking: 0, total_blocking: 0 }
    });
    github.blockedBy.set(ref, ['giantswarm/roadmap#301', 'giantswarm/roadmap#302']);
    github.addItem(roadmap, ref, { Status: 'In Progress ⛏️', Priority: 'P0' }, { id: 7300 });
    // A person copying a marker, then two Apps' claims: the lowest App comment wins.
    github.addComment(ref, { body: '<!-- pro-claim {"installation":4101,"organization":"org-a"} -->' });
    github.addComment(ref, { body: 'Claimed.\n<!-- pro-claim {"installation":4201,"organization":"org-b","runner":"r9","host":"h9"} -->', user: { login: 'org-b-app[bot]', type: 'Bot' }, appId: 42 });
    github.addComment(ref, { body: '<!-- pro-claim {"installation":4101,"organization":"org-a","runner":"r1","host":"h1"} -->', user: { login: 'org-a-app[bot]', type: 'Bot' }, appId: 41 });

    const client = await connect(appModeFor('org-a-app'));
    const result = await client.callTool({ name: 'get_issue_details', arguments: { issueUrl: `https://github.com/${ref.replace('#', '/issues/')}` } });
    assert.strictEqual(result.isError, undefined, result.content?.[0]?.text);
    const issue = result.structuredContent;
    assert.strictEqual(issue.issue, 'https://github.com/giantswarm/roadmap/issues/300');
    assert.strictEqual(issue.itemId, 'PVTI_7300');
    assert.strictEqual(issue.status, 'In Progress ⛏️');
    assert.deepStrictEqual(issue.priority, { name: 'P0', index: 0 });
    assert.deepStrictEqual(issue.parent, { issue: 'https://github.com/giantswarm/epics/issues/1', assignee: 'epic-owner' });
    assert.deepStrictEqual(issue.openBlockedBy, [{ issue: 'https://github.com/giantswarm/roadmap/issues/301', title: 'Open blocker' }]);
    assert.strictEqual(issue.claim.ours, false);
    assert.strictEqual(issue.claim.organization, 'org-b');
    assert.strictEqual(issue.claim.runner, 'r9');
    assert.strictEqual(issue.claim.claims, 2, 'the person\'s marker does not count');
    assert.strictEqual(issue.closedByApp, false);
    assert.strictEqual(github.requestsTo(/^POST \/graphql$/).length, 1, 'the item number, once');

    // The next poll: no GraphQL, nothing re-read in full, comments not re-read.
    github.requests = [];
    const again = await client.callTool({ name: 'get_issue_details', arguments: { issueUrl: 'giantswarm/roadmap#300' } });
    assert.deepStrictEqual(again.structuredContent, issue);
    assert.strictEqual(github.requestsTo(/^POST \/graphql$/).length, 0);
    assert.strictEqual(github.requestsTo(/\/comments$/).length, 0);
    assert.ok(github.requests.every(r => r.status === 304), github.requests.map(r => `${r.path} ${r.status}`).join(', '));
  });

  it('says ours for its own claim, and closedByApp when its App closed the issue', async () => {
    const ref = 'giantswarm/roadmap#310';
    github.addIssue(ref, { state: 'closed', closed_by: { login: 'org-a-app[bot]', type: 'Bot' } });
    github.addItem(roadmap, ref, { Status: 'Up Next ➡️' });
    github.addComment(ref, { body: '<!-- pro-claim {"installation":4101,"organization":"org-a"} -->', user: { login: 'org-a-app[bot]', type: 'Bot' }, appId: 41 });
    const client = await connect(appModeFor('org-a-app'));
    const { structuredContent: issue } = await client.callTool({ name: 'get_issue_details', arguments: { issueUrl: ref } });
    assert.strictEqual(issue.claim.ours, true);
    assert.strictEqual(issue.closed, true);
    assert.strictEqual(issue.closedByApp, true);
    assert.strictEqual(issue.parent, null);
    assert.deepStrictEqual(issue.openBlockedBy, []);
  });

  it('keeps writes listed, with their write annotations, and refuses to run them', async () => {
    const client = await connect(appModeFor('org-a-app'));
    const { tools: listed } = await client.listTools();
    assert.strictEqual(listed.length, tools.length);
    assert.strictEqual(listed.find(t => t.name === 'update_issue_field').annotations.readOnlyHint, false);
    const result = await client.callTool({ name: 'update_issue_field', arguments: { issueUrl: 'giantswarm/roadmap#1', fieldName: 'Status', value: 'Done' } });
    assert.strictEqual(result.isError, true);
    assert.match(result.content[0].text, /Writes are off/);
    assert.strictEqual(github.requests.length, 0, 'no GitHub call at all');
  });

  it('takes the priority class from the call\'s _meta', async () => {
    const client = await connect(appModeFor('org-a-app'));
    const bad = await client.callTool({ name: 'list_issues', arguments: UP_NEXT, _meta: { [PRIORITY_META_KEY]: 'urgent' } });
    assert.strictEqual(bad.isError, true);
    assert.match(bad.content[0].text, /Unknown priority class 'urgent'/);
    const good = await client.callTool({ name: 'list_issues', arguments: UP_NEXT, _meta: { [PRIORITY_META_KEY]: 'starting' } });
    assert.strictEqual(good.isError, undefined);
  });

  it('never shares a token, cache entry or queue between two workspace App installations', async () => {
    const appA = appModeFor('org-a-app');
    const appB = appModeFor('org-b-app');
    const a = await connect(appA);
    const b = await connect(appB);
    await a.callTool({ name: 'list_issues', arguments: UP_NEXT });
    const aRequests = github.requests.filter(r => r.token);
    github.requests = [];
    await b.callTool({ name: 'list_issues', arguments: UP_NEXT });
    const bRequests = github.requests.filter(r => r.token);
    assert.ok(aRequests.every(r => r.installation === 4101));
    assert.ok(bRequests.every(r => r.installation === 4201));
    assert.ok(bRequests.every(r => !r.ifNoneMatch), 'the second installation starts with an empty cache');
    const [laneA] = appA.lanes.values();
    const [laneB] = appB.lanes.values();
    assert.notStrictEqual(laneA, laneB);

    // One App rate-limited: the other's lane goes on.
    github.failNext = { status: 429, message: 'secondary rate limit', headers: { 'retry-after': '60' } };
    appA.fieldsCache.clear();
    const limited = await a.callTool({ name: 'list_issues', arguments: UP_NEXT });
    assert.strictEqual(limited.isError, true);
    assert.ok(laneA.state().pausedForMs > 0);
    const other = await b.callTool({ name: 'list_issues', arguments: UP_NEXT });
    assert.strictEqual(other.isError, undefined);
    assert.strictEqual(laneB.state().pausedForMs, 0);
  });

  it('asks for a board on a user account under /users, which GitHub refuses an App', async () => {
    const mine = github.addBoard({ owner: 'octocat', number: 5, nodeId: 'PVT_userboard', fields: FIELDS, ownerType: 'User', ownerId: 583231 });
    github.addIssue('octocat/notes#1');
    github.addItem(mine, 'octocat/notes#1', { Status: 'Backlog 📦' });
    const client = await connect(appModeFor('org-a-app'));
    const result = await client.callTool({ name: 'list_issues', arguments: { board: 'mine' } });
    assert.strictEqual(result.isError, true);
    assert.match(result.content[0].text, /HTTP 403 Resource not accessible by integration/);
    const reads = github.requestsTo(/projectsV2/);
    assert.ok(reads.length > 0 && reads.every(r => r.path.startsWith('/users/octocat/projectsV2/5') && r.installation === 4102));
  });
});

describe('issue claim tools', () => {
  const issueUrl = 'user-a/repo-a#1';
  const ours = {
    body: '<!-- pro-claim {"installation":4102,"organization":"org-a"} -->',
    user: { login: 'org-a-app[bot]', type: 'Bot' }, appId: 41
  };
  const foreign = {
    body: '<!-- pro-claim {"installation":4202,"organization":"org-b"} -->',
    user: { login: 'org-b-app[bot]', type: 'Bot' }, appId: 42
  };
  const claimApp = options => appModeFor('org-a-app', { homeOwner: 'org-a', writes: true, ...options });

  before(async () => {
    github = await new FakeGitHub().start();
    dir = await mkdtemp(join(tmpdir(), 'pro-claims-'));
    await app(41, 'org-a-app');
    await app(42, 'org-b-app');
    github.install({ appId: 42, id: 4202, account: 'user-a', type: 'User' });
    github.install({ appId: 41, id: 4101, account: 'org-a' });
    github.install({ appId: 41, id: 4102, account: 'user-a', type: 'User' });
  });
  beforeEach(() => {
    github.requests = [];
    github.comments.delete(issueUrl);
    github.addIssue(issueUrl);
  });
  after(async () => {
    await github.stop();
    await rm(dir, { recursive: true, force: true });
  });

  async function call(client, name, args = { issueUrl }) {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, result.content[0].text);
    assert.deepStrictEqual(JSON.parse(result.content[0].text), result.structuredContent);
    return result.structuredContent;
  }

  it('posts one marker through the repository installation and returns it again on retry', async () => {
    github.addComment(issueUrl, { body: ours.body, user: { login: 'user-a', type: 'User' } });
    const client = await connect(claimApp());
    const result = await call(client, 'claim_issue', {
      issueUrl: 'https://github.com/user-a/repo-a/issues/1', runner: 'runner-a', host: 'host-a'
    });
    const [post] = github.requestsTo(/^POST .*\/comments$/);
    assert.strictEqual(post.installation, 4102);
    const [person, comment] = github.comments.get(issueUrl);
    assert.match(comment.body, /Claimed by org-a's workspace\./);
    assert.match(comment.body, /<!-- pro-claim {"installation":4102,"organization":"org-a","runner":"runner-a","host":"host-a"} -->/);
    assert.deepStrictEqual(result, {
      won: true,
      claim: {
        ours: true, installation: 4102, organization: 'org-a', runner: 'runner-a', host: 'host-a',
        by: 'org-a-app[bot]', commentId: comment.id, commentUrl: comment.html_url, createdAt: comment.created_at, claims: 1
      }
    });
    assert.deepStrictEqual(await call(client, 'claim_issue'), result);
    assert.strictEqual(github.requestsTo(/^POST .*\/comments$/).length, 1);
    assert.deepStrictEqual(await call(client, 'unclaim_issue'), { removed: 1, claim: null });
    assert.deepStrictEqual(github.comments.get(issueUrl), [person]);
    assert.deepStrictEqual(await call(client, 'unclaim_issue'), { removed: 0, claim: null });
  });

  it('leaves an existing foreign winner in place', async () => {
    const winner = github.addComment(issueUrl, foreign);
    const result = await call(await connect(claimApp()), 'claim_issue');
    assert.strictEqual(result.won, false);
    assert.strictEqual(result.claim.commentId, winner.id);
    assert.strictEqual(result.claim.ours, false);
    assert.deepStrictEqual(github.requestsTo(/^(POST|DELETE) \/repos\//), []);
  });

  it('re-reads after posting and deletes its comment when a lower ID wins', async t => {
    const earlier = github.nextCommentId++;
    const addComment = github.addComment.bind(github);
    t.mock.method(github, 'addComment', (ref, comment) => {
      const posted = addComment(ref, comment);
      addComment(ref, { ...foreign, id: earlier });
      return posted;
    }, { times: 1 });
    const result = await call(await connect(claimApp()), 'claim_issue');
    assert.strictEqual(result.won, false);
    assert.strictEqual(result.claim.commentId, earlier);
    assert.strictEqual(result.claim.claims, 1);
    assert.deepStrictEqual(github.comments.get(issueUrl).map(c => c.id), [earlier]);
    assert.deepStrictEqual(github.requestsTo(/\/issues\//).map(r => r.method), ['GET', 'POST', 'GET', 'DELETE']);
  });

  it('withdraws only its redundant post when an earlier claim from the same App wins', async t => {
    const winner = github.addComment(issueUrl, ours);
    const other = github.addComment(issueUrl, ours);
    t.mock.method(github, 'commentPage', () => ({ body: [] }), { times: 1 });
    const client = await connect(claimApp());
    const result = await call(client, 'claim_issue');
    assert.strictEqual(result.won, true);
    assert.strictEqual(result.claim.commentId, winner.id);
    assert.strictEqual(result.claim.claims, 2);
    assert.deepStrictEqual(await call(client, 'claim_issue'), result);
    assert.deepStrictEqual(github.comments.get(issueUrl), [winner, other]);
    assert.strictEqual(github.requestsTo(/^DELETE /).length, 1);
  });

  it('elects the lower ID when two Apps race and both first re-reads are stale', async t => {
    const clients = await Promise.all([
      connect(claimApp()), connect(appModeFor('org-b-app', { homeOwner: 'org-b', writes: true }))
    ]);
    const posts = t.mock.method(github, 'addComment');
    const page = github.commentPage.bind(github);
    const reads = new Map();
    const stale = new Set();
    let release;
    const bothStale = new Promise(resolve => { release = resolve; });
    t.mock.method(github, 'commentPage', async (ref, url, installation) => {
      const count = (reads.get(installation) ?? 0) + 1;
      reads.set(installation, count);
      if (count === 1) return { body: [] };
      if (count === 2) {
        stale.add(installation);
        if (stale.size === 2) release();
        await bothStale;
        return { body: [] };
      }
      return page(ref, url);
    });

    const [a, b] = await Promise.all(clients.map(client => call(client, 'claim_issue')));
    assert.strictEqual(posts.mock.callCount(), 2);
    const [lower, higher] = posts.mock.calls.map(c => c.result);
    assert.ok(lower.id < higher.id);
    const results = { 'org-a-app[bot]': a, 'org-b-app[bot]': b };
    assert.strictEqual(results[lower.user.login].won, true);
    assert.strictEqual(results[higher.user.login].won, false);
    assert.strictEqual(a.claim.commentId, lower.id);
    assert.strictEqual(b.claim.commentId, lower.id);
    assert.deepStrictEqual(github.comments.get(issueUrl), [lower]);
    assert.deepStrictEqual(github.requestsTo(/^DELETE /).map(r => r.path),
      [`/repos/user-a/repo-a/issues/comments/${higher.id}`]);
  });

  it('asks for a retry with the posted ID when the listing stays stale', async t => {
    const pages = t.mock.method(github, 'commentPage', () => ({ body: [] }));
    const client = await connect(claimApp());
    const result = await client.callTool({ name: 'claim_issue', arguments: { issueUrl } });
    const [posted] = github.comments.get(issueUrl);
    assert.strictEqual(result.isError, true);
    assert.match(result.content[0].text, /retry/i);
    assert.match(result.content[0].text, new RegExp(`\\b${posted.id}\\b`));
    assert.strictEqual(pages.mock.callCount(), 4, 'initial lookup and three confirmation attempts');
    pages.mock.restore();
    assert.strictEqual((await call(client, 'claim_issue')).claim.commentId, posted.id);
    assert.strictEqual(github.requestsTo(/^POST .*\/comments$/).length, 1);
  });

  for (const method of ['GET', 'DELETE']) {
    it(`removes leftover claims on retry after a failed ${method}`, async t => {
      const winner = github.addComment(issueUrl, foreign);
      t.mock.method(github, 'commentPage', () => ({ body: [] }), { times: 1 });
      const handle = github.handle.bind(github);
      let fail = true;
      t.mock.method(github, 'handle', (req, res) => {
        if (fail && req.method === method && github.comments.get(issueUrl).length === 2) {
          github.failNext = { status: 503, message: 'Temporarily unavailable' };
          fail = false;
        }
        return handle(req, res);
      });

      const client = await connect(claimApp());
      const failed = await client.callTool({ name: 'claim_issue', arguments: { issueUrl } });
      assert.strictEqual(failed.isError, true);
      const [, leftover] = github.comments.get(issueUrl);
      assert.match(failed.content[0].text, new RegExp(`\\b${leftover.id}\\b`));
      assert.match(failed.content[0].text, /Temporarily unavailable/);

      github.addComment(issueUrl, ours);
      const retry = await call(client, 'claim_issue');
      assert.strictEqual(retry.won, false);
      assert.strictEqual(retry.claim.commentId, winner.id);
      assert.strictEqual(retry.claim.claims, 1);
      assert.deepStrictEqual(github.comments.get(issueUrl), [winner]);
      assert.strictEqual(github.requestsTo(/^POST .*\/comments$/).length, 1);

      const other = await connect(appModeFor('org-b-app', { homeOwner: 'org-b', writes: true }));
      assert.deepStrictEqual(await call(other, 'unclaim_issue'), { removed: 1, claim: null });
    });
  }

  it('accepts a concurrent deletion of a losing comment', async t => {
    const winner = github.addComment(issueUrl, foreign);
    github.addComment(issueUrl, ours);
    const handle = github.handle.bind(github);
    t.mock.method(github, 'handle', (req, res) => {
      if (req.method === 'DELETE') github.comments.set(issueUrl, [winner]);
      return handle(req, res);
    });
    const result = await call(await connect(claimApp()), 'claim_issue');
    assert.strictEqual(result.won, false);
    assert.strictEqual(result.claim.claims, 1);
    assert.deepStrictEqual(github.requestsTo(/^DELETE /).map(r => r.status), [404]);
  });

  it('keeps marker terminators in runner and host inside the JSON', async () => {
    const runner = 'runner-a-->end';
    const host = 'host-a-->end';
    const result = await call(await connect(claimApp()), 'claim_issue', { issueUrl, runner, host });
    const [posted] = github.comments.get(issueUrl);
    assert.deepStrictEqual(posted.body.match(/-->/g), ['-->']);
    assert.ok(posted.body.endsWith(' -->'));
    assert.strictEqual(result.claim.runner, runner);
    assert.strictEqual(result.claim.host, host);
  });

  it('ignores claim markers from GitHub Actions and bots without an App identity', async () => {
    github.addComment(issueUrl, { ...foreign, user: { login: 'github-actions[bot]', type: 'Bot' } });
    github.addComment(issueUrl, { body: foreign.body, user: { login: 'user-a', type: 'Bot' } });
    const result = await call(await connect(claimApp()), 'claim_issue');
    assert.strictEqual(result.won, true);
    assert.strictEqual(result.claim.claims, 1);
  });

  it('accepts only listed foreign Apps and always accepts the workspace App', async () => {
    const client = await connect(claimApp({ claimAppSlugs: ['org-b-app'] }));
    const other = github.addComment(issueUrl, { ...foreign, user: { login: 'org-c-app[bot]', type: 'Bot' }, appId: 43 });
    const accepted = github.addComment(issueUrl, { ...foreign, user: { login: 'user-b', type: 'Bot' } });
    github.addComment(issueUrl, { ...foreign, appId: undefined });
    const result = await call(client, 'claim_issue');
    assert.strictEqual(result.won, false);
    assert.strictEqual(result.claim.commentId, accepted.id);
    assert.strictEqual(result.claim.claims, 2, 'App attribution and bot login both identify listed Apps');
    github.comments.set(issueUrl, [other]);
    assert.strictEqual((await call(client, 'claim_issue')).won, true);
  });

  for (const when of ['before', 'after']) {
    it(`finds a claim exactly once when a comment is deleted ${when} the last page is read`, async t => {
      for (let i = 0; i < 100; i++) github.addComment(issueUrl, { body: 'A regular comment.' });
      // The winner opens page 2; a deletion on page 1 moves it to page 1's end.
      const winner = github.addComment(issueUrl, foreign);
      const page = github.commentPage.bind(github);
      const pages = t.mock.method(github, 'commentPage', (ref, url) => {
        if (pages.mock.callCount() === (when === 'before' ? 1 : 2)) github.comments.get(ref).shift();
        return page(ref, url);
      });
      const result = await call(await connect(claimApp()), 'claim_issue');
      assert.deepStrictEqual(pages.mock.calls.map(c => c.arguments[1].searchParams.get('page')), [null, '2', null]);
      assert.strictEqual(result.won, false);
      assert.strictEqual(result.claim.commentId, winner.id);
      assert.strictEqual(result.claim.claims, 1);
      assert.deepStrictEqual(github.requestsTo(/^(POST|DELETE) \/repos\//), []);
    });
  }

  it('refuses a comment listing whose pages name no last page', async t => {
    t.mock.method(github, 'commentPage', (ref, url) => ({ body: [], link: `<${url.href}&page=2>; rel="next"` }));
    const result = await connect(claimApp()).then(client => client.callTool({ name: 'claim_issue', arguments: { issueUrl } }));
    assert.strictEqual(result.isError, true);
    assert.match(result.content[0].text, /no last page/);
    assert.deepStrictEqual(github.requestsTo(/^(POST|DELETE) \/repos\//), []);
  });

  it('does not report a withdrawn claim that a lagging read still lists', async t => {
    const stale = github.addComment(issueUrl, ours);
    // GitHub answers the DELETE, but the next list still holds the comment.
    const handle = github.handle.bind(github);
    t.mock.method(github, 'handle', async (req, res) => {
      const listed = [...github.comments.get(issueUrl)];
      await handle(req, res);
      if (req.method === 'DELETE') github.comments.set(issueUrl, listed);
    });
    const result = await call(await connect(claimApp()), 'unclaim_issue');
    assert.deepStrictEqual(result, { removed: 1, claim: null });
    assert.deepStrictEqual(github.comments.get(issueUrl), [stale]);
  });

  it('withdraws all our markers, including one identified by bot login alone', async () => {
    github.addComment(issueUrl, ours);
    const winner = github.addComment(issueUrl, foreign);
    github.addComment(issueUrl, { ...ours, appId: undefined });
    const person = github.addComment(issueUrl, { body: ours.body, user: { login: 'user-a', type: 'User' } });
    const plain = github.addComment(issueUrl, { ...ours, body: 'A regular comment.' });
    const client = await connect(claimApp());
    const { removed, claim } = await call(client, 'unclaim_issue');
    assert.strictEqual(removed, 2);
    assert.strictEqual(claim.commentId, winner.id);
    assert.strictEqual(claim.ours, false);
    assert.strictEqual(claim.claims, 1);
    assert.deepStrictEqual(github.comments.get(issueUrl), [winner, person, plain]);
    assert.deepStrictEqual(await call(client, 'unclaim_issue'), { removed: 0, claim });
    assert.strictEqual(github.requestsTo(/^DELETE /).length, 2);
  });

  for (const mode of ['writes off', 'person']) {
    it(`lists both tools in ${mode} mode and refuses both before any GitHub request`, async t => {
      const client = await connect(mode === 'person' ? undefined : claimApp({ writes: false }));
      const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected fetch'); });
      const { tools } = await client.listTools();
      for (const name of ['claim_issue', 'unclaim_issue']) {
        const tool = tools.find(t => t.name === name);
        assert.deepStrictEqual(tool.annotations, { readOnlyHint: false, destructiveHint: name === 'unclaim_issue', idempotentHint: true });
        assert.deepStrictEqual(tool.inputSchema.required, ['issueUrl']);
        const result = await client.callTool({ name, arguments: { issueUrl } });
        assert.strictEqual(result.isError, true);
        assert.match(result.content[0].text, mode === 'person' ? /claims are written by the workspace GitHub App; App mode only/i : /Writes are off/);
      }
      assert.strictEqual(fetch.mock.callCount(), 0);
      assert.strictEqual(github.requests.length, 0);
    });
  }

  it('refuses both tools for an owner without an installation', async () => {
    const client = await connect(claimApp());
    for (const name of ['claim_issue', 'unclaim_issue']) {
      const result = await client.callTool({ name, arguments: { issueUrl: 'org-b/repo-a#1' } });
      assert.strictEqual(result.isError, true);
      assert.match(result.content[0].text, /not installed on org-b/);
    }
    assert.deepStrictEqual(github.requestsTo(/\/repos\//), []);
  });
});

describe('the lane endpoint', () => {
  let server;
  let lane;
  let appMode;

  before(async () => {
    github = await new FakeGitHub().start();
    dir = await mkdtemp(join(tmpdir(), 'pro-lane-'));
    await app(51, 'lane-app');
    github.install({ appId: 51, id: 5101, account: 'giantswarm' });
    appMode = appModeFor('lane-app');
    server = await startLaneServer(appMode, '127.0.0.1:0');
    lane = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await new Promise(resolve => server.close(resolve));
    await github.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it('sends devctl\'s reads as the installation, never with the caller\'s credential', async () => {
    const response = await fetch(`${lane}/repos/giantswarm/devctl/pulls?state=open`, { headers: { authorization: 'token a-person' } });
    assert.strictEqual(response.status, 200);
    assert.strictEqual(response.headers.get('x-lane-cache'), 'miss');
    const seen = github.requestsTo(/\/pulls$/);
    assert.strictEqual(seen.at(-1).installation, 5101);
    assert.doesNotMatch(seen.at(-1).auth, /a-person/);
    const again = await fetch(`${lane}/repos/giantswarm/devctl/pulls?state=open`);
    assert.strictEqual(again.headers.get('x-lane-cache'), 'hit');
  });

  it('refuses writes, credential paths and requests without an account', async () => {
    const before = github.requests.length;
    const post = await fetch(`${lane}/repos/giantswarm/devctl/pulls`, { method: 'POST', body: '{}' });
    assert.strictEqual(post.status, 403);
    assert.strictEqual(post.headers.get('x-lane-refused'), 'writes-off');
    const mint = await fetch(`${lane}/app/installations/5101/access_tokens`, { method: 'POST', headers: { 'x-lane-owner': 'giantswarm' } });
    assert.strictEqual(mint.headers.get('x-lane-refused'), 'forbidden-path');
    const graphql = await fetch(`${lane}/graphql`, { method: 'POST', body: JSON.stringify({ query: '{ viewer { login } }' }) });
    assert.strictEqual(graphql.status, 400);
    assert.strictEqual(graphql.headers.get('x-lane-refused'), 'no-owner');
    assert.strictEqual(github.requests.length, before, 'none reached GitHub');
    const owned = await fetch(`${lane}/graphql`, { method: 'POST', headers: { 'x-lane-owner': 'giantswarm' }, body: JSON.stringify({ query: '{ viewer { login } }' }) });
    assert.strictEqual(owned.status, 200);
    // An account without the App: its reads go through the home lane, a
    // GraphQL query included.
    const elsewhere = await fetch(`${lane}/graphql`, { method: 'POST', headers: { 'x-lane-owner': 'kubernetes' }, body: JSON.stringify({ query: '{ repository(owner: "kubernetes", name: "k") { id } }' }) });
    assert.strictEqual(elsewhere.status, 200);
    assert.strictEqual(github.requests.at(-1).installation, 5101);
  });

  it('answers the lane\'s numbers and paces devctl\'s observations', async () => {
    const response = await fetch(`${lane}/_lane?owner=giantswarm&observation=pr_wait%20giantswarm%2Fdevctl%237&restPoints=9`);
    const state = await response.json();
    assert.strictEqual(state.installation, 5101);
    assert.strictEqual(state.restPointsPerMinute, 600);
    assert.strictEqual(state.roundPoints.rest, 9);
    assert.ok(state.nextPollMs >= 10_000);
    assert.strictEqual(state.writes, false);
  });

  it('listens on loopback only', () => {
    assert.throws(() => parseLaneAddress('0.0.0.0:8081'), /loopback/);
    assert.deepStrictEqual(parseLaneAddress('127.0.0.1:8081'), { host: '127.0.0.1', port: 8081 });
  });
});

describe('App mode limited to repositories', () => {
  const open = [];
  const inScope = 'giantswarm/Repo-A#1';
  const outside = 'giantswarm/secret#1';

  before(async () => {
    github = await new FakeGitHub().start();
    dir = await mkdtemp(join(tmpdir(), 'pro-repositories-'));
    await app(71, 'scoped-app');
    github.install({ appId: 71, id: 7101, account: 'giantswarm', repositories: ['repo-a', 'repo-b', 'secret'] });
    github.install({ appId: 71, id: 7102, account: 'org-b', repositories: ['repo-c'] });
    github.addBoard({ ...ROADMAP, fields: FIELDS });
    github.addIssue(inScope, { title: 'Listed' });
    github.addIssue(outside, { title: 'Hidden title' });
  });

  after(async () => {
    await Promise.all(open.map(server => new Promise(resolve => server.close(resolve))));
    await github.stop();
    await rm(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    github.requests = [];
  });

  const scoped = (options = {}) => appModeFor('scoped-app', { repositories: ['giantswarm/repo-a'], ...options });
  const mints = () => github.requestsTo(/access_tokens$/).map(r => JSON.parse(r.body));
  const laneOf = async appMode => {
    const server = await startLaneServer(appMode, '127.0.0.1:0');
    open.push(server);
    return `http://127.0.0.1:${server.address().port}`;
  };

  for (const writes of [false, true]) {
    it(`mints every token for the configured repositories alone with writes ${writes ? 'on' : 'off'}`, async () => {
      const client = await connect(scoped({ writes, repositories: ['giantswarm/repo-a', 'GiantSwarm/repo-b'] }));
      const result = await client.callTool({ name: 'get_issue_details', arguments: { issueUrl: inScope } });
      assert.strictEqual(result.isError, undefined, result.content[0].text);
      assert.strictEqual(result.structuredContent.title, 'Listed');
      assert.ok(mints().length > 0);
      for (const body of mints()) {
        assert.deepStrictEqual(body.repositories, ['repo-a', 'repo-b']);
        assert.strictEqual(body.permissions?.issues, writes ? undefined : 'read');
      }
    });
  }

  it('refuses an issue of another repository, by its URL and by its node ID, and names nothing of it', async () => {
    const client = await connect(scoped());
    for (const args of [{ issueUrl: outside }, { board: 'labels', itemId: github.issues.get(outside).node_id }]) {
      const result = await client.callTool({ name: 'get_issue_details', arguments: args });
      assert.strictEqual(result.isError, true, JSON.stringify(args));
      assert.doesNotMatch(JSON.stringify(result), /Hidden title/);
    }
    const unlimited = await connect(appModeFor('scoped-app'));
    const result = await unlimited.callTool({ name: 'get_issue_details', arguments: { issueUrl: outside } });
    assert.strictEqual(result.structuredContent.title, 'Hidden title', 'without the setting the installation reaches it');
  });

  it('limits devctl\'s requests through the lane endpoint too', async () => {
    const lane = await laneOf(scoped());
    assert.strictEqual((await fetch(`${lane}/repos/giantswarm/repo-a/pulls`)).status, 200);
    assert.strictEqual((await fetch(`${lane}/repos/giantswarm/secret/pulls`)).status, 404);
    const listed = await fetch(`${lane}/installation/repositories`, { headers: { 'x-lane-owner': 'giantswarm' } });
    assert.deepStrictEqual((await listed.json()).repositories.map(r => r.name), ['repo-a']);
  });

  it('takes an account without a configured repository as one without the App', async () => {
    const lane = await laneOf(scoped());
    const response = await fetch(`${lane}/repos/org-b/repo-c/pulls`);
    assert.strictEqual(response.status, 404);
    assert.deepStrictEqual(github.requestsTo(/installations\/7102/), [], 'no token for that installation');
    assert.ok(github.requests.filter(r => r.token).every(r => r.installation === 7101), 'its reads go through the home lane');
    const listed = await fetch(`${lane}/installation/repositories`, { headers: { 'x-lane-owner': 'org-b' } });
    assert.strictEqual(listed.headers.get('x-lane-refused'), 'not-installed');
    assert.match((await listed.json()).message, /PRO_APP_REPOSITORIES names no repository on org-b/);
    const claim = await (await connect(scoped({ writes: true }))).callTool({ name: 'claim_issue', arguments: { issueUrl: 'org-b/repo-c#1' } });
    assert.match(claim.content[0].text, /PRO_APP_REPOSITORIES names no repository on org-b/);
  });

  it('reads nothing when GitHub refuses a configured repository', async () => {
    const client = await connect(scoped({ repositories: ['giantswarm/repo-a', 'giantswarm/renamed'] }));
    const result = await client.callTool({ name: 'get_issue_details', arguments: { issueUrl: inScope } });
    assert.strictEqual(result.isError, true);
    assert.match(result.content[0].text, /HTTP 422 There is at least one repository that does not exist.*PRO_APP_REPOSITORIES names repo-a, renamed there/);
    assert.deepStrictEqual(github.requests.filter(r => r.token), []);
  });
});

describe('appModeConfigFromEnv', () => {
  const required = { PRO_APP_ID: '41', PRO_APP_PRIVATE_KEY_FILE: '/key', PRO_APP_OWNER: 'Org-A', PRO_APP_ORGANIZATION: 'org-a' };

  it('reads the repositories, a short name on the home account, each once', () => {
    assert.strictEqual(appModeConfigFromEnv(required).repositories, undefined);
    assert.deepStrictEqual(appModeConfigFromEnv({ ...required, PRO_APP_REPOSITORIES: 'repo-a, org-a/Repo-A,org-b/repo.c,' }).repositories,
      ['org-a/Repo-A', 'org-b/repo.c']);
  });

  it('refuses repositories that would widen or empty the reach by mistake', () => {
    for (const [value, message] of [
      ['', /names no repository/],
      [' , ', /names no repository/],
      ['repo-a,org-a/repo/b', /'org-a\/repo\/b' is neither/],
      ['repo-a,..', /'\.\.' is neither/],
      ['repo-a,*', /'\*' is neither/],
      ['org-b/repo-a', /at least one repository on PRO_APP_OWNER \(Org-A\)/]
    ]) {
      assert.throws(() => appModeConfigFromEnv({ ...required, PRO_APP_REPOSITORIES: value }), message, value);
    }
  });

  it('is off without PRO_APP_ID', () => {
    assert.strictEqual(appModeConfigFromEnv({}), null);
  });

  it('reads comma-separated claim App slugs and treats an empty list as workspace-only', () => {
    const env = { PRO_APP_ID: '41', PRO_APP_PRIVATE_KEY_FILE: '/key', PRO_APP_OWNER: 'org-a', PRO_APP_ORGANIZATION: 'org-a' };
    assert.strictEqual(appModeConfigFromEnv(env).claimAppSlugs, undefined);
    assert.deepStrictEqual(appModeConfigFromEnv({ ...env, PRO_CLAIM_APP_SLUGS: 'Org-B-App, org-c-app' }).claimAppSlugs,
      ['org-b-app', 'org-c-app']);
    assert.deepStrictEqual(appModeConfigFromEnv({ ...env, PRO_CLAIM_APP_SLUGS: '' }).claimAppSlugs, []);
  });

  it('refuses a person\'s token or OAuth next to the App', () => {
    assert.throws(
      () => appModeConfigFromEnv({ PRO_APP_ID: '1', PRO_APP_PRIVATE_KEY_FILE: '/k', PRO_APP_OWNER: 'o', PRO_APP_ORGANIZATION: 'org', GITHUB_API_TOKEN: 'ghp_x' }),
      /GITHUB_API_TOKEN must be unset/
    );
    assert.throws(() => appModeConfigFromEnv({ PRO_APP_ID: '1' }), /PRO_APP_PRIVATE_KEY_FILE.*PRO_APP_OWNER.*PRO_APP_ORGANIZATION/);
  });

  it('reads the pace, capped at GitHub\'s secondary limits by the lane', () => {
    const config = appModeConfigFromEnv({ PRO_APP_ID: '1', PRO_APP_PRIVATE_KEY_FILE: '/k', PRO_APP_OWNER: 'o', PRO_APP_ORGANIZATION: 'org', PRO_REST_POINTS_PER_MINUTE: '450' });
    assert.strictEqual(config.restPointsPerMinute, 450);
    assert.strictEqual(config.writes, false);
  });
});

describe('repository issue boards', () => {
  const owner = 'user-a';
  const firstRef = 'user-a/repo-a#1';
  let first, second;
  const status = (id, name, key) => ({ id, name, category: { key } });

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pro-issues-'));
    github = await new FakeGitHub().start();
    await app(61, 'repo-app');
    github.install({ appId: 61, id: 6101, account: owner, type: 'User', repositories: ['repo-a', 'repo-b'] });
    github.install({ appId: 61, id: 6102, account: 'org-a', repositories: ['repo-c'] });
    github.maxPageSize = 1;
    github.planningStatuses.set('user-a/repo-a', [status('a1', 'Backlog', 'backlog'), status('a2', 'Todo', 'planned')]);
    github.planningStatuses.set('user-a/repo-b', [status('b1', 'Todo', 'planned'), status('b2', 'Review', 'started')]);
  });

  beforeEach(() => {
    github.requests = [];
    github.issues.clear();
    github.comments.clear();
    const ready = { status: github.planningStatuses.get('user-a/repo-a')[1],
      labels: [{ name: 'Up-Next' }, { name: 'bug' }], assignees: [{ login: 'user-b' }, { login: 'user-a' }] };
    first = github.addIssue(firstRef, { ...ready, parent_issue_url: `${github.url}/repos/user-a/repo-a/issues/2`,
      issue_dependencies_summary: { blocked_by: 1, blocking: 0 } });
    github.addComment(firstRef, { body: '<!-- pro-claim {"installation":6101,"organization":"org-a"} -->',
      user: { login: 'repo-app[bot]', type: 'Bot' }, appId: 61 });
    github.addIssue('user-a/repo-a#2', { labels: [{ name: 'on-hold' }], assignees: [{ login: 'user-b' }] });
    github.blockedBy.set(firstRef, ['user-a/repo-a#2']);
    github.addIssue('user-a/repo-a#3', { ...ready, pull_request: {} });
    github.addIssue('user-a/repo-a#4', { ...ready, state: 'closed' });
    second = github.addIssue('user-a/repo-b#1', { ...ready, status: github.planningStatuses.get('user-a/repo-b')[0] });
    github.addIssue('user-a/repo-b#2');
    github.addIssue('user-a/repo-c#1', ready);
  });

  after(async () => {
    await github.stop();
    await rm(dir, { recursive: true, force: true });
  });

  const clientFor = (writes, homeOwner = owner) => connect(new AppMode(
    appModeConfigFromEnv({ PRO_APP_ID: '61', PRO_APP_PRIVATE_KEY_FILE: apps['repo-app'].keyFile,
      PRO_APP_OWNER: homeOwner, PRO_APP_ORGANIZATION: 'org-a', GITHUB_API_URL: github.url, PRO_WRITES: writes })
  ));
  const call = (client, name, board, args = {}) => client.callTool({ name, arguments: { board, ...args } });
  const ok = result => {
    assert.ok(!result.isError, result.content[0].text);
    return result.structuredContent ?? JSON.parse(result.content[0].text);
  };

  for (const [board, option] of [['labels', 'Up Next'], ['statuses', 'Todo']]) {
    it(`lists ${board} with conditional pages, local filters and the issue entry shape`, async () => {
      // Discovery must use the board owner's token even if the home owner differs.
      const client = await clientFor(undefined, 'org-a');
      const args = { filters: { Status: `${option} ➡️`, labels: 'bug', assignee: 'user-a' } };
      const list = async args => ok(await call(client, 'list_issues', board, args));
      const result = await list(args);
      assert.deepStrictEqual(result.issues.map(i => i.id), [first.node_id, second.node_id]);
      const entry = result.issues[0];
      assert.strictEqual(entry.itemId, first.node_id);
      assert.strictEqual(entry.status, option);
      assert.deepStrictEqual(entry.priority, { name: '', index: 0 });
      assert.deepStrictEqual(entry.fields, {});
      assert.strictEqual(entry.claim.ours, true);
      const pages = github.requestsTo(/\/issues$/);
      assert.ok(pages.length > 2, 'more than one page per repository');
      assert.ok(!github.requestsTo(/\/graphql|\/search|projectsV2/).length);
      for (const page of pages) {
        const params = new URLSearchParams(page.search);
        assert.strictEqual(params.get('status'), null);
        assert.deepStrictEqual(new Set(params.get('labels').split(',')), new Set(board === 'labels' ? ['up-next', 'bug'] : ['bug']));
      }
      const discovery = github.requestsTo(/\/installation\/repositories$/);
      assert.strictEqual(discovery.length, board === 'labels' ? 2 : 0);
      assert.ok(discovery.every(r => r.installation === 6101));

      const budget = { ...github.budget.get(6101) };
      github.requests = [];
      assert.deepStrictEqual(await list(args), result);
      assert.strictEqual(github.requests.length, pages.length + discovery.length);
      assert.ok(github.requests.every(r => r.ifNoneMatch && r.status === 304));
      assert.deepStrictEqual(github.budget.get(6101), budget, 'zero additional primary points');

      const closed = await list({ filters: { state: 'closed', Status: option } });
      assert.deepStrictEqual(closed.issues.map(i => [i.number, i.state]), [[4, 'CLOSED']]);
      assert.strictEqual((await list({ exclude: { Status: option } })).count, 2);
      assert.strictEqual((await list({ exclude: { assignee: 'user-a' } })).count, 2);
      assert.strictEqual((await list({ exclude: { labels: 'bug' } })).count, 2);
      assert.strictEqual((await list({ filters: { state: 'all' }, exclude: { state: 'open' } })).count, 1);
      assert.strictEqual((await list({ filters: { assignee: 'user-b' } })).count, 3);
      assert.deepStrictEqual((await list({ filters: { labels: 'on-hold' } })).issues.map(i => i.number), [2]);
      const unset = await list({ filters: { Status: '' } });
      assert.ok(unset.issues.every(i => i.status === ''));
      assert.ok(unset.issues.some(i => i.repo === 'user-a/repo-b' && i.number === 2));
      const page = await list({ ...args, limit: 1 });
      assert.ok(page.truncated);
      assert.deepStrictEqual((await list({ ...args, limit: 1, cursor: page.nextCursor })).issues, [result.issues[1]]);
      for (const map of ['filters', 'exclude']) {
        const bad = await call(client, 'list_issues', board, { [map]: { Team: 'a' } });
        assert.match(bad.content[0].text, /Team.*Status, state, assignee and labels/);
      }
    });

    it(`reads ${board} details by URL and node ID, including parent, blockers and claim`, async () => {
      const client = await clientFor(undefined, 'org-a');
      for (const ref of [{ issueUrl: first.html_url }, { itemId: first.node_id }]) {
        const details = ok(await call(client, 'get_issue_details', board, ref));
        assert.strictEqual(details.itemId, first.node_id);
        assert.strictEqual(details.status, option);
        assert.strictEqual(details.claim.ours, true);
        assert.strictEqual(details.parent.issue, 'https://github.com/user-a/repo-a/issues/2');
        assert.deepStrictEqual(details.openBlockedBy.map(i => i.issue), [details.parent.issue]);
      }
      assert.deepStrictEqual(github.requestsTo(/\/graphql$/).map(r => r.installation), [6101]);
      assert.ok(github.requests.every(r => !r.path.includes('projectsV2') && !r.body.includes('projectItems')));
    });

    it(`refuses a Status write on ${board} before any request when writes are off`, async () => {
      const client = await clientFor();
      const result = await call(client, 'update_issue_field', board, { issueUrl: firstRef, fieldName: 'Status', value: option });
      assert.match(result.content[0].text, /Writes are off/);
      assert.strictEqual(github.requests.length, 0);
    });
  }

  it('serves the ordered options in the schema resource and tool, caching statuses per repository', async () => {
    const client = await clientFor(undefined, 'org-a');
    for (const [board, options] of [
      ['labels', [{ name: 'Up Next', label: 'up-next' }, { name: 'Waiting', label: 'on-hold' }]],
      ['statuses', [{ name: 'Backlog', category: 'backlog' }, { name: 'Todo', category: 'planned' }, { name: 'Review', category: 'started' }]]
    ]) {
      const schema = ok(await call(client, 'get_board_schema', board));
      assert.deepStrictEqual(schema.fields, [{ name: 'Status', type: 'singleSelect', options }]);
      const before = github.requests.length;
      const resource = await client.readResource({ uri: `${board}://schema` });
      assert.deepStrictEqual(JSON.parse(resource.contents[0].text).fields, { Status: options });
      assert.strictEqual(github.requests.length, before);
    }
    assert.deepStrictEqual(github.requestsTo(/\/graphql$/).map(r => r.installation), [6101, 6101, 6101, 6101], 'statuses read as the board owner\'s installation');
    assert.ok(!(await client.listResources()).resources.some(r => r.uri === 'statuses://overview'));
  });

  it('adds the chosen label, removes other mapped labels and clears only mapped labels', async () => {
    const client = await clientFor('true');
    const update = async value => ok(await call(client, 'update_issue_field', 'labels', { itemId: first.node_id, fieldName: 'Status', value }));
    assert.strictEqual((await update('Waiting')).value, 'Waiting');
    assert.deepStrictEqual(first.labels.map(l => l.name), ['bug', 'on-hold']);
    assert.strictEqual((await update('')).cleared, true);
    assert.deepStrictEqual(first.labels.map(l => l.name), ['bug']);
    assert.strictEqual(github.requestsTo(/^POST .*\/labels$/).length, 1);
    assert.strictEqual(github.requestsTo(/^DELETE .*\/labels\//).length, 2);
  });

  it('serializes concurrent label updates to an issue named by URL and ID', async () => {
    const client = await clientFor('true');
    const set = (value, ref) => call(client, 'update_issue_field', 'labels', { ...ref, fieldName: 'Status', value });
    const issue = github.issues.get('user-a/repo-b#2');
    issue.labels.push({ name: 'bug' });
    const updates = await Promise.all([set('Up Next', { itemId: issue.node_id }), set('Waiting', { issueUrl: issue.html_url })]);
    updates.forEach(ok);
    assert.strictEqual(issue.labels.length, 2);
    assert.ok(issue.labels.some(label => label.name === 'bug'));
    assert.ok(issue.labels.some(label => ['up-next', 'on-hold'].includes(label.name)));
  });

  it('uses the target repository status ID and refuses a status from another repository', async () => {
    const client = await clientFor('true');
    ok(await call(client, 'update_issue_field', 'statuses', { issueUrl: second.html_url, fieldName: 'Status', value: 'Todo ➡️' }));
    const mutations = github.requests.filter(r => r.body.includes('setIssueStatus'));
    assert.deepStrictEqual(mutations.map(r => JSON.parse(r.body).variables), [{ issueId: second.node_id, statusId: 'b1' }]);
    const bad = await call(client, 'update_issue_field', 'statuses', { issueUrl: firstRef, fieldName: 'Status', value: 'Review' });
    assert.match(bad.content[0].text, /Unknown Status 'Review'.*repo-a/);
    for (const board of ['labels', 'statuses']) {
      const outside = await call(client, 'update_issue_field', board, { issueUrl: 'user-a/repo-c#1', fieldName: 'Status', value: 'Todo' });
      assert.match(outside.content[0].text, /outside repository issue board/);
    }
  });

  it('refuses a list visibly when a repository is unreadable or the owner has no installation', async () => {
    const client = await clientFor(undefined);
    const unreadable = await call(client, 'list_issues', 'unreadable', { filters: { Status: 'Up Next' } });
    assert.strictEqual(unreadable.isError, true);
    assert.match(unreadable.content[0].text, /Reading issues of user-a\/repo-x: HTTP 404/);
    const uninstalled = await call(client, 'list_issues', 'uninstalled', { filters: { Status: 'Up Next' } });
    assert.strictEqual(uninstalled.isError, true);
    assert.match(uninstalled.content[0].text, /not installed on user-z/);
    assert.ok(!github.requestsTo(/\/installation\/repositories|\/repos\/user-z\//).length, 'no repository read for an account without an installation');
  });

  it('refuses unsupported tools and field updates on repository issue boards', async () => {
    const client = await clientFor('true');
    for (const tool of tools.filter(t => !['list_issues', 'get_issue_details', 'get_board_schema'].includes(t.name))) {
      const result = await call(client, tool.name, 'labels', { fieldName: 'Priority' });
      assert.strictEqual(result.isError, true);
      assert.match(result.content[0].text, /kind "issues"/);
    }
    assert.strictEqual(github.requests.length, 0);
  });
});
