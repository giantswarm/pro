/**
 * The workspace GitHub App: its JWT, its installations and their
 * tokens. The private key is read from a file (the Secret's volume) at each
 * mint, so a rotated key needs no restart. Only this module reads it, and no
 * installation token leaves the lanes that use it.
 *
 * App requests authenticate with the App's JWT, not an installation token,
 * so they count against no installation's budget and bypass the lanes.
 */

import { createSign } from 'node:crypto';
import { readFile } from 'node:fs/promises';

/** Mint again this long before a token expires. */
const TOKEN_RENEW_MS = 5 * 60_000;
/**
 * The shortest life a minted token is used for. A token GitHub says has
 * expired or nearly so means this clock and GitHub's disagree: using it for
 * a while, until GitHub answers 401, beats minting on every request.
 */
const MIN_TOKEN_USE_MS = 10 * 60_000;
/** How long "not installed on this account" is believed. */
const NOT_INSTALLED_TTL_MS = 5 * 60_000;
/** How long an installation is believed before it is read again, for changed permissions. */
const INSTALLATION_TTL_MS = 60 * 60_000;
/** App permissions that have no read level: a read-only token leaves them out. */
const WRITE_ONLY_PERMISSIONS = new Set(['workflows', 'profile']);
const API_VERSION = '2026-03-10';

/** Repository names by their account's lowercase login, from a list of owner/name. */
function repositoriesByAccount(repositories) {
  const accounts = new Map();
  for (const repository of repositories) {
    const [owner, name] = repository.split('/');
    const key = owner.toLowerCase();
    accounts.set(key, [...(accounts.get(key) ?? []), name]);
  }
  return accounts;
}

export class GitHubApp {
  /**
   * @param {Object} options
   * @param {string} options.appId - The App's ID or client ID: the JWT's issuer
   * @param {string} options.privateKeyFile - Path of the App's PEM private key
   * @param {string} options.apiUrl - GitHub's REST API root
   * @param {boolean} options.writes - false narrows every token to read
   * @param {string[]} [options.repositories] - owner/name: the only repositories a token is minted for; unset, every one of the installation
   * @param {Function} [options.fetch]
   * @param {() => number} [options.now]
   */
  constructor({ appId, privateKeyFile, apiUrl, writes, repositories, fetch = globalThis.fetch, now = () => Date.now() }) {
    this.appId = String(appId);
    this.privateKeyFile = privateKeyFile;
    this.api = new URL(apiUrl.endsWith('/') ? apiUrl : `${apiUrl}/`);
    this.writes = writes;
    this.repositories = repositories && repositoriesByAccount(repositories);
    this.httpFetch = fetch;
    this.now = now;
    this.installations = new Map();
    this.tokens = new Map();
    this.identity = null;
  }

  /** A JWT for the App, valid for nine minutes from a minute ago. */
  async jwt() {
    const key = await readFile(this.privateKeyFile, 'utf8');
    const now = Math.floor(this.now() / 1000);
    const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: now - 60, exp: now + 540, iss: this.appId })}`;
    const signature = createSign('RSA-SHA256').update(unsigned).end().sign(key, 'base64url');
    return `${unsigned}.${signature}`;
  }

  /** One request authenticated as the App. */
  async request(method, path, body) {
    const response = await this.httpFetch(new URL(path.replace(/^\//, ''), this.api), {
      method,
      redirect: 'error',
      headers: {
        authorization: `Bearer ${await this.jwt()}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': API_VERSION,
        'user-agent': 'giantswarm-pro',
        ...(body ? { 'content-type': 'application/json' } : {})
      },
      body: body ? JSON.stringify(body) : undefined
    });
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { message: text };
    }
    return { status: response.status, data };
  }

  /** The App's own id and slug: its bot is `<slug>[bot]`. */
  async app() {
    if (!this.identity) {
      const { status, data } = await this.request('GET', '/app');
      if (status !== 200) {
        throw new Error(`GitHub refused the App's JWT (HTTP ${status}${data?.message ? `: ${data.message}` : ''}); check the App ID and private key`);
      }
      this.identity = { id: data.id, slug: data.slug, bot: `${data.slug}[bot]` };
    }
    return this.identity;
  }

  /**
   * The App's installation on an account, or null when it has none there. An
   * account none of the configured repositories is on counts as one without.
   * @param {string} owner - Organization or user login
   * @returns {Promise<{id: number, account: string, accountType: string, permissions: Object}|null>}
   */
  async installation(owner) {
    const key = owner.toLowerCase();
    if (this.repositories && !this.repositories.has(key)) return null;
    const known = this.installations.get(key);
    if (known && this.now() < known.until) return known.installation;

    let found = null;
    for (const path of [`/orgs/${encodeURIComponent(owner)}/installation`, `/users/${encodeURIComponent(owner)}/installation`]) {
      const { status, data } = await this.request('GET', path);
      if (status === 200) {
        found = {
          id: data.id,
          account: data.account?.login ?? owner,
          accountType: data.account?.type ?? (data.target_type || 'Organization'),
          permissions: data.permissions ?? {}
        };
        break;
      }
      if (status !== 404) {
        throw new Error(`Looking up the App's installation on ${owner} failed: HTTP ${status}${data?.message ? ` ${data.message}` : ''}`);
      }
    }
    this.installations.set(key, { installation: found, until: this.now() + (found ? INSTALLATION_TTL_MS : NOT_INSTALLED_TTL_MS) });
    return found;
  }

  /** Why installation() has none for an account: what a refusal tells its reader. */
  absence(owner) {
    return this.repositories && !this.repositories.has(owner.toLowerCase())
      ? `PRO_APP_REPOSITORIES names no repository on ${owner}`
      : `The App is not installed on ${owner}`;
  }

  /**
   * A token provider for one installation: the cached token, or a new one
   * minted at most once at a time. With writes off, every permission the
   * installation grants is asked for as read only. With repositories
   * configured, the token covers only those: GitHub refuses it the others.
   * @param {Object} installation - From installation()
   * @returns {{token: () => Promise<string>, drop: () => void}}
   */
  tokenProvider(installation) {
    const id = installation.id;
    const token = async () => {
      const cached = this.tokens.get(id);
      if (cached?.value && cached.expiresAt - this.now() > TOKEN_RENEW_MS) return cached.value;
      if (cached?.minting) return cached.minting;
      const minting = this.mint(installation).finally(() => {
        const entry = this.tokens.get(id);
        if (entry) delete entry.minting;
      });
      this.tokens.set(id, { ...cached, minting });
      return minting;
    };
    return { token, drop: () => this.tokens.delete(id) };
  }

  async mint(installation) {
    // The installation as last read: its permissions may have changed.
    const current = this.installations.get(installation.account.toLowerCase())?.installation;
    const permissions = current?.id === installation.id ? current.permissions : installation.permissions;
    const body = {};
    if (!this.writes) {
      body.permissions = Object.fromEntries(Object.keys(permissions).filter(name => !WRITE_ONLY_PERMISSIONS.has(name)).map(name => [name, 'read']));
    }
    if (this.repositories) {
      const names = this.repositories.get(installation.account.toLowerCase());
      // Without names GitHub would mint a token for every repository.
      if (!names?.length) throw new Error(`No configured repository is on ${installation.account}: no token is minted for it`);
      body.repositories = names;
    }
    const { status, data } = await this.request('POST', `/app/installations/${installation.id}/access_tokens`, body);
    if (status === 404 || status === 422) {
      // Uninstalled, reinstalled or its permissions changed: look it up anew.
      this.installations.delete(installation.account.toLowerCase());
    }
    if (status !== 201 || !data?.token || !Date.parse(data.expires_at)) {
      const names = status === 422 && body.repositories ? ` (PRO_APP_REPOSITORIES names ${body.repositories.join(', ')} there)` : '';
      throw new Error(`Minting a token for installation ${installation.id} (${installation.account}) failed: HTTP ${status}${data?.message ? ` ${data.message}` : ''}${names}`);
    }
    const now = this.now();
    this.tokens.set(installation.id, {
      value: data.token,
      expiresAt: Math.max(Date.parse(data.expires_at), now + TOKEN_RENEW_MS + MIN_TOKEN_USE_MS)
    });
    return data.token;
  }
}
