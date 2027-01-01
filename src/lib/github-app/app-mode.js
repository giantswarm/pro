/**
 * App mode: pro acting on GitHub through the installation's workspace GitHub
 * App (docs/app-mode.md). pro holds the App and one lane per installation,
 * and hands each tool call a LaneCredential: the value the tools thread as
 * their `token`, which sends every request through the lane of the account
 * it touches. An organization's principal acts as the App's installation; a
 * person acts with their own user access token of the App, through a lane of
 * their own (persons.js).
 */

import { GitHubApp } from './app.js';
import { BoardToken, boardTokenConfigFromEnv } from './board-token.js';
import { Persons } from './persons.js';
import { logger } from '../logger.js';
import { BOARDS } from '../project.js';
import {
  Lane, LaneRefusal, PRIORITIES, DEFAULT_REST_POINTS_PER_MINUTE, DEFAULT_GRAPHQL_POINTS_PER_MINUTE,
  REST_SECONDARY_LIMIT, GRAPHQL_SECONDARY_LIMIT
} from './lane.js';

export const DEFAULT_API_URL = 'https://api.github.com';

/** How long a failed read of the App's identity (GET /app) is believed before it is tried again. */
const IDENTITY_RETRY_MS = 60_000;

/**
 * The account a REST path belongs to, or null for a path without one.
 * @param {string} path - Path below the API root, e.g. /repos/o/r/issues
 */
export function ownerOfPath(path) {
  const match = /^\/(?:repos|orgs|users)\/([^/?#]+)/.exec(path);
  return match ? decodeURIComponent(match[1]) : null;
}

/** The workspace App and its installation lanes. */
export class AppMode {
  /**
   * @param {Object} config
   * @param {string} config.appId
   * @param {string} config.privateKeyFile
   * @param {string} config.homeOwner - The account the workspace App and boards live on
   * @param {string} [config.organization] - The organization identified by the configured principal clients
   * @param {string} [config.appSlug] - The App's slug (GITHUB_APP_SLUG); read from GET /app when unset
   * @param {string[]} [config.claimAppSlugs] - Accepted foreign claim App slugs, lowercase
   * @param {string} [config.apiUrl]
   * @param {boolean} [config.writes]
   * @param {string[]} [config.repositories] - owner/name: the only repositories the App's installation tokens cover
   * @param {number} [config.restPointsPerMinute]
   * @param {number} [config.graphqlPointsPerMinute]
   * @param {number} [config.cacheBytes]
   * @param {Object} [config.boardToken] - The one board of a user account read with a board token (board-token.js)
   * @param {Object} [config.clock]
   * @param {Function} [config.fetch]
   */
  constructor(config) {
    this.config = {
      apiUrl: DEFAULT_API_URL,
      writes: false,
      restPointsPerMinute: DEFAULT_REST_POINTS_PER_MINUTE,
      graphqlPointsPerMinute: DEFAULT_GRAPHQL_POINTS_PER_MINUTE,
      ...config
    };
    this.apiUrl = this.config.apiUrl.replace(/\/+$/, '');
    this.homeOwner = this.config.homeOwner;
    this.organization = this.config.organization;
    this.writes = this.config.writes;
    this.app = new GitHubApp({
      appId: this.config.appId,
      privateKeyFile: this.config.privateKeyFile,
      apiUrl: this.apiUrl,
      writes: this.writes,
      repositories: this.config.repositories,
      fetch: this.config.fetch,
      now: this.config.clock ? () => this.config.clock.now() : undefined
    });
    this.lanes = new Map();
    // No App can read a board of a user account: one such board may be read
    // with a board token, through a lane of its own (board-token.js).
    if (this.config.boardToken) {
      this.boardToken = new BoardToken({
        ...this.config.boardToken,
        apiUrl: this.apiUrl,
        restPointsPerMinute: this.config.restPointsPerMinute,
        cacheBytes: this.config.cacheBytes,
        clock: this.config.clock,
        fetch: this.config.fetch
      });
    }
    // Board item numbers by issue, learnt from board reads: get_issue_details
    // reads an item conditionally once it knows its number.
    this.itemIndex = new Map();
    // Claims by issue, valid while the issue's updatedAt and comment count stay.
    this.claimCache = new Map();
    this.labelWrites = new Map();
    // A person's own lane and caches, by GitHub user ID (persons.js).
    this.persons = new Persons(this);
    // The App's identity for the person path: the read in flight, the last failure.
    this.identityRead = { pending: null, failedAt: -Infinity, error: null, mismatch: false };
  }

  /** The lane of an installation, created on first use. */
  laneOf(installation) {
    let lane = this.lanes.get(installation.id);
    if (!lane) {
      const { token, drop } = this.app.tokenProvider(installation);
      lane = new Lane({
        installationId: installation.id,
        owner: installation.account,
        apiUrl: this.apiUrl,
        token,
        dropToken: drop,
        writes: this.writes,
        restPointsPerMinute: this.config.restPointsPerMinute,
        graphqlPointsPerMinute: this.config.graphqlPointsPerMinute,
        cacheBytes: this.config.cacheBytes,
        clock: this.config.clock,
        fetch: this.config.fetch
      });
      lane.accountType = installation.accountType;
      this.lanes.set(installation.id, lane);
    }
    return lane;
  }

  /**
   * The lane for an account: its installation's, or the home installation's
   * for reads of an account the App isn't installed on, or that none of the
   * configured repositories is on.
   * @param {string} [owner] - Defaults to the home account
   * @returns {Promise<{lane: Lane, installed: boolean}>}
   */
  async laneFor(owner = this.homeOwner) {
    const installation = await this.app.installation(owner);
    if (installation) return { lane: this.laneOf(installation), installed: true };
    const home = await this.app.installation(this.homeOwner);
    if (!home) {
      throw new LaneRefusal('not-installed', `The App is not installed on ${this.homeOwner}, the configured home account`, { status: 403 });
    }
    return { lane: this.laneOf(home), installed: false };
  }

  /**
   * The credential of one tool call.
   * @param {Object} [options]
   * @param {string} [options.priority] - One of PRIORITIES
   * @param {string} [options.owner] - The account GraphQL requests go to
   */
  credential(options = {}) {
    return new LaneCredential(this, options);
  }

  /**
   * The credential of a person's tool call: their own user access token of
   * the App, through their own lane. GitHub sees the person acting through
   * the App and decides what they may do; PRO_WRITES doesn't apply.
   * @param {{id: number, login: string, token: string}} person - As the person verifier confirmed it
   * @param {Object} [options] - As for credential()
   */
  personCredential(person, options = {}) {
    return new LaneCredential(this.persons.contextOf(person), options);
  }

  /**
   * The slug of the App whose user access tokens a person may call with: pro's
   * own, as GET /app answers for the App's JWT, read once at the first
   * person's call, never at startup, so a GitHub outage leaves the principals'
   * path alone. GITHUB_APP_SLUG must match it, and stands in for it while
   * GET /app fails.
   * @returns {Promise<string>}
   * @throws {Error} When the slug is unknown, or GITHUB_APP_SLUG names another App
   */
  async personSlug() {
    const configured = this.config.appSlug;
    let own;
    try {
      own = (await this.ownIdentity()).slug;
    } catch (error) {
      if (configured) return configured;
      throw new Error(`the slug of the GitHub App ${this.config.appId} is unknown (${error.message}): set GITHUB_APP_SLUG, or let pro read GET /app`);
    }
    if (configured && configured.toLowerCase() !== String(own).toLowerCase()) {
      const message = `GITHUB_APP_SLUG is ${configured}, but PRO_APP_ID is the GitHub App ${own}: pro accepts only user access tokens of its own App`;
      if (!this.identityRead.mismatch) logger.error(`Persons: every person is refused: ${message}`);
      this.identityRead.mismatch = true;
      throw new Error(message);
    }
    return own;
  }

  /** The App's identity from GET /app: one read at a time, a failed one tried again after IDENTITY_RETRY_MS. */
  async ownIdentity() {
    const now = this.config.clock?.now() ?? Date.now();
    if (now - this.identityRead.failedAt < IDENTITY_RETRY_MS) throw this.identityRead.error;
    this.identityRead.pending ??= this.app.app().then(identity => {
      if (this.identityRead.error) logger.info(`Persons: read the GitHub App's identity again: ${identity.slug}`);
      this.identityRead.error = null;
      this.identityRead.failedAt = -Infinity;
      return identity;
    }, error => {
      this.identityRead.failedAt = this.config.clock?.now() ?? Date.now();
      this.identityRead.error = error;
      logger.warn(`Persons: reading the GitHub App's identity (GET /app) failed, retried in ${IDENTITY_RETRY_MS / 1000} s: ${error.message}`);
      throw error;
    }).finally(() => {
      this.identityRead.pending = null;
    });
    return this.identityRead.pending;
  }
}

/**
 * What a tool call in App mode threads as its `token`: a fetch for
 * @octokit/graphql and @octokit/rest that sends each request through the
 * lane of the account it touches. It counts the points its requests cost,
 * per lane, for nextPollMs.
 */
export class LaneCredential {
  constructor(appMode, { priority, owner } = {}, charged = new Map()) {
    if (priority !== undefined && !PRIORITIES.includes(priority)) {
      throw new Error(`Unknown priority class '${priority}'; one of ${PRIORITIES.join(', ')}`);
    }
    this.appMode = appMode;
    this.priority = priority;
    this.owner = owner;
    this.baseUrl = appMode.apiUrl;
    this.charged = charged;
    this.fetch = this.fetch.bind(this);
  }

  /** The person whose own grant this call acts with, or undefined for the App's installation. */
  get person() {
    return this.appMode.person;
  }

  /** Route an account-less path through this owner and count it toward the same tool call. */
  forOwner(owner) {
    return new LaneCredential(this.appMode, { owner, priority: this.priority }, this.charged);
  }

  /** A Fetch API function: lane refusals come back as GitHub-shaped errors. */
  async fetch(input, init = {}) {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    const method = (init.method || 'GET').toUpperCase();
    const response = await this.send({ method, url: url.href, headers: init.headers, body: init.body, signal: init.signal });
    const empty = response.status === 204 || response.status === 304 || method === 'HEAD';
    return new Response(empty ? null : response.body, { status: response.status, headers: response.headers });
  }

  /**
   * Send one request through the lane of the account it touches.
   * @returns {Promise<{status: number, headers: Object, body: Buffer, cache: string}>}
   */
  async send({ method = 'GET', url, headers, body, priority, maxWaitMs, signal }) {
    const path = new URL(url).pathname.slice(new URL(this.baseUrl).pathname.replace(/\/$/, '').length);
    const owner = ownerOfPath(path) ?? this.owner ?? this.appMode.homeOwner;
    try {
      const chosen = await this.appMode.laneFor(owner);
      if (!chosen.installed && path === '/installation/repositories') {
        throw new LaneRefusal('not-installed', this.appMode.app.absence(owner), { status: 403 });
      }
      // The home lane serves an account without an installation for reads
      // only; the lane tells reads from writes (a GraphQL query is a POST).
      return await this.through(chosen.lane, {
        method, url, headers, body, maxWaitMs, signal, priority, readsOnly: !chosen.installed
      });
    } catch (error) {
      if (!(error instanceof LaneRefusal)) throw error;
      return refusalResponse(error);
    }
  }

  /** Send through one lane, counting the points toward this call. */
  through(lane, request) {
    return lane.send({
      ...request,
      priority: request.priority ?? this.priority,
      onCharge: (kind, cost) => {
        const points = this.charged.get(lane) ?? { rest: 0, graphql: 0 };
        points[kind] += cost;
        this.charged.set(lane, points);
      }
    });
  }

  /**
   * This call's credential for the board token's board: the same shape as a
   * LaneCredential for the REST reads, sent through the board token's lane,
   * whose guard refuses everything but the board's project, fields and items.
   * @param {Set<string>} repositories - The App's repositories, lowercase owner/name: the only ones this call's items may come from
   */
  forBoardToken(repositories) {
    const { boardToken } = this.appMode;
    if (!boardToken) throw new Error('App mode reads no board with a board token: PRO_BOARD_TOKEN_BOARD is unset');
    return {
      appMode: this.appMode,
      baseUrl: this.baseUrl,
      send: async ({ method = 'GET', url, signal }) => {
        try {
          return await this.through(boardToken.lane, { method, url, signal, scope: repositories });
        } catch (error) {
          if (!(error instanceof LaneRefusal)) throw error;
          return refusalResponse(error);
        }
      }
    };
  }

  /**
   * Record this call as one poll of an observation on every lane it used.
   * @param {string} key - Tool and canonical arguments
   * @returns {number|undefined} The longest nextPollMs of those lanes
   */
  observe(key) {
    let next;
    for (const [lane, points] of this.charged) {
      next = Math.max(next ?? 0, lane.observe(key, points));
    }
    return next;
  }

  /** The points this call's requests cost, over all lanes. */
  get points() {
    const total = { rest: 0, graphql: 0 };
    for (const points of this.charged.values()) {
      total.rest += points.rest;
      total.graphql += points.graphql;
    }
    return total;
  }
}

/** A lane refusal as a GitHub-shaped answer: go-github and Octokit read `message`. */
export function refusalResponse(refusal) {
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'x-lane-refused': refusal.reason
  };
  if (refusal.retryAfterMs !== undefined) {
    headers['retry-after'] = String(Math.max(1, Math.ceil(refusal.retryAfterMs / 1000)));
    headers['x-lane-retry-after-ms'] = String(refusal.retryAfterMs);
  }
  const body = { message: refusal.message, reason: refusal.reason };
  if (refusal.retryAfterMs !== undefined) body.retryAfterMs = refusal.retryAfterMs;
  return { status: refusal.status, headers, body: Buffer.from(JSON.stringify(body)), cache: 'none', refused: refusal };
}

/**
 * The repositories the App's installation tokens are limited to
 * (PRO_APP_REPOSITORIES): comma-separated, owner/name or a name on the home
 * account. Set without a name in it, it is a mistake, never "every repository".
 * @param {Object} env - process.env
 * @param {string[]} problems - Gets what is wrong with it
 * @returns {string[]|undefined} owner/name each, or undefined when unset
 */
function repositoriesFromEnv(env, problems) {
  if (env.PRO_APP_REPOSITORIES === undefined) return undefined;
  const entries = env.PRO_APP_REPOSITORIES.split(',').map(entry => entry.trim()).filter(Boolean);
  if (!entries.length) problems.push('PRO_APP_REPOSITORIES is set and names no repository: unset it to reach every repository of the installation');
  const repositories = new Map();
  for (const entry of entries) {
    const [, owner = env.PRO_APP_OWNER, name] = /^(?:([A-Za-z0-9-]+)\/)?([\w.-]+)$/.exec(entry) ?? [];
    if (!name || name === '.' || name === '..') {
      problems.push(`PRO_APP_REPOSITORIES: '${entry}' is neither owner/name nor the name of a repository on PRO_APP_OWNER`);
      continue;
    }
    repositories.set(`${owner}/${name}`.toLowerCase(), `${owner}/${name}`);
  }
  // The home installation also serves the reads of accounts without one.
  if (repositories.size && env.PRO_APP_OWNER && ![...repositories.keys()].some(name => name.startsWith(`${env.PRO_APP_OWNER.toLowerCase()}/`))) {
    problems.push(`PRO_APP_REPOSITORIES must name at least one repository on PRO_APP_OWNER (${env.PRO_APP_OWNER})`);
  }
  return [...repositories.values()];
}

/**
 * Read App mode's configuration from the environment.
 * @param {Object} env - process.env
 * @param {Object} [boards] - The board registry, for the board token's board
 * @returns {Object|null} The App mode config, or null when App mode is off
 * @throws {Error} On an incomplete or contradictory configuration
 */
export function appModeConfigFromEnv(env, boards = BOARDS) {
  if (!env.PRO_APP_ID) {
    if (env.PRO_BOARD_TOKEN_BOARD || env.PRO_BOARD_TOKEN_FILE) {
      throw new Error('PRO_BOARD_TOKEN_BOARD and PRO_BOARD_TOKEN_FILE need App mode (PRO_APP_ID): outside it, pro reads every board with GITHUB_API_TOKEN or the caller\'s token');
    }
    return null;
  }
  const problems = [];
  if (!env.PRO_APP_PRIVATE_KEY_FILE) problems.push('PRO_APP_PRIVATE_KEY_FILE (the App private key from its Secret) is required');
  if (!env.PRO_APP_OWNER) problems.push('PRO_APP_OWNER (the account the App and the boards live on) is required');
  if (!env.PRO_APP_ORGANIZATION) problems.push('PRO_APP_ORGANIZATION (the organization identified by the configured principal clients) is required');
  // pro reaches GitHub through the App: as its installation, or with a
  // person's own user access token of it, which arrives only as the bearer of
  // that person's call (persons.js). No other token may be within reach,
  // except the board token, which reads one board of a user account and
  // nothing else. OAUTH_BEARER_ONLY may stay: the App serves persons anyway.
  for (const name of ['GITHUB_API_TOKEN', 'GITHUB_OAUTH_CLIENT_ID']) {
    if (env[name]) problems.push(`${name} must be unset: with the App, pro reaches GitHub only through the App, as its installation or with a person's own user access token of it`);
  }
  const number = (name, fallback) => {
    if (env[name] === undefined || env[name] === '') return fallback;
    const value = Number(env[name]);
    if (!Number.isFinite(value)) problems.push(`${name} must be a number, got '${env[name]}'`);
    return value;
  };
  const config = {
    appId: env.PRO_APP_ID,
    privateKeyFile: env.PRO_APP_PRIVATE_KEY_FILE,
    homeOwner: env.PRO_APP_OWNER,
    organization: env.PRO_APP_ORGANIZATION,
    appSlug: env.GITHUB_APP_SLUG?.trim() || undefined,
    claimAppSlugs: env.PRO_CLAIM_APP_SLUGS?.split(',').map(slug => slug.trim().toLowerCase()).filter(Boolean),
    apiUrl: env.GITHUB_API_URL || DEFAULT_API_URL,
    writes: env.PRO_WRITES === 'true',
    repositories: repositoriesFromEnv(env, problems),
    restPointsPerMinute: number('PRO_REST_POINTS_PER_MINUTE', DEFAULT_REST_POINTS_PER_MINUTE),
    graphqlPointsPerMinute: number('PRO_GRAPHQL_POINTS_PER_MINUTE', DEFAULT_GRAPHQL_POINTS_PER_MINUTE),
    cacheBytes: number('PRO_CACHE_MB', 64) * 1024 * 1024,
    laneAddress: env.PRO_LANE_ADDRESS || '',
    boardToken: boardTokenConfigFromEnv(env, boards, problems)
  };
  for (const [name, value, limit] of [
    ['PRO_REST_POINTS_PER_MINUTE', config.restPointsPerMinute, REST_SECONDARY_LIMIT],
    ['PRO_GRAPHQL_POINTS_PER_MINUTE', config.graphqlPointsPerMinute, GRAPHQL_SECONDARY_LIMIT]
  ]) {
    if (Number.isFinite(value) && (value <= 0 || value > limit)) {
      problems.push(`${name} must be above 0 and at most GitHub's secondary limit of ${limit} points a minute, got ${value}`);
    }
  }
  if (problems.length) throw new Error(`App mode (PRO_APP_ID is set): ${problems.join('; ')}`);
  return config;
}
