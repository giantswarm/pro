/**
 * Who may call pro in App mode over HTTP (docs/app-mode.md#callers): only
 * the App's own organization. pro learns the calling organization from one
 * place, a verified token for its own audience: never from an argument, a
 * header or a repository owner. pro verifies the token's signature against
 * the issuer's keys, its issuer, audience and lifetime, and that its
 * organization claim names the App's organization. Any other call is
 * refused before any GitHub request. The token is never used towards GitHub.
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
 * Read the caller check from the environment.
 * @param {Object} env
 * @param {string} organization - The App's organization (PRO_APP_ORGANIZATION)
 * @returns {{issuer: string, audience: string, organization: string, organizationClaim: string}}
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
    organizationClaim: env.PRO_APP_CALLER_ORGANIZATION_CLAIM || DEFAULT_ORGANIZATION_CLAIM
  };
}

/**
 * A bearer verifier for the MCP SDK's requireBearerAuth.
 * @param {{issuer: string, audience: string, organization: string, organizationClaim?: string}} config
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
      const organization = claims[organizationClaim];
      if (typeof organization !== 'string' || organization === '') {
        throw new InvalidTokenError(`The token names no organization (claim ${organizationClaim})`);
      }
      if (organization !== config.organization) {
        throw new InvalidTokenError(`The token is ${organization}'s: it may not act as ${config.organization}'s App`);
      }
      return { token, clientId: claims.sub ?? '', scopes: [], expiresAt: claims.exp, extra: { organization, subject: claims.sub } };
    }
  };
}
