import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { createServer } from 'node:http';
import { generateKeyPairSync, createSign } from 'node:crypto';

import { createCallerVerifier, callerConfigFromEnv, dexClientSubject } from './callers.js';

const signer = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...signer.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };

function token(claims) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ alg: 'RS256', kid: 'k1', typ: 'JWT' })}.${encode(claims)}`;
  return `${unsigned}.${createSign('RSA-SHA256').update(unsigned).end().sign(signer.privateKey, 'base64url')}`;
}

describe('the caller check', () => {
  let issuer;
  let issuerUrl;
  const exp = () => Math.floor(Date.now() / 1000) + 300;

  before(async () => {
    issuer = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(req.url.endsWith('openid-configuration')
        ? { issuer: issuerUrl, jwks_uri: `${issuerUrl}/keys` }
        : { keys: [jwk] }));
    });
    await new Promise(resolve => issuer.listen(0, '127.0.0.1', resolve));
    issuerUrl = `http://127.0.0.1:${issuer.address().port}`;
  });

  after(() => issuer.close());

  it('encodes Dex\'s subject of a client acting as itself', () => {
    // 0x0a, the length, then the client ID: protobuf IDTokenSubject{user_id}.
    assert.strictEqual(dexClientSubject('bumblebee-principal'), Buffer.from([0x0a, 19, ...Buffer.from('bumblebee-principal')]).toString('base64url'));
    const long = 'c'.repeat(200);
    assert.deepStrictEqual([...Buffer.from(dexClientSubject(long), 'base64url').subarray(0, 3)], [0x0a, 0xc8, 0x01]);
  });

  describe('with the organization\'s principal clients (Dex)', () => {
    const config = () => ({ issuer: issuerUrl, audience: 'pro-client', organization: 'bumblebee', clients: ['bumblebee-principal'] });
    const own = () => ({ iss: issuerUrl, aud: ['pro-client', 'bumblebee-principal'], azp: 'bumblebee-principal', sub: dexClientSubject('bumblebee-principal'), exp: exp() });

    it('accepts the principal client\'s own token for pro\'s audience', async () => {
      const info = await createCallerVerifier(config()).verifyAccessToken(token(own()));
      assert.strictEqual(info.extra.organization, 'bumblebee');
      assert.strictEqual(info.clientId, 'bumblebee-principal');
    });

    it('refuses a person who signed in through the principal client', async () => {
      const person = { ...own(), sub: Buffer.from([0x0a, 5, ...Buffer.from('alice'), 0x12, 3, ...Buffer.from('ldap')]).toString('base64url') };
      await assert.rejects(createCallerVerifier(config()).verifyAccessToken(token(person)), /not bumblebee-principal's own/);
    });

    it('refuses another organization\'s principal and another audience', async () => {
      const other = { ...own(), azp: 'graveler-principal', aud: ['pro-client', 'graveler-principal'], sub: dexClientSubject('graveler-principal') };
      await assert.rejects(createCallerVerifier(config()).verifyAccessToken(token(other)), /not one of bumblebee's principals/);
      await assert.rejects(createCallerVerifier(config()).verifyAccessToken(token({ ...own(), aud: ['devctl-client', 'bumblebee-principal'] })), /another audience/);
    });
  });

  describe('with an organization claim', () => {
    const config = () => ({ issuer: issuerUrl, audience: 'forge-pro', organization: 'bumblebee' });

    it('accepts the App\'s organization and refuses any other or none', async () => {
      const claims = { iss: issuerUrl, aud: 'forge-pro', sub: 'x', exp: exp() };
      const verifier = createCallerVerifier(config());
      assert.strictEqual((await verifier.verifyAccessToken(token({ ...claims, organization: 'bumblebee' }))).extra.organization, 'bumblebee');
      await assert.rejects(verifier.verifyAccessToken(token({ ...claims, organization: 'graveler' })), /graveler's/);
      await assert.rejects(verifier.verifyAccessToken(token(claims)), /names no organization/);
    });
  });

  it('reads the principal clients from the environment', () => {
    const config = callerConfigFromEnv({ PRO_APP_CALLER_ISSUER: 'https://dex.example/', PRO_APP_CALLER_AUDIENCE: 'pro-client', PRO_APP_CALLER_CLIENTS: 'bumblebee-principal, bumblebee-ci' }, 'bumblebee');
    assert.deepStrictEqual(config, { issuer: 'https://dex.example', audience: 'pro-client', organization: 'bumblebee', organizationClaim: 'organization', clients: ['bumblebee-principal', 'bumblebee-ci'] });
  });
});
