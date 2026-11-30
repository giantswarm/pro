/**
 * The board token against a fake GitHub: one board of a user account read
 * with a classic token, every other read as the workspace App. No real token
 * exists here and nothing is written to GitHub.
 */

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FakeGitHub, appKeyPair } from './fake-github.test.js';

// The board of a user account, read when the modules load.
process.env.PRO_APP_ID = '61';
process.env.PRO_EXTRA_BOARDS = JSON.stringify({
  personal: { id: 'PVT_personal', number: 1, owner: 'example', name: 'Personal Board' }
});
delete process.env.GITHUB_API_TOKEN;

const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
const { createMCPServer } = await import('../mcp/server.js');
const { AppMode, appModeConfigFromEnv } = await import('./app-mode.js');
const { BoardToken, scopeProblem, SCOPE_CHECK_MS } = await import('./board-token.js');
const { LaneRefusal } = await import('./lane.js');
const { startLaneServer } = await import('./lane-server.js');
const { systemClock } = await import('./clock.js');

const TOKEN = 'ghp_boardTokenOfTheTests0123456789abcd';
const BASE = '/users/example/projectsV2/1';
const option = (id, raw) => ({ id, name: { raw, html: raw }, description: { raw: `${raw} means`, html: '' }, color: 'GRAY' });
const FIELDS = [
  { id: 1, name: 'Title', data_type: 'title' },
  { id: 2, name: 'Status', data_type: 'single_select', options: [option('s1', 'Backlog'), option('s2', 'Up Next ➡️')] },
  { id: 3, name: 'Priority', data_type: 'single_select', options: [option('p0', 'P0'), option('p1', 'P1')] }
];

let github;
let dir;
let keyFile;
let tokenFile;
let grant;
// Real sleeps for the lane's pacing; the offset moves time past the scope check.
const clock = { offset: 0, now: () => Date.now() + clock.offset, sleep: systemClock.sleep };
const logs = [];
const answers = [];
const consoleError = console.error;

function appModeWith(boardToken = {}) {
  return new AppMode({
    appId: 61, privateKeyFile: keyFile, homeOwner: 'example', organization: 'example', apiUrl: github.url,
    restPointsPerMinute: 900, clock,
    boardToken: { boardKey: 'personal', owner: 'example', number: 1, id: 'PVT_personal', tokenFile, ...boardToken }
  });
}

async function connect(appMode) {
  const server = createMCPServer({ appMode });
  const client = new Client({ name: 'test', version: '0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    answers.push(JSON.stringify(result));
    return result;
  };
  return { client, call };
}

const boardRequests = () => github.requests.filter(r => r.classic);
const cachedBodies = appMode => [...appMode.boardToken.lane.cache.entries.values()].map(entry => entry.body.toString('utf8')).join('\n');

describe('the board token', () => {
  let board;

  before(async () => {
    console.error = (...args) => {
      logs.push(args.join(' '));
    };
    github = await new FakeGitHub().start();
    dir = await mkdtemp(join(tmpdir(), 'pro-board-token-'));
    const { publicKey, privateKey } = appKeyPair();
    github.addApp({ id: 61, slug: 'example-app', publicKey });
    keyFile = join(dir, 'app.pem');
    await writeFile(keyFile, privateKey, { mode: 0o600 });
    tokenFile = join(dir, 'token');
    await writeFile(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
    github.install({ appId: 61, id: 6101, account: 'example', type: 'User', permissions: { issues: 'write', metadata: 'read' }, repositories: ['repo-a', 'repo-b'] });

    board = github.addBoard({ owner: 'example', number: 1, nodeId: 'PVT_personal', ownerType: 'User', ownerId: 1001, fields: FIELDS });
    github.addIssue('example/repo-a#1');
    github.addItem(board, 'example/repo-a#1', { Status: 'Up Next ➡️', Priority: 'P1' });
    github.addIssue('example/repo-b#2');
    github.addItem(board, 'example/repo-b#2', { Status: 'Backlog' });
    // Another private repository the person can read, and a draft: never shown.
    github.addIssue('other/private#3', { title: 'A secret title' });
    github.addItem(board, 'other/private#3', { Status: 'Up Next ➡️' });
    github.addItem(board, null, { Status: 'Up Next ➡️' }, { draft: true });
  });

  after(async () => {
    console.error = consoleError;
    await github.stop();
    await rm(dir, { recursive: true, force: true });
    // The token never shows: not in a log line, an answer or an error.
    for (const line of [...logs, ...answers]) assert.ok(!line.includes(TOKEN), `the token leaked: ${line}`);
  });

  beforeEach(() => {
    github.requests = [];
    github.maxPageSize = 100;
    grant = { login: 'example', scopes: 'repo, read:project' };
    github.classicTokens.set(TOKEN, grant);
    clock.offset = 0;
  });

  it('lists the board through the board token, keeping only items of the App\'s repositories', async () => {
    const appMode = appModeWith();
    const { call } = await connect(appMode);
    const result = await call('list_issues', { board: 'personal', limit: 0 });
    assert.strictEqual(result.isError, undefined, result.content?.[0]?.text);
    const value = result.structuredContent;
    assert.deepStrictEqual(value.issues.map(issue => [issue.issue, issue.status]), [
      ['https://github.com/example/repo-a/issues/1', 'Up Next ➡️'],
      ['https://github.com/example/repo-b/issues/2', 'Backlog']
    ]);
    assert.deepStrictEqual(value.issues[0].priority, { name: 'P1', index: 1 });
    assert.strictEqual(value.hidden, 0);
    for (const text of [result.content[0].text, cachedBodies(appMode)]) {
      assert.doesNotMatch(text, /other\/private|A secret title|A private draft|draft notes/);
    }

    // The board token sent GETs of the board only; everything else went as the App.
    assert.ok(boardRequests().length > 0);
    for (const request of boardRequests()) {
      assert.strictEqual(request.method, 'GET');
      assert.match(request.path, /^\/users\/example\/projectsV2\/1(\/fields|\/items)?$/);
    }
    for (const request of github.requests.filter(r => !r.classic && !r.path.startsWith('/app') && !r.path.endsWith('/installation'))) {
      assert.strictEqual(request.installation, 6101, `${request.method} ${request.path}`);
    }
    assert.ok(github.requestsTo(/^GET \/installation\/repositories$/).every(r => r.installation === 6101));
    for (const key of appMode.boardToken.lane.cache.entries.keys()) assert.ok(!key.includes(TOKEN));
    assert.ok(result._meta.nextPollMs >= 10_000);
  });

  it('asks GitHub for the App\'s repositories only, so a filter on another tells nothing', async () => {
    const { call } = await connect(appModeWith());
    await call('list_issues', { board: 'personal', limit: 0 });
    const q = new URLSearchParams(boardRequests().find(r => r.path === `${BASE}/items`).search).get('q');
    assert.strictEqual(q, 'repo:example/repo-a,example/repo-b');
    github.requests = [];
    const other = await call('list_issues', { board: 'personal', repository: 'other/private', limit: 1 });
    assert.strictEqual(other.structuredContent.count, 0);
    const pages = boardRequests().filter(r => r.path === `${BASE}/items`);
    assert.strictEqual(pages.length, 1);
    assert.strictEqual(new URLSearchParams(pages[0].search).get('q'), 'repo:other/private repo:example/repo-a,example/repo-b');
  });

  it('drops a repository that leaves the installation on the next call, cached pages included', async () => {
    const installation = [...github.installations.values()].find(i => i.id === 6101);
    const { call } = await connect(appModeWith());
    try {
      assert.strictEqual((await call('list_issues', { board: 'personal', limit: 0 })).structuredContent.count, 2);
      installation.repositories = ['repo-a'];
      const after = await call('list_issues', { board: 'personal', limit: 0 });
      assert.deepStrictEqual(after.structuredContent.issues.map(issue => issue.repo), ['example/repo-a']);
      const byItem = await call('get_issue_details', { board: 'personal', itemId: 'PVTI_901' });
      assert.strictEqual(byItem.isError, true, 'an item learnt earlier is no longer resolved');
    } finally {
      installation.repositories = ['repo-a', 'repo-b'];
    }
  });

  it('follows no redirect with the board token', async () => {
    const appMode = appModeWith();
    await appMode.boardToken.ready();
    github.failNext = { status: 301, message: 'Moved', headers: { location: `${github.url}/users/example/projectsV2/1/fields`, 'x-oauth-scopes': 'repo, read:project' } };
    const response = await appMode.boardToken.lane.send({ url: `${github.url}${BASE}/items/900` });
    assert.strictEqual(response.status, 301);
    assert.strictEqual(github.requests.filter(r => r.path === `${BASE}/fields`).length, 0);
  });

  it('follows GitHub\'s pages, which name the owner by ID', async () => {
    github.maxPageSize = 1;
    const { call } = await connect(appModeWith());
    const result = await call('list_issues', { board: 'personal', limit: 0 });
    assert.strictEqual(result.isError, undefined, result.content?.[0]?.text);
    assert.strictEqual(result.structuredContent.count, 2);
    assert.ok(github.requestsTo(/^GET \/user\/1001\/projectsV2\/1\/fields$/).length >= 2, 'the field pages, by their Link');
    assert.ok(boardRequests().every(r => /^\/(users\/example|user\/1001)\/projectsV2\/1(\/fields|\/items)?$/.test(r.path)));
  });

  it('answers an unchanged board from 304s, and reads it anew once the last scope check is old', async () => {
    const { call } = await connect(appModeWith());
    await call('list_issues', { board: 'personal', limit: 0 });
    github.requests = [];
    const again = await call('list_issues', { board: 'personal', limit: 0 });
    assert.strictEqual(again.structuredContent.count, 2);
    const items = boardRequests().filter(r => r.path === `${BASE}/items`);
    assert.ok(items.length > 0 && items.every(r => r.ifNoneMatch && r.status === 304), 'revalidated, and GitHub sends no scopes with a 304');

    clock.offset = SCOPE_CHECK_MS + 1000;
    github.requests = [];
    const later = await call('list_issues', { board: 'personal', limit: 0 });
    assert.strictEqual(later.structuredContent.count, 2);
    const first = boardRequests()[0];
    assert.strictEqual(first.ifNoneMatch, undefined, 'read anew, for its X-OAuth-Scopes');
    assert.strictEqual(first.status, 200);
  });

  it('refuses a token whose scopes are anything but exactly repo and read:project', async () => {
    for (const scopes of ['repo, read:project, workflow', 'read:project', 'repo', 'repo, repo, read:project', 'project, repo', null]) {
      grant.scopes = scopes;
      const appMode = appModeWith();
      await assert.rejects(appMode.boardToken.ready(), /The board token of users\/example\/projects\/1 is refused/, String(scopes));
      const { call } = await connect(appModeWith());
      const result = await call('list_issues', { board: 'personal', limit: 0 });
      assert.strictEqual(result.isError, true, String(scopes));
      assert.match(result.content[0].text, /is refused: (its scopes are|GitHub named no scopes)/);
    }
    grant.scopes = ' read:project ,repo ';
    await appModeWith().boardToken.ready();
  });

  it('fails a read after the scopes change, once a 304 no longer stands for the last check', async () => {
    const { call } = await connect(appModeWith());
    await call('list_issues', { board: 'personal', limit: 0 });
    grant.scopes = 'repo, read:project, admin:org';
    clock.offset = SCOPE_CHECK_MS + 1000;
    const result = await call('list_issues', { board: 'personal', limit: 0 });
    assert.strictEqual(result.isError, true);
    assert.match(result.content[0].text, /its scopes are 'repo, read:project, admin:org'/);
  });

  it('is an error, not an empty board, when an item comes without its content', async () => {
    grant.contentless = true;
    const appMode = appModeWith();
    const { call } = await connect(appMode);
    const result = await call('list_issues', { board: 'personal', limit: 0 });
    assert.strictEqual(result.isError, true);
    assert.match(result.content[0].text, /without its content/);
    assert.ok(![...appMode.boardToken.lane.cache.entries.keys()].some(key => key.includes('/items')), 'nothing of it is cached');

    const boardToken = appMode.boardToken;
    const repositories = new Set(['example/repo-a']);
    assert.throws(() => boardToken.keeps({ content_type: 'REDACTED', content: null }, repositories), /without its content/);
    assert.strictEqual(boardToken.keeps({ content_type: 'DraftIssue', content: { title: 'x' } }, repositories), false);
  });

  it('is an error when the person\'s rate budget is spent', async () => {
    grant.exhausted = true;
    const appMode = appModeWith();
    const { call } = await connect(appMode);
    const result = await call('list_issues', { board: 'personal', limit: 0 });
    assert.strictEqual(result.isError, true);
    assert.match(result.content[0].text, /HTTP 403 API rate limit exceeded/);
    assert.ok(appMode.boardToken.lane.state().pausedForMs > 0);
    const again = await call('list_issues', { board: 'personal', limit: 0 });
    assert.match(again.content[0].text, /GitHub rate-limited the board token of users\/example\/projects\/1/);
  });

  it('reads an issue\'s board values through the board token, the rest as the App', async () => {
    const { call } = await connect(appModeWith());
    const first = await call('get_issue_details', { board: 'personal', issueUrl: 'example/repo-a#1' });
    assert.strictEqual(first.isError, undefined, first.content?.[0]?.text);
    assert.strictEqual(first.structuredContent.status, 'Up Next ➡️');
    assert.strictEqual(first.structuredContent.itemId, 'PVTI_900');
    const scan = boardRequests().find(r => r.path === `${BASE}/items`);
    assert.strictEqual(new URLSearchParams(scan.search).get('q'), 'repo:example/repo-a');
    assert.strictEqual(github.requestsTo(/^GET \/repos\/example\/repo-a\/issues\/1$/)[0].installation, 6101);

    github.requests = [];
    await call('get_issue_details', { board: 'personal', issueUrl: 'example/repo-a#1' });
    assert.ok(boardRequests().some(r => r.path === `${BASE}/items/900`), 'by its number, once known');

    const byItem = await call('get_issue_details', { board: 'personal', itemId: 'PVTI_901' });
    assert.strictEqual(byItem.structuredContent.issue, 'https://github.com/example/repo-b/issues/2');

    // An issue of a repository outside the App's gets no board values from the token.
    const other = await call('get_issue_details', { board: 'personal', issueUrl: 'other/private#3' });
    assert.strictEqual(other.structuredContent.itemId, null);
    assert.strictEqual(other.structuredContent.status, '');
    const unknown = await call('get_issue_details', { board: 'personal', itemId: 'PVTI_902' });
    assert.strictEqual(unknown.isError, true);
    assert.match(unknown.content[0].text, /not an item of the Personal Board from one of the App's repositories/);
  });

  it('serves the schema through the board token and refuses the other board tools', async () => {
    const { client, call } = await connect(appModeWith());
    const schema = await call('get_board_schema', { board: 'personal' });
    assert.strictEqual(schema.isError, undefined, schema.content?.[0]?.text);
    const fields = JSON.parse(schema.content[0].text).fields;
    assert.deepStrictEqual(fields.find(field => field.name === 'Status'), { name: 'Status', type: 'singleSelect', options: ['Backlog', 'Up Next ➡️'] });
    const resource = JSON.parse((await client.readResource({ uri: 'personal://schema' })).contents[0].text);
    assert.deepStrictEqual(resource.fields.Status, ['Backlog', 'Up Next ➡️']);
    assert.strictEqual(resource.hints.Status.Backlog, 'Backlog means');
    await assert.rejects(client.readResource({ uri: 'personal://overview' }), /reads it with a board token/);
    for (const [name, args] of [
      ['get_item_by_issue', { board: 'personal', issueUrl: 'example/repo-a#1' }],
      ['add_existing_issue', { board: 'personal', issueUrl: 'example/repo-a#1' }]
    ]) {
      const refused = await call(name, args);
      assert.strictEqual(refused.isError, true, name);
      assert.match(refused.content[0].text, /unavailable on board 'personal'/);
    }
    assert.ok(boardRequests().every(r => r.method === 'GET' && /^\/users\/example\/projectsV2\/1(\/fields|\/items)?$/.test(r.path)));
  });

  it('sends nothing but GETs of the board, and logs a refusal without the token', async () => {
    const boardToken = appModeWith().boardToken;
    const api = github.url;
    await assert.rejects(boardToken.lane.send({ url: `${api}/user/1001/projectsV2/1/items` }), /reads only/, 'not before the owner\'s ID is verified');
    await boardToken.ready();
    github.requests = [];
    logs.length = 0;
    for (const [method, path] of [
      ['POST', `${BASE}/items`], ['PATCH', `${BASE}/items/900`], ['POST', '/graphql'], ['GET', '/graphql'],
      ['GET', '/users/example/projectsV2/2/items'], ['GET', '/users/example/projectsV2/10/items'],
      ['GET', `${BASE}/views`], ['GET', `${BASE}/items/900/x`], ['GET', '/repos/example/repo-a/issues'],
      ['GET', '/user/1002/projectsV2/1/items'], ['GET', '/user'], ['GET', `${BASE}/items?per_page=1&secret=1`]
    ]) {
      await assert.rejects(boardToken.lane.send({ method, url: `${api}${path}`, body: method === 'GET' ? undefined : '{}' }),
        error => error instanceof LaneRefusal && error.reason === 'forbidden-path', `${method} ${path}`);
    }
    assert.strictEqual(boardRequests().length, 0, 'none reached GitHub');
    assert.ok(logs.some(line => line.includes('refused a request')));
    for (const line of logs) assert.ok(!line.includes(TOKEN));
    const allowed = await boardToken.lane.send({ url: `${api}/user/1001/projectsV2/1/fields` });
    assert.strictEqual(allowed.status, 200);
  });

  it('keeps the board token away from the lane endpoint', async () => {
    const appMode = appModeWith();
    await appMode.boardToken.ready();
    const server = await startLaneServer(appMode, '127.0.0.1:0');
    try {
      github.requests = [];
      const response = await fetch(`http://127.0.0.1:${server.address().port}${BASE}/items`);
      assert.strictEqual(response.status, 403, 'devctl reads as the App, which GitHub refuses a board of a user account');
      assert.strictEqual(boardRequests().length, 0);
      assert.strictEqual(github.requestsTo(/projectsV2/)[0].installation, 6101);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('refuses to start for a board of an organization or under another id', async () => {
    github.addBoard({ owner: 'orgish', number: 2, nodeId: 'PVT_orgish', ownerType: 'Organization', ownerId: 2002, fields: FIELDS });
    await assert.rejects(appModeWith({ owner: 'orgish', number: 2, id: 'PVT_orgish' }).boardToken.ready(),
      /users\/orgish\/projects\/2 belongs to Organization orgish, and a board token reads only a board owned by a user account/);
    await assert.rejects(appModeWith({ id: 'PVT_other' }).boardToken.ready(),
      /PRO_EXTRA_BOARDS gives board 'personal' the id PVT_other, but users\/example\/projects\/1 is PVT_personal/);
    await assert.rejects(appModeWith({ number: 9 }).boardToken.ready(), /HTTP 404/);
  });
});

describe('scopeProblem', () => {
  it('accepts exactly repo and read:project, in any order and spacing', () => {
    assert.strictEqual(scopeProblem('repo, read:project'), null);
    assert.strictEqual(scopeProblem(' read:project,repo '), null);
    for (const header of [null, '', 'repo', 'read:project', 'repo, read:project, gist', 'repo,read:project,', 'repo, repo', 'public_repo, read:project']) {
      assert.ok(scopeProblem(header), JSON.stringify(header));
    }
  });
});

describe('the board token\'s configuration', () => {
  const boards = {
    roadmap: { id: 'PVT_roadmap', number: 273, owner: 'giantswarm' },
    personal: { id: 'PVT_personal', number: 1, owner: 'example' },
    team: { id: 'PVT_team', number: 7, owner: 'org-a' },
    inbox: { kind: 'issues', owner: 'example' }
  };
  let configDir;
  let file;
  const env = extra => ({
    PRO_APP_ID: '61', PRO_APP_PRIVATE_KEY_FILE: '/key', PRO_APP_OWNER: 'example', PRO_APP_ORGANIZATION: 'example',
    PRO_BOARD_TOKEN_BOARD: 'users/example/projects/1', PRO_BOARD_TOKEN_FILE: file, ...extra
  });

  before(async () => {
    configDir = await mkdtemp(join(tmpdir(), 'pro-board-token-config-'));
    file = join(configDir, 'token');
    await writeFile(file, `${TOKEN}\n`);
  });

  after(() => rm(configDir, { recursive: true, force: true }));

  it('reads the board and the token file, and is off without them', () => {
    assert.deepStrictEqual(appModeConfigFromEnv(env(), boards).boardToken,
      { boardKey: 'personal', owner: 'example', number: 1, id: 'PVT_personal', tokenFile: file });
    assert.strictEqual(appModeConfigFromEnv(env({ PRO_BOARD_TOKEN_BOARD: 'https://github.com/users/Example/projects/1' }), boards).boardToken.boardKey, 'personal');
    assert.strictEqual(appModeConfigFromEnv(env({ PRO_BOARD_TOKEN_BOARD: '', PRO_BOARD_TOKEN_FILE: '' }), boards).boardToken, undefined);
  });

  it('refuses a board of an organization, more than one board, or a board it doesn\'t know', () => {
    const refused = (extra, pattern, given = boards) => assert.throws(() => appModeConfigFromEnv(env(extra), given), pattern);
    refused({ PRO_BOARD_TOKEN_BOARD: 'orgs/org-a/projects/7' }, /is a board of an organization, and a board token reads only a board owned by a user account/);
    refused({ PRO_BOARD_TOKEN_BOARD: 'users/example/projects/1,users/example/projects/2' }, /names 2 boards, and a board token reads exactly one/);
    refused({ PRO_BOARD_TOKEN_BOARD: 'users/example/projects/1 users/other/projects/3' }, /names 2 boards/);
    refused({ PRO_BOARD_TOKEN_BOARD: 'users/example/projects/9' }, /is none of the boards; add it to PRO_EXTRA_BOARDS/);
    refused({ PRO_BOARD_TOKEN_BOARD: 'users/example/1' }, /must be users\/<user>\/projects\/<number>/);
    refused({}, /is more than one board \(personal, twin\)/, { ...boards, twin: { id: 'PVT_personal', number: 1, owner: 'Example' } });
    refused({ PRO_BOARD_TOKEN_FILE: '' }, /go together/);
    refused({ PRO_BOARD_TOKEN_BOARD: '' }, /go together/);
    assert.throws(() => appModeConfigFromEnv({ PRO_BOARD_TOKEN_BOARD: 'users/example/projects/1', PRO_BOARD_TOKEN_FILE: file }, boards), /need App mode/);
  });

  it('refuses a fine-grained, empty or missing token without quoting it', async () => {
    const oauth = join(configDir, 'oauth');
    await writeFile(oauth, 'gho_secretpart_0123456789');
    assert.throws(() => appModeConfigFromEnv(env({ PRO_BOARD_TOKEN_FILE: oauth }), boards), error =>
      /no classic personal access token/.test(error.message) && !error.message.includes('secretpart'));
    const fineGrained = join(configDir, 'fine-grained');
    await writeFile(fineGrained, 'github_pat_secretpart_0123456789');
    assert.throws(() => appModeConfigFromEnv(env({ PRO_BOARD_TOKEN_FILE: fineGrained }), boards), error =>
      /holds a fine-grained token/.test(error.message) && !error.message.includes('secretpart'));
    const empty = join(configDir, 'empty');
    await writeFile(empty, '\n');
    assert.throws(() => appModeConfigFromEnv(env({ PRO_BOARD_TOKEN_FILE: empty }), boards), /the file is empty/);
    const two = join(configDir, 'two');
    await writeFile(two, `${TOKEN}\n${TOKEN}\n`);
    assert.throws(() => appModeConfigFromEnv(env({ PRO_BOARD_TOKEN_FILE: two }), boards), error =>
      /more than one word/.test(error.message) && !error.message.includes(TOKEN));
    assert.throws(() => appModeConfigFromEnv(env({ PRO_BOARD_TOKEN_FILE: join(configDir, 'missing') }), boards), /can't be read \(ENOENT\)/);
  });

  it('reads a board token outside a known board only after the owner\'s ID is verified', () => {
    const boardToken = new BoardToken({ boardKey: 'personal', owner: 'example', number: 1, id: 'PVT_personal', tokenFile: file, apiUrl: 'https://api.github.com' });
    const params = new URLSearchParams();
    assert.strictEqual(boardToken.refusal('GET', `${BASE}/items`, params), null);
    assert.strictEqual(boardToken.refusal('GET', '/users/EXAMPLE/projectsV2/1/fields', params), null);
    assert.match(boardToken.refusal('GET', '/user/1001/projectsV2/1/items', params), /reads only/);
    boardToken.ownerId = 1001;
    assert.strictEqual(boardToken.refusal('GET', '/user/1001/projectsV2/1/items', params), null);
    assert.match(boardToken.refusal('HEAD', `${BASE}/items`, params), /GET requests only/);
  });
});
