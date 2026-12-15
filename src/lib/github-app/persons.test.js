/**
 * One pro process, two kinds of caller (docs/app-mode.md#persons): an
 * organization's principal acts as the App's installation, a person with
 * their own user access token of the App. Against a fake GitHub and a fake
 * Dex: no real token exists here and nothing is written to GitHub.
 */

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert';
import { createServer, request as httpRequest } from 'node:http';
import { generateKeyPairSync, createSign } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FakeGitHub, appKeyPair } from './fake-github.test.js';

process.env.PRO_APP_ID = '71';
process.env.PRO_EXTRA_BOARDS = JSON.stringify({
  inbox: { kind: 'issues', owner: 'org-a', labels: { 'Up Next': 'up-next', Waiting: 'on-hold' } },
  mine: { id: 'PVT_mine', number: 5, owner: 'user-a', name: 'Mine' }
});
for (const name of ['GITHUB_API_TOKEN', 'GITHUB_OAUTH_CLIENT_ID', 'GITHUB_OAUTH_CLIENT_SECRET', 'OAUTH_BEARER_ONLY', 'OAUTH_ISSUER_URL', 'GITHUB_APP_SLUG']) {
  delete process.env[name];
}

const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { startHTTPServer } = await import('../mcp/http.js');
const { AppMode, appModeConfigFromEnv } = await import('./app-mode.js');
const { PERSON_IDLE_MS } = await import('./persons.js');
const { dexClientSubject } = await import('./callers.js');
const { systemClock, FakeClock } = await import('./clock.js');

const signer = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...signer.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
const BOARD_TOKEN = 'ghp_boardTokenOfThePersonTests01234567';
const INITIALIZE = JSON.stringify({
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } }
});

let github;
let issuer;
let issuerUrl;
let dir;
let keyFile;
let tokenFile;
const servers = [];
const clients = [];

function signed(claims) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ alg: 'RS256', kid: 'k1', typ: 'JWT' })}.${encode(claims)}`;
  return `${unsigned}.${createSign('RSA-SHA256').update(unsigned).end().sign(signer.privateKey, 'base64url')}`;
}

/** The own token of org-a's principal client for pro's audience. */
const principalToken = () => signed({
  iss: issuerUrl, aud: ['pro', 'org-a-principal'], azp: 'org-a-principal',
  sub: dexClientSubject('org-a-principal'), exp: Math.floor(Date.now() / 1000) + 300
});

/** Start pro with the App, both kinds of caller on /mcp. */
async function startPro({ publicUrl, ...config } = {}) {
  if (publicUrl) process.env.OAUTH_ISSUER_URL = publicUrl;
  try {
    const appMode = new AppMode({ appId: 71, privateKeyFile: keyFile, homeOwner: 'org-a', organization: 'org-a', apiUrl: github.url, ...config });
    const server = await startHTTPServer({
      port: 0, appMode, callers: { issuer: issuerUrl, audience: 'pro', organization: 'org-a', clients: ['org-a-principal'] }
    });
    servers.push(server);
    return { appMode, url: new URL(`http://127.0.0.1:${server.address().port}/mcp`) };
  } finally {
    delete process.env.OAUTH_ISSUER_URL;
  }
}

async function connect(url, bearer) {
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${bearer}` } } }));
  clients.push(client);
  return client;
}

/** One raw HTTP request, for the status, headers and body. */
function raw(url, { method = 'GET', path = url.pathname, bearer, body } = {}) {
  const headers = { accept: 'application/json, text/event-stream' };
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  if (body) headers['content-type'] = 'application/json';
  return new Promise((resolve, reject) => {
    const req = httpRequest(new URL(path, url), { method, headers }, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

const text = result => result.content?.[0]?.text;
function ok(result) {
  assert.ok(!result.isError, text(result));
  return result.structuredContent ?? JSON.parse(text(result));
}

before(async () => {
  issuer = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url === '/.well-known/openid-configuration'
      ? { issuer: issuerUrl, jwks_uri: `${issuerUrl}/keys` }
      : { keys: [jwk] }));
  });
  await new Promise(resolve => issuer.listen(0, '127.0.0.1', resolve));
  issuerUrl = `http://127.0.0.1:${issuer.address().port}`;

  github = await new FakeGitHub().start();
  dir = await mkdtemp(join(tmpdir(), 'pro-persons-'));
  const own = appKeyPair();
  github.addApp({ id: 71, slug: 'pro-app', publicKey: own.publicKey });
  github.addApp({ id: 72, slug: 'other-app', publicKey: appKeyPair().publicKey });
  github.install({ appId: 71, id: 7101, account: 'org-a', repositories: ['repo-a', 'repo-b'] });
  github.install({ appId: 71, id: 7102, account: 'giantswarm', repositories: ['roadmap'] });
  github.install({ appId: 71, id: 7103, account: 'user-a', type: 'User', repositories: ['notes'] });
  github.install({ appId: 72, id: 7201, account: 'org-a', repositories: ['repo-a'] });
  const roadmap = github.addBoard({ owner: 'giantswarm', number: 273, nodeId: 'PVT_kwDOAHNM9M4ABvWx', fields: [{ id: 1, name: 'Title', data_type: 'title' }] });
  github.addIssue('giantswarm/roadmap#1');
  github.addItem(roadmap, 'giantswarm/roadmap#1');
  const mine = github.addBoard({ owner: 'user-a', number: 5, nodeId: 'PVT_mine', ownerType: 'User', ownerId: 501, fields: [{ id: 1, name: 'Title', data_type: 'title' }] });
  github.addIssue('user-a/notes#1');
  github.addItem(mine, 'user-a/notes#1');
  github.addIssue('org-a/repo-a#1', { labels: [{ name: 'up-next' }] });
  github.addIssue('org-a/repo-b#1', { labels: [{ name: 'on-hold' }] });
  // user-a reaches repo-a of org-a only; user-b and user-d everything the App's installations hold.
  github.addUserToken('ghu_userA', { id: 1001, login: 'user-a', appId: 71, repositories: { 'org-a': ['repo-a'] } });
  github.addUserToken('ghu_userB', { id: 1002, login: 'user-b', appId: 71 });
  github.addUserToken('ghu_userC', { id: 1003, login: 'user-c', appId: 72 });
  github.addUserToken('ghu_userD', { id: 1004, login: 'user-d', appId: 71 });
  github.classicTokens.set(BOARD_TOKEN, { login: 'user-a', scopes: 'repo, read:project' });
  keyFile = join(dir, 'pro-app.pem');
  await writeFile(keyFile, own.privateKey, { mode: 0o600 });
  tokenFile = join(dir, 'board-token');
  await writeFile(tokenFile, BOARD_TOKEN, { mode: 0o600 });
});

after(async () => {
  await Promise.all(clients.map(client => client.close().catch(() => {})));
  for (const server of servers) {
    server.closeAllConnections?.();
    server.close();
  }
  issuer?.close();
  await github.stop();
  await rm(dir, { recursive: true, force: true });
});

beforeEach(() => {
  github.requests = [];
});

describe('one process for an organization\'s principal and a person', () => {
  let pro;

  before(async () => {
    pro = await startPro({ publicUrl: 'http://pro.example' });
  });

  it('answers a bearer of neither kind with 401 and a challenge naming the metadata, before any GitHub request', async () => {
    for (const bearer of [undefined, 'ghp_classic', 'gho_oauth', 'github_pat_fine', 'not-a-token']) {
      const res = await raw(pro.url, { method: 'POST', bearer, body: INITIALIZE });
      assert.strictEqual(res.status, 401, bearer);
      assert.match(res.headers['www-authenticate'], /resource_metadata="http:\/\/pro\.example\/\.well-known\/oauth-protected-resource\/mcp"/, bearer);
    }
    assert.deepStrictEqual(github.requests, []);
  });

  it('serves RFC 9728 metadata for the person path, naming GitHub as the authorization server', async () => {
    for (const path of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']) {
      const res = await raw(pro.url, { path });
      assert.strictEqual(res.status, 200, path);
      const metadata = JSON.parse(res.body);
      assert.strictEqual(metadata.resource, 'http://pro.example/mcp');
      assert.deepStrictEqual(metadata.authorization_servers, ['https://github.com/login/oauth']);
    }
  });

  it('serves the principal as the App\'s installation and the person with their own token', async () => {
    const asApp = ok(await (await connect(pro.url, principalToken())).callTool({ name: 'list_issues', arguments: {} }));
    const appRequests = github.requests.splice(0);
    assert.ok(appRequests.some(request => request.token), 'the installation\'s token');
    assert.ok(appRequests.every(request => !request.userToken), 'no person\'s token');

    const asPerson = ok(await (await connect(pro.url, 'ghu_userB')).callTool({ name: 'list_issues', arguments: {} }));
    assert.deepStrictEqual(asPerson.issues.map(issue => issue.issue), asApp.issues.map(issue => issue.issue));
    assert.deepStrictEqual(asPerson.issues.map(issue => issue.issue), ['https://github.com/giantswarm/roadmap/issues/1']);
    const personRequests = github.requests.splice(0);
    // The App's slug, read once with its JWT; everything else with the person's own token.
    assert.deepStrictEqual(personRequests.filter(request => !request.userToken).map(request => request.path), ['/app']);
    assert.ok(personRequests.every(request => !request.token), 'no installation token for a person');
    assert.ok(personRequests.some(request => request.path === '/orgs/giantswarm/projectsV2/273/items'));
  });

  it('never answers one person from another person\'s cache', async () => {
    const items = () => github.requests.filter(request => request.path === '/orgs/giantswarm/projectsV2/273/items');
    const a = await connect(pro.url, 'ghu_userA');
    ok(await a.callTool({ name: 'list_issues', arguments: {} }));
    ok(await a.callTool({ name: 'list_issues', arguments: {} }));
    assert.deepStrictEqual(items().map(request => [request.userToken, Boolean(request.ifNoneMatch), request.status]),
      [['ghu_userA', false, 200], ['ghu_userA', true, 304]]);
    github.requests = [];
    ok(await (await connect(pro.url, 'ghu_userD')).callTool({ name: 'list_issues', arguments: {} }));
    assert.deepStrictEqual(items().map(request => [request.userToken, Boolean(request.ifNoneMatch), request.status]),
      [['ghu_userD', false, 200]]);
  });

  it('reads a repository issue board with a person\'s grant, from the repositories they reach', async () => {
    const listed = async bearer => ok(await (await connect(pro.url, bearer)).callTool({ name: 'list_issues', arguments: { board: 'inbox' } }))
      .issues.map(issue => issue.issue);
    assert.deepStrictEqual(await listed('ghu_userA'), ['https://github.com/org-a/repo-a/issues/1']);
    assert.deepStrictEqual(github.requestsTo(/\/installations?\//).map(request => [request.path, request.userToken]), [
      ['/user/installations/7101/repositories', 'ghu_userA']
    ]);
    assert.ok(github.requestsTo(/^GET \/user\/installations$/).some(request => request.userToken === 'ghu_userA'));
    assert.deepStrictEqual(await listed('ghu_userB'), ['https://github.com/org-a/repo-a/issues/1', 'https://github.com/org-a/repo-b/issues/1']);
    assert.deepStrictEqual(await listed(principalToken()), ['https://github.com/org-a/repo-a/issues/1', 'https://github.com/org-a/repo-b/issues/1']);
  });

  it('lets a person write with their own grant while the App\'s writes are off', async () => {
    const update = { name: 'update_issue_field', arguments: { board: 'inbox', issueUrl: 'org-a/repo-b#1', fieldName: 'Status', value: 'Up Next' } };
    const refused = await (await connect(pro.url, principalToken())).callTool(update);
    assert.strictEqual(refused.isError, true);
    assert.match(text(refused), /Writes are off/);
    assert.deepStrictEqual(github.requests, []);

    assert.strictEqual(ok(await (await connect(pro.url, 'ghu_userB')).callTool(update)).value, 'Up Next');
    assert.deepStrictEqual(github.requestsTo(/^(POST|DELETE) /).map(request => [request.method, request.path, request.userToken]), [
      ['POST', '/repos/org-a/repo-b/issues/1/labels', 'ghu_userB'],
      ['DELETE', '/repos/org-a/repo-b/issues/1/labels/on-hold', 'ghu_userB']
    ]);
    assert.deepStrictEqual(github.issues.get('org-a/repo-b#1').labels.map(label => label.name), ['up-next']);
  });

  it('shows a person the App\'s claim, counts no marker of a person, and refuses a person\'s claim before any GitHub request', async () => {
    const ref = 'org-a/repo-a#1';
    const marker = '<!-- pro-claim {"installation":7101,"organization":"org-a"} -->';
    github.addComment(ref, { body: marker, user: { login: 'user-b', type: 'User' }, appId: 71 });
    const ours = github.addComment(ref, { body: marker, user: { login: 'pro-app[bot]', type: 'Bot' }, appId: 71 });
    const a = await connect(pro.url, 'ghu_userA');
    const { claim } = ok(await a.callTool({ name: 'get_issue_details', arguments: { board: 'inbox', issueUrl: ref } }));
    assert.deepStrictEqual([claim.ours, claim.commentId, claim.claims], [true, ours.id, 1]);
    github.requests = [];
    for (const name of ['claim_issue', 'unclaim_issue']) {
      const result = await a.callTool({ name, arguments: { issueUrl: ref } });
      assert.strictEqual(result.isError, true, name);
      assert.match(text(result), /user-a's call acts with their own grant of the App, and a marker it wrote would not count as a claim/);
    }
    assert.deepStrictEqual(github.requests, []);
  });

  it('refuses a user access token of another App with 401, after confirming it at GitHub', async () => {
    const res = await raw(pro.url, { method: 'POST', bearer: 'ghu_userC', body: INITIALIZE });
    assert.strictEqual(res.status, 401);
    assert.match(res.headers['www-authenticate'], /not a user access token of the GitHub App pro-app/);
    assert.ok(github.requests.every(request => ['/user', '/user/installations'].includes(request.path)));
  });
});

describe('the App\'s slug for the person path', () => {
  const clock = { offset: 0, now: () => Date.now() + clock.offset, sleep: systemClock.sleep };

  it('is read at the first person\'s call, never at startup: a failure answers 500 and leaves the principal alone', async () => {
    const pro = await startPro({ clock });
    assert.deepStrictEqual(github.requests, [], 'no GitHub request at startup');
    github.failNext = { status: 503, message: 'Service unavailable' };
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await raw(pro.url, { method: 'POST', bearer: 'ghu_userB', body: INITIALIZE });
      assert.strictEqual(res.status, 500);
      assert.match(JSON.parse(res.body).error_description, /the slug of the GitHub App 71 is unknown .*HTTP 503.*set GITHUB_APP_SLUG/);
    }
    assert.deepStrictEqual(github.requests.map(request => request.path), ['/app'], 'one try a minute, and the person\'s token never sent');
    ok(await (await connect(pro.url, principalToken())).callTool({ name: 'list_issues', arguments: {} }));

    clock.offset += 61_000;
    ok(await (await connect(pro.url, 'ghu_userB')).callTool({ name: 'list_issues', arguments: {} }));
  });

  it('comes from GITHUB_APP_SLUG while GET /app fails', async () => {
    const pro = await startPro({ appSlug: 'pro-app' });
    github.failNext = { status: 503, message: 'Service unavailable' };
    ok(await (await connect(pro.url, 'ghu_userB')).callTool({ name: 'list_issues', arguments: {} }));
  });

  it('refuses every person when GITHUB_APP_SLUG names another App than the key\'s', async () => {
    const pro = await startPro({ appSlug: 'other-app' });
    const res = await raw(pro.url, { method: 'POST', bearer: 'ghu_userC', body: INITIALIZE });
    assert.strictEqual(res.status, 500);
    assert.match(JSON.parse(res.body).error_description, /GITHUB_APP_SLUG is other-app, but PRO_APP_ID is the GitHub App pro-app/);
    assert.deepStrictEqual(github.requests.map(request => request.path), ['/app'], 'the token never sent');
  });
});

describe('a personal installation\'s values', () => {
  it('start as before: no metadata, the principals\' 401, and no GitHub request at startup', async () => {
    const pro = await startPro();
    assert.strictEqual((await raw(pro.url, { path: '/.well-known/oauth-protected-resource/mcp' })).status, 404);
    const res = await raw(pro.url, { method: 'POST', body: INITIALIZE });
    assert.strictEqual(res.status, 401);
    assert.doesNotMatch(res.headers['www-authenticate'], /resource_metadata/);
    assert.deepStrictEqual(github.requests, []);
  });

  it('read the board token\'s board with the board token for the principal, and with a person\'s own grant for a person', async () => {
    const pro = await startPro({ boardToken: { boardKey: 'mine', owner: 'user-a', number: 5, id: 'PVT_mine', tokenFile } });
    const asApp = ok(await (await connect(pro.url, principalToken())).callTool({ name: 'list_issues', arguments: { board: 'mine' } }));
    assert.deepStrictEqual(asApp.issues.map(issue => issue.issue), ['https://github.com/user-a/notes/issues/1']);
    github.requests = [];
    // GitHub lets no App read a board of a user account, a person's grant through the App included.
    const asPerson = await (await connect(pro.url, 'ghu_userA')).callTool({ name: 'list_issues', arguments: { board: 'mine' } });
    assert.strictEqual(asPerson.isError, true);
    assert.match(text(asPerson), /HTTP 403/);
    assert.ok(github.requests.every(request => !request.classic && !request.token), 'neither the board token nor an installation token');
    assert.ok(github.requests.some(request => request.path === '/users/user-a/projectsV2/5/fields' && request.userToken === 'ghu_userA'));
  });

  it('are read as before, and the App takes OAUTH_BEARER_ONLY and GITHUB_APP_SLUG but no other token', () => {
    const env = {
      PRO_APP_ID: '71', PRO_APP_PRIVATE_KEY_FILE: keyFile, PRO_APP_OWNER: 'user-a', PRO_APP_ORGANIZATION: 'org-a',
      PRO_APP_CALLER_ISSUER: 'https://dex.example.org', PRO_APP_CALLER_AUDIENCE: 'pro', PRO_APP_CALLER_CLIENTS: 'org-a-principal',
      PRO_LANE_ADDRESS: '127.0.0.1:8081', PRO_BOARD_TOKEN_BOARD: 'users/user-a/projects/5', PRO_BOARD_TOKEN_FILE: tokenFile
    };
    const boards = { mine: { id: 'PVT_mine', number: 5, owner: 'user-a', name: 'Mine' }, inbox: { kind: 'issues', owner: 'user-a', name: 'Inbox' } };
    const config = appModeConfigFromEnv(env, boards);
    assert.strictEqual(config.appSlug, undefined);
    assert.strictEqual(config.writes, false);
    assert.strictEqual(config.laneAddress, '127.0.0.1:8081');
    assert.strictEqual(config.boardToken.boardKey, 'mine');
    assert.strictEqual(appModeConfigFromEnv({ ...env, GITHUB_APP_SLUG: ' pro-app ', OAUTH_BEARER_ONLY: 'true' }, boards).appSlug, 'pro-app');
    for (const name of ['GITHUB_API_TOKEN', 'GITHUB_OAUTH_CLIENT_ID']) {
      assert.throws(() => appModeConfigFromEnv({ ...env, [name]: 'x' }, boards), new RegExp(`${name} must be unset`));
    }
  });
});

describe('Persons', () => {
  const appModeAt = clock => new AppMode({ appId: 1, privateKeyFile: '/nonexistent', homeOwner: 'org-a', organization: 'org-a', apiUrl: 'http://127.0.0.1:9', clock });

  it('keeps one context per person, sending with their latest token, and none of another\'s or the App\'s', async () => {
    const appMode = appModeAt(new FakeClock());
    const first = appMode.persons.contextOf({ id: 1, login: 'user-a', token: 'ghu_1' });
    assert.strictEqual(appMode.persons.contextOf({ id: 1, login: 'user-a', token: 'ghu_2' }), first);
    assert.strictEqual(await first.lane.token(), 'ghu_2');
    const other = appMode.persons.contextOf({ id: 2, login: 'user-b', token: 'ghu_3' });
    for (const part of ['lane', 'itemIndex', 'claimCache']) assert.notStrictEqual(other[part], first[part], part);
    assert.notStrictEqual(other.lane.cache, first.lane.cache);
    assert.deepStrictEqual(Object.keys(first.app), ['app'], 'the App\'s identity, never its installations');
    assert.deepStrictEqual(await first.laneFor('giantswarm'), { lane: first.lane, installed: true });
    assert.ok(![...appMode.lanes.values()].includes(first.lane));
  });

  it('drops a person\'s context when idle', async () => {
    const clock = new FakeClock();
    const { persons } = appModeAt(clock);
    const a = persons.contextOf({ id: 1, login: 'user-a', token: 'ghu_1' });
    const b = persons.contextOf({ id: 2, login: 'user-b', token: 'ghu_2' });
    await clock.advance(PERSON_IDLE_MS / 2);
    persons.contextOf({ id: 2, login: 'user-b', token: 'ghu_2' });
    await clock.advance(PERSON_IDLE_MS / 2 + 60_000);
    assert.strictEqual(persons.contextOf({ id: 2, login: 'user-b', token: 'ghu_2' }), b);
    assert.ok(!persons.contexts.has(1));
    assert.notStrictEqual(persons.contextOf({ id: 1, login: 'user-a', token: 'ghu_1' }), a);
  });

  it('refuses a person without a verified GitHub user ID, login and token', () => {
    const { persons } = appModeAt(new FakeClock());
    for (const person of [{ login: 'user-a', token: 'ghu_1' }, { id: 1, token: 'ghu_1' }, { id: 1, login: 'user-a' }]) {
      assert.throws(() => persons.contextOf(person), /verified GitHub user ID, login and token/);
    }
  });
});
