/**
 * App mode over HTTP: only the organization's own principal may call, and
 * its token never goes to GitHub.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { createServer } from 'node:http';
import { generateKeyPairSync, createSign } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FakeGitHub, appKeyPair } from './fake-github.test.js';

delete process.env.GITHUB_API_TOKEN;
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { startHTTPServer } = await import('../mcp/http.js');
const { Forge } = await import('./forge.js');

const signer = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...signer.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };

function token(claims) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ alg: 'RS256', kid: 'k1', typ: 'JWT' })}.${encode(claims)}`;
  return `${unsigned}.${createSign('RSA-SHA256').update(unsigned).end().sign(signer.privateKey, 'base64url')}`;
}

describe('App mode over HTTP', () => {
  let github;
  let issuer;
  let issuerUrl;
  let pro;
  let proUrl;
  let dir;

  before(async () => {
    issuer = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/.well-known/openid-configuration') {
        res.end(JSON.stringify({ issuer: issuerUrl, jwks_uri: `${issuerUrl}/keys` }));
      } else {
        res.end(JSON.stringify({ keys: [jwk] }));
      }
    });
    await new Promise(resolve => issuer.listen(0, '127.0.0.1', resolve));
    issuerUrl = `http://127.0.0.1:${issuer.address().port}`;

    github = await new FakeGitHub().start();
    dir = await mkdtemp(join(tmpdir(), 'pro-http-app-'));
    const { publicKey, privateKey } = appKeyPair();
    github.addApp({ id: 61, slug: 'bumblebee-forge', publicKey });
    github.install({ appId: 61, id: 6101, account: 'giantswarm' });
    const board = github.addBoard({ owner: 'giantswarm', number: 273, nodeId: 'PVT_kwDOAHNM9M4ABvWx', fields: [{ id: 1, name: 'Title', data_type: 'title' }] });
    github.addIssue('giantswarm/roadmap#1');
    github.addItem(board, 'giantswarm/roadmap#1');
    const keyFile = join(dir, 'app.pem');
    await writeFile(keyFile, privateKey, { mode: 0o600 });

    const forge = new Forge({ appId: 61, privateKeyFile: keyFile, homeOwner: 'giantswarm', apiUrl: github.url });
    pro = await startHTTPServer({
      port: 0,
      forge,
      callers: { issuer: issuerUrl, audience: 'pro', subjects: ['client:bumblebee'] }
    });
    proUrl = new URL(`http://127.0.0.1:${pro.address().port}/mcp`);
  });

  after(async () => {
    pro?.close();
    issuer?.close();
    await github.stop();
    await rm(dir, { recursive: true, force: true });
  });

  async function connect(bearer) {
    const client = new Client({ name: 'test', version: '0' });
    const headers = bearer ? { authorization: `Bearer ${bearer}` } : {};
    await client.connect(new StreamableHTTPClientTransport(proUrl, { requestInit: { headers } }));
    return client;
  }

  const exp = () => Math.floor(Date.now() / 1000) + 300;

  it('refuses a call without the organization\'s principal', async () => {
    await assert.rejects(connect(null), /401|Unauthorized|invalid_token/i);
    await assert.rejects(connect(token({ iss: issuerUrl, aud: 'pro', sub: 'client:graveler', exp: exp() })), /401|Unauthorized|invalid_token/i);
    await assert.rejects(connect(token({ iss: issuerUrl, aud: 'other', sub: 'client:bumblebee', exp: exp() })), /401|Unauthorized|invalid_token/i);
    await assert.rejects(connect(token({ iss: issuerUrl, aud: 'pro', sub: 'client:bumblebee', exp: 1000 })), /401|Unauthorized|invalid_token/i);
    assert.strictEqual(github.requests.length, 0);
  });

  it('serves the organization\'s principal as the App, never sending its token to GitHub', async () => {
    const bearer = token({ iss: issuerUrl, aud: 'pro', sub: 'client:bumblebee', exp: exp() });
    const client = await connect(bearer);
    const result = await client.callTool({ name: 'list_issues', arguments: {} });
    assert.strictEqual(result.isError, undefined, result.content?.[0]?.text);
    assert.strictEqual(result.structuredContent.count, 1);
    assert.ok(github.requests.length > 0);
    for (const request of github.requests) {
      assert.ok(!request.auth.includes(bearer), `${request.path} carried the caller's token`);
    }
    await client.close();
  });
});
