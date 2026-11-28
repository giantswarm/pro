/**
 * Who may call pro in App mode over HTTP (docs/app-mode.md#callers): only
 * the App's own organization. pro learns the calling organization from one
 * place, a verified token for its own audience: never from an argument, a
 * header or a repository owner. pro verifies the token's signature against
 * the issuer's keys, its issuer, audience and lifetime, and then that the
 * token is the organization's:
 *
 * - With principal clients configured (Dex): `azp` is one of the
 *   organization's principal clients and `sub` is Dex's subject of that
 *   client itself, so the token is the client's own (client_credentials),
 *   not a person's who signed in through it.
 * - Otherwise: the organization claim names the App's organization.
 *
 * Any other call is refused before any GitHub request. The token is never
 * used towards GitHub.
 */

import { createPublicKey, verify } from 'node:crypto';
import { InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';

const KEYS_TTL_MS = 10 * 60_000;
const KEYS_REFETCH_MIN_MS = 60_000;
const SKEW_S = 30;
const ALGORITHMS = {
  RS256: { hash: 'sha256' },
  RS384: { hash: 'sha384' },
  RS512: { hash: 'sha512' },
  ES256: { hash: 'sha256', dsaEncoding: 'ieee-p1363' },
  ES384: { hash: 'sha384', dsaEncoding: 'ieee-p1363' }
};

/** The token claim that names the calling organization, unless configured otherwise. */
export const DEFAULT_ORGANIZATION_CLAIM = 'organization';

/**
 * Dex's subject of a client acting as itself (client_credentials): base64url,
 * unpadded, of the protobuf IDTokenSubject {user_id: clientId} without a
 * connector ID.
 * @param {string} clientId
 * @returns {string}
 */
export function dexClientSubject(clientId) {
  const id = Buffer.from(clientId, 'utf8');
  const length = [];
  for (let n = id.length; ; n >>>= 7) {
    if (n < 0x80) {
      length.push(n);
      break;
    }
    length.push((n & 0x7f) | 0x80);
  }
  return Buffer.concat([Buffer.from([0x0a, ...length]), id]).toString('base64url');
}

/**
 * Read the caller check from the environment.
 * @param {Object} env
 * @param {string} organization - The App's organization (PRO_APP_ORGANIZATION)
 * @returns {{issuer: string, audience: string, organization: string, organizationClaim: string, clients: string[]}}
 * @throws {Error} When App mode over HTTP has no caller check configured
 */
export function callerConfigFromEnv(env, organization) {
  const issuer = env.PRO_APP_CALLER_ISSUER;
  const audience = env.PRO_APP_CALLER_AUDIENCE;
  if (!issuer || !audience || !organization) {
    throw new Error('App mode over HTTP needs PRO_APP_CALLER_ISSUER, PRO_APP_CALLER_AUDIENCE and PRO_APP_ORGANIZATION: only a verified token of the App\'s own organization may act as its App');
  }
  return {
    issuer: issuer.replace(/\/+$/, ''),
    audience,
    organization,
    organizationClaim: env.PRO_APP_CALLER_ORGANIZATION_CLAIM || DEFAULT_ORGANIZATION_CLAIM,
    clients: (env.PRO_APP_CALLER_CLIENTS || '').split(',').map(client => client.trim()).filter(Boolean)
  };
}

/**
 * A bearer verifier for the MCP SDK's requireBearerAuth.
 * @param {{issuer: string, audience: string, organization: string, organizationClaim?: string, clients?: string[]}} config
 * @param {Object} [options]
 * @param {Function} [options.fetch]
 * @param {() => number} [options.now]
 */
export function createCallerVerifier(config, { fetch = globalThis.fetch, now = () => Date.now() } = {}) {
  const organizationClaim = config.organizationClaim || DEFAULT_ORGANIZATION_CLAIM;
  let keys = null;
  let fetchedAt = 0;

  async function loadKeys() {
    const discovery = await (await fetch(`${config.issuer}/.well-known/openid-configuration`)).json();
    if (discovery.issuer?.replace(/\/+$/, '') !== config.issuer || !discovery.jwks_uri) {
      throw new Error(`OIDC discovery of ${config.issuer} names another issuer or no jwks_uri`);
    }
    const jwks = await (await fetch(discovery.jwks_uri)).json();
    keys = new Map((jwks.keys || []).filter(key => key.kid).map(key => [key.kid, key]));
    fetchedAt = now();
  }

  async function keyFor(kid) {
    if (!keys || now() - fetchedAt > KEYS_TTL_MS || (!keys.has(kid) && now() - fetchedAt > KEYS_REFETCH_MIN_MS)) {
      await loadKeys();
    }
    return keys.get(kid);
  }

  return {
    async verifyAccessToken(token) {
      const parts = token.split('.');
      if (parts.length !== 3) throw new InvalidTokenError('The bearer is not a signed token');
      let header;
      let claims;
      try {
        header = JSON.parse(Buffer.from(parts[0], 'base64url').toString());
        claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
      } catch {
        throw new InvalidTokenError('The bearer is not a signed token');
      }
      const algorithm = ALGORITHMS[header.alg];
      if (!algorithm) throw new InvalidTokenError(`Unsupported token algorithm ${header.alg}`);
      const jwk = await keyFor(header.kid);
      if (!jwk) throw new InvalidTokenError('The token is signed by an unknown key');
      const valid = verify(
        algorithm.hash,
        Buffer.from(`${parts[0]}.${parts[1]}`),
        { key: createPublicKey({ key: jwk, format: 'jwk' }), ...(algorithm.dsaEncoding ? { dsaEncoding: algorithm.dsaEncoding } : {}) },
        Buffer.from(parts[2], 'base64url')
      );
      if (!valid) throw new InvalidTokenError('The token signature is invalid');

      const seconds = now() / 1000;
      const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      if (claims.iss?.replace(/\/+$/, '') !== config.issuer) throw new InvalidTokenError('The token is from another issuer');
      if (!audiences.includes(config.audience)) throw new InvalidTokenError('The token is for another audience');
      if (typeof claims.exp !== 'number' || claims.exp < seconds - SKEW_S) throw new InvalidTokenError('The token has expired');
      if (typeof claims.nbf === 'number' && claims.nbf > seconds + SKEW_S) throw new InvalidTokenError('The token is not valid yet');
      let organization;
      let clientId = claims.sub ?? '';
      if (config.clients?.length) {
        // Dex: the organization's principal client, acting as itself.
        const client = claims.azp ?? (audiences.length === 1 ? audiences[0] : undefined);
        if (!config.clients.includes(client)) {
          throw new InvalidTokenError(`The token is for client ${client ?? 'unknown'}, not one of ${config.organization}'s principals: it may not act as ${config.organization}'s App`);
        }
        if (claims.sub !== dexClientSubject(client)) {
          throw new InvalidTokenError(`The token is not ${client}'s own: a person signed in through it may not act as ${config.organization}'s App`);
        }
        organization = config.organization;
        clientId = client;
      } else {
        organization = claims[organizationClaim];
        if (typeof organization !== 'string' || organization === '') {
          throw new InvalidTokenError(`The token names no organization (claim ${organizationClaim})`);
        }
        if (organization !== config.organization) {
          throw new InvalidTokenError(`The token is ${organization}'s: it may not act as ${config.organization}'s App`);
        }
      }
      return { token, clientId, scopes: [], expiresAt: claims.exp, extra: { organization, subject: claims.sub } };
    }
  };
}
