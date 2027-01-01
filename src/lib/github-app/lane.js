/**
 * The GitHub lane: every GitHub request one App installation makes, from pro
 * and from devctl serve, goes through its lane (docs/github-lane.md).
 *
 * - One request in flight at a time, as GitHub asks of integrations.
 * - Priority classes: the oldest request of the highest class whose budget
 *   allows it now goes next.
 * - REST and GraphQL paced and accounted apart, below a configured share of
 *   GitHub's secondary limits (900 and 2,000 points a minute).
 * - A conditional cache: a cached GET goes upstream with If-None-Match, and a
 *   304 answers from the cache at no primary budget.
 * - Refusals instead of an unbounded queue: a request whose wait would
 *   exceed its limit, a lane paused by GitHub's rate limiting, and starting or
 *   metrics reads while the primary budget is low are refused at once,
 *   before any GitHub call.
 * - Writes refused while writes are off in App mode.
 */

import { ResponseCache } from './cache.js';
import { systemClock } from './clock.js';
import { logger } from '../logger.js';

/** Priority classes, highest first. */
export const PRIORITIES = Object.freeze(['merge', 'write', 'continuing', 'starting', 'metrics']);

/** GitHub's secondary limits, in points a minute. */
export const REST_SECONDARY_LIMIT = 900;
export const GRAPHQL_SECONDARY_LIMIT = 2000;

export const DEFAULT_REST_POINTS_PER_MINUTE = 600;
export const DEFAULT_GRAPHQL_POINTS_PER_MINUTE = 1000;
export const DEFAULT_MAX_WAIT_MS = 20_000;

/** The shortest nextPollMs the lane proposes. */
export const MIN_POLL_MS = 10_000;

const READ_COST = 1;
const WRITE_COST = 5;
const WRITE_SPACING_MS = 1000;
const MIN_PAUSE_MS = 60_000;
/** Below this share of a primary limit, starting and metrics are refused. */
const RESERVE_SHARE = 0.1;
const RESERVED_CLASSES = new Set(['starting', 'metrics']);
/** The share of the pace observations may fill; the rest is headroom. */
const OBSERVATION_SHARE = 0.8;
const OBSERVATION_TTL_MS = 15 * 60_000;

/** Upstream answer headers a caller gets. */
const PASSED_HEADERS = [
  'content-type', 'etag', 'last-modified', 'link', 'retry-after', 'location',
  'x-github-request-id', 'x-github-media-type', 'x-ratelimit-limit',
  'x-ratelimit-remaining', 'x-ratelimit-reset', 'x-ratelimit-used', 'x-ratelimit-resource'
];

/** Caller request headers sent upstream; everything else is dropped. */
const KEPT_REQUEST_HEADERS = ['accept', 'content-type', 'x-github-api-version', 'if-none-match', 'if-modified-since'];

/** Paths that mint, list or revoke credentials: never through a lane. */
const FORBIDDEN_PATH = /^\/(app(\/|$)|installation(\/|$)|applications\/|authorizations(\/|$))/;

const DEFAULT_API_VERSION = '2026-03-10';

/** A refusal by the lane itself, before or instead of a GitHub call. */
export class LaneRefusal extends Error {
  /**
   * @param {string} reason - saturated, paused, reserve, writes-off, forbidden-path, not-installed, no-owner, bad-request, upstream
   * @param {string} message - What was refused and why
   * @param {Object} [options]
   * @param {number} [options.status] - HTTP status the lane endpoint answers
   * @param {number} [options.retryAfterMs] - When a retry may succeed
   */
  constructor(reason, message, { status = 429, retryAfterMs } = {}) {
    super(message);
    this.name = 'LaneRefusal';
    this.reason = reason;
    this.status = status;
    if (retryAfterMs !== undefined) this.retryAfterMs = Math.max(0, Math.ceil(retryAfterMs));
  }
}

/**
 * Whether a GraphQL document holds a mutation. One left-to-right scan drops
 * comments, strings and block strings, so neither can hide a mutation from
 * the check or fake one; anything that still reads `mutation` counts, and a
 * doubtful document is refused rather than sent.
 * @param {string} document - The GraphQL document
 * @returns {boolean}
 */
export function isGraphQLMutation(document) {
  const text = String(document ?? '');
  let code = '';
  for (let i = 0; i < text.length;) {
    if (text[i] === '#') {
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i++;
    } else if (text.startsWith('"""', i)) {
      const end = text.indexOf('"""', i + 3);
      i = end === -1 ? text.length : end + 3;
      code += ' ';
    } else if (text[i] === '"') {
      i++;
      while (i < text.length && text[i] !== '"' && text[i] !== '\n') i += text[i] === '\\' ? 2 : 1;
      i++;
      code += ' ';
    } else {
      code += text[i++];
    }
  }
  return /\bmutation\b/.test(code);
}

/** One installation's lane. */
export class Lane {
  /**
   * @param {Object} options
   * @param {string|number} options.installationId - The App installation
   * @param {string} options.owner - The account the installation is on
   * @param {string} options.apiUrl - GitHub's REST API root, e.g. https://api.github.com
   * @param {() => Promise<string>} options.token - The installation token, minted on demand
   * @param {() => void} [options.dropToken] - Drop the token after a 401
   * @param {number} [options.restPointsPerMinute]
   * @param {number} [options.graphqlPointsPerMinute]
   * @param {boolean} [options.writes] - Whether writes may go through (off by default)
   * @param {number} [options.maxWaitMs] - Default limit of a request's wait
   * @param {number} [options.cacheBytes] - Bound of the conditional cache
   * @param {Object} [options.clock] - { now(), sleep(ms, signal) }, for tests
   * @param {Function} [options.fetch] - The HTTP client, for tests
   * @param {string} [options.name] - What messages call the lane's credential, default "installation <id>"
   * @param {Object} [options.guard] - Narrows a credential that isn't an installation's (board-token.js):
   *   - refusal(method, path, params): why this request may not be sent, or null
   *   - conditional(): whether a cached answer may be revalidated now
   *   - check({status, headers, conditional}): throws a LaneRefusal on an answer the credential must not use
   *   - view(scope): {key, filter(path, body)}: what a 200 body is cut to before it is cached or answered,
   *     and the cache key part that tells one cut from another; `scope` is the request's
   *   A guarded lane follows no redirect: the redirect itself is the answer.
   */
  constructor({
    installationId, owner, apiUrl, token, dropToken = () => {},
    restPointsPerMinute = DEFAULT_REST_POINTS_PER_MINUTE,
    graphqlPointsPerMinute = DEFAULT_GRAPHQL_POINTS_PER_MINUTE,
    writes = false, maxWaitMs = DEFAULT_MAX_WAIT_MS, cacheBytes,
    clock = systemClock, fetch = globalThis.fetch, name, guard
  }) {
    checkPace('restPointsPerMinute', restPointsPerMinute, REST_SECONDARY_LIMIT);
    checkPace('graphqlPointsPerMinute', graphqlPointsPerMinute, GRAPHQL_SECONDARY_LIMIT);
    this.installationId = installationId;
    this.name = name ?? `installation ${installationId}`;
    this.guard = guard;
    this.owner = owner;
    this.api = new URL(apiUrl.endsWith('/') ? apiUrl : `${apiUrl}/`);
    this.token = token;
    this.dropToken = dropToken;
    this.writes = writes;
    this.maxWaitMs = maxWaitMs;
    this.clock = clock;
    this.httpFetch = fetch;
    this.cache = new ResponseCache(cacheBytes);
    this.pace = { rest: restPointsPerMinute, graphql: graphqlPointsPerMinute };
    this.readyAt = { rest: 0, graphql: 0 };
    this.writeReadyAt = 0;
    this.pausedUntil = 0;
    this.budgets = new Map();
    this.queues = Object.fromEntries(PRIORITIES.map(priority => [priority, []]));
    this.observations = new Map();
    this.pumping = false;
    this.wake = null;
    this.stats = { sent: 0, notModified: 0, refused: 0, points: { rest: 0, graphql: 0 } };
  }

  /**
   * Send one request through the lane.
   * @param {Object} request
   * @param {string} [request.method] - Defaults to GET
   * @param {string} request.url - Absolute URL under the API root
   * @param {Object} [request.headers] - Caller headers; only KEPT_REQUEST_HEADERS go upstream
   * @param {string|Buffer} [request.body]
   * @param {string} [request.priority] - One of PRIORITIES; reads default to continuing, writes to write
   * @param {number} [request.maxWaitMs] - How long the request may wait for the lane
   * @param {(kind: string, cost: number) => void} [request.onCharge] - Told what the request cost
   * @param {boolean} [request.readsOnly] - Refuse writes: the account has no installation of the App
   * @param {AbortSignal} [request.signal] - Gives the request up while it waits or runs
   * @param {*} [request.scope] - What a guarded lane's view cuts this request's answer to
   * @returns {Promise<{status: number, headers: Object, body: Buffer, cache: string}>}
   * @throws {LaneRefusal}
   */
  async send({ method = 'GET', url, headers = {}, body, priority, maxWaitMs, onCharge, readsOnly = false, signal, scope }) {
    try {
      const job = this.prepare({ method, url, headers, body, priority, maxWaitMs, onCharge, readsOnly, signal, scope });
      return await new Promise((resolve, reject) => {
        job.resolve = resolve;
        job.reject = reject;
        this.queues[job.priority].push(job);
        this.pump();
      });
    } catch (error) {
      if (error instanceof LaneRefusal) this.stats.refused++;
      throw error;
    }
  }

  /** Validate and classify a request, refusing it before it is queued. */
  prepare({ method, url, headers, body, priority, maxWaitMs, onCharge, readsOnly, signal, scope }) {
    signal?.throwIfAborted();
    method = method.toUpperCase();
    const target = new URL(url, this.api);
    if (target.origin !== this.api.origin || !target.pathname.startsWith(this.api.pathname)) {
      throw new LaneRefusal('forbidden-path', `${target.origin}${target.pathname} is outside the GitHub API`, { status: 403 });
    }
    const path = `/${target.pathname.slice(this.api.pathname.length)}`;
    if (FORBIDDEN_PATH.test(path) && !(method === 'GET' && path === '/installation/repositories')) {
      throw new LaneRefusal('forbidden-path', `${path} handles App credentials and never goes through a lane`, { status: 403 });
    }
    const refused = this.guard?.refusal(method, path, target.searchParams);
    if (refused) {
      // Only pro's own code sends through a guarded lane: a refusal here is a bug.
      logger.error(`The lane of ${this.name} refused a request`, { method, path, reason: refused });
      throw new LaneRefusal('forbidden-path', refused, { status: 403 });
    }

    const kind = path === '/graphql' ? 'graphql' : 'rest';
    const isWrite = kind === 'graphql'
      ? isGraphQLMutation(graphQLDocument(body))
      : !['GET', 'HEAD'].includes(method);
    if (isWrite && !this.writes) {
      throw new LaneRefusal('writes-off', `Writes are off in App mode: ${kind === 'graphql' ? 'a GraphQL mutation' : `${method} ${path}`} was not sent`, { status: 403 });
    }
    if (isWrite && readsOnly) {
      throw new LaneRefusal('not-installed', `The App is not installed on the account ${kind === 'graphql' ? 'this mutation' : path} is for, or PRO_APP_REPOSITORIES names no repository on it: no write goes there`, { status: 403 });
    }

    priority = priority || (isWrite ? 'write' : 'continuing');
    if (!PRIORITIES.includes(priority)) {
      throw new LaneRefusal('bad-request', `Unknown priority class '${priority}'; one of ${PRIORITIES.join(', ')}`, { status: 400 });
    }

    const now = this.clock.now();
    if (now < this.pausedUntil) {
      throw new LaneRefusal('paused', `GitHub rate-limited ${this.name}; the lane resumes in ${Math.ceil((this.pausedUntil - now) / 1000)} s`, { retryAfterMs: this.pausedUntil - now });
    }

    const resource = kind === 'graphql' ? 'graphql' : path.startsWith('/search/') ? 'search' : 'core';
    const budget = this.budgets.get(resource);
    if (RESERVED_CLASSES.has(priority) && budget && now < budget.resetAt &&
        budget.remaining < budget.limit * RESERVE_SHARE) {
      throw new LaneRefusal('reserve', `${this.name[0].toUpperCase()}${this.name.slice(1)} has ${budget.remaining} of ${budget.limit} ${resource} requests left this hour, kept for running work; ${priority} reads resume at the reset`, { retryAfterMs: budget.resetAt - now });
    }

    const job = {
      method, target, path, kind, isWrite, priority,
      cost: isWrite ? WRITE_COST : READ_COST,
      headers: keptHeaders(headers), body, onCharge, signal, scope,
      deadline: now + (maxWaitMs ?? this.maxWaitMs)
    };
    const wait = this.estimateWait(job, now);
    if (now + wait > job.deadline) {
      throw new LaneRefusal('saturated', `The lane of ${this.name} is saturated: a ${priority} request would wait ${Math.ceil(wait / 1000)} s`, { retryAfterMs: wait });
    }
    return job;
  }

  /** The time a new job waits before it can be sent, from the points queued ahead of it. */
  estimateWait(job, now) {
    let ahead = 0;
    for (const priority of PRIORITIES) {
      for (const queued of this.queues[priority]) {
        if (queued.kind === job.kind) ahead += queued.cost;
      }
      if (priority === job.priority) break;
    }
    const spacing = 60_000 / this.pace[job.kind];
    let wait = Math.max(0, this.readyAt[job.kind] - now) + ahead * spacing;
    if (job.isWrite) wait = Math.max(wait, this.writeReadyAt - now);
    return wait;
  }

  /** Send queued jobs one at a time until none is left. */
  async pump() {
    if (this.pumping) {
      this.wake?.();
      return;
    }
    this.pumping = true;
    try {
      while (PRIORITIES.some(priority => this.queues[priority].length > 0)) {
        const now = this.clock.now();
        this.expire(now);
        const job = this.nextReady(now);
        if (!job) {
          const at = this.earliestReady();
          if (at === Infinity) break;
          const controller = new AbortController();
          this.wake = () => controller.abort();
          await this.clock.sleep(Math.max(0, at - now), controller.signal);
          this.wake = null;
          continue;
        }
        if (job.signal?.aborted) {
          job.reject(job.signal.reason);
          continue;
        }
        this.charge(job, now);
        try {
          job.resolve(await this.dispatch(job));
        } catch (error) {
          job.reject(error);
        }
      }
    } finally {
      this.pumping = false;
    }
  }

  /** Refuse the jobs that waited past their limit. */
  expire(now) {
    for (const priority of PRIORITIES) {
      const queue = this.queues[priority];
      for (let i = queue.length - 1; i >= 0; i--) {
        if (queue[i].deadline < now) {
          const [job] = queue.splice(i, 1);
          job.reject(new LaneRefusal('saturated', `The lane of ${this.name} is saturated: a ${job.priority} request waited past its limit`, { retryAfterMs: this.estimateWait(job, now) }));
        }
      }
    }
  }

  isReady(job, now) {
    return now >= this.readyAt[job.kind] && (!job.isWrite || now >= this.writeReadyAt);
  }

  nextReady(now) {
    for (const priority of PRIORITIES) {
      const queue = this.queues[priority];
      const index = queue.findIndex(job => this.isReady(job, now));
      if (index !== -1) return queue.splice(index, 1)[0];
    }
    return null;
  }

  earliestReady() {
    let at = Infinity;
    for (const priority of PRIORITIES) {
      for (const job of this.queues[priority]) {
        at = Math.min(at, Math.max(this.readyAt[job.kind], job.isWrite ? this.writeReadyAt : 0), job.deadline + 1);
      }
    }
    return at;
  }

  charge(job, now) {
    this.readyAt[job.kind] = now + job.cost * 60_000 / this.pace[job.kind];
    if (job.isWrite) this.writeReadyAt = now + WRITE_SPACING_MS;
    this.stats.points[job.kind] += job.cost;
    job.onCharge?.(job.kind, job.cost);
  }

  /** Send one job upstream, through the conditional cache. */
  async dispatch(job) {
    // One view for the whole job: the body it caches is cut as its key says.
    const view = this.guard?.view(job.scope);
    const cacheKey = job.method === 'GET' ? `${job.target.href} ${job.headers.accept ?? ''}${view ? ` ${view.key}` : ''}` : null;
    const cached = cacheKey ? this.cache.get(cacheKey) : null;
    const callerEtag = job.headers['if-none-match'];
    const headers = {
      accept: 'application/vnd.github+json',
      'x-github-api-version': DEFAULT_API_VERSION,
      ...job.headers,
      'user-agent': 'giantswarm-pro',
      authorization: `Bearer ${await this.token()}`
    };
    const conditional = !this.guard || this.guard.conditional();
    if (cached || !conditional) {
      delete headers['if-none-match'];
      delete headers['if-modified-since'];
    }
    if (cached && conditional) {
      if (cached.etag) headers['if-none-match'] = cached.etag;
      else if (cached.lastModified) headers['if-modified-since'] = cached.lastModified;
    }

    // A renamed repository or a transferred issue answers a redirect: a
    // read follows it within the API, never outside it or to credentials.
    let response;
    let target = job.target;
    for (let hop = 0; ; hop++) {
      try {
        response = await this.httpFetch(target.href, {
          method: job.method,
          headers,
          body: job.body,
          redirect: 'manual',
          signal: job.signal
        });
      } catch (error) {
        if (job.signal?.aborted) throw job.signal.reason;
        throw new LaneRefusal('upstream', `GitHub did not answer ${job.method} ${job.path}: ${error.message}`, { status: 502 });
      }
      this.stats.sent++;
      this.noteBudget(response.headers);
      const location = response.headers.get('location');
      if (this.guard || ![301, 302, 307, 308].includes(response.status) || !location || !['GET', 'HEAD'].includes(job.method) || hop >= 2) break;
      const next = new URL(location, target);
      const nextPath = `/${next.pathname.slice(this.api.pathname.length)}`;
      if (next.origin !== this.api.origin || !next.pathname.startsWith(this.api.pathname) || FORBIDDEN_PATH.test(nextPath)) break;
      await response.arrayBuffer();
      this.charge(job, this.clock.now());
      target = next;
    }

    // A guarded credential's answer is checked before anything of it is used.
    const upstream = { status: response.status, headers: response.headers, conditional: Boolean(cached && conditional) };
    if (response.status === 304 && cached) {
      this.guard?.check(upstream);
      this.stats.notModified++;
      const fresh = passedHeaders(response.headers);
      const answer = { ...cached.headers, ...pick(fresh, name => name.startsWith('x-ratelimit') || name === 'x-github-request-id') };
      if (callerEtag && callerEtag === cached.etag) {
        return { status: 304, headers: answer, body: Buffer.alloc(0), cache: 'hit' };
      }
      return { status: cached.status, headers: answer, body: cached.body, cache: 'hit' };
    }

    let body = Buffer.from(await response.arrayBuffer());
    const answerHeaders = passedHeaders(response.headers);
    if (response.status === 401) this.dropToken();
    if (isRateLimited(response.status, answerHeaders, body)) this.pause(answerHeaders);
    this.guard?.check(upstream);
    if (response.status === 200 && view) body = view.filter(job.path, body);
    if (response.status === 200 && cacheKey && (answerHeaders.etag || answerHeaders['last-modified'])) {
      this.cache.set(cacheKey, {
        status: 200,
        headers: pick(answerHeaders, name => !name.startsWith('x-ratelimit')),
        body,
        etag: answerHeaders.etag,
        lastModified: answerHeaders['last-modified']
      });
    }
    return { status: response.status, headers: answerHeaders, body, cache: cacheKey ? 'miss' : 'none' };
  }

  /** Keep each resource's primary budget from GitHub's answer headers. */
  noteBudget(headers) {
    const resource = headers.get('x-ratelimit-resource');
    const limit = Number(headers.get('x-ratelimit-limit'));
    const remaining = Number(headers.get('x-ratelimit-remaining'));
    const reset = Number(headers.get('x-ratelimit-reset'));
    if (!resource || !Number.isFinite(limit) || !Number.isFinite(remaining) || !Number.isFinite(reset)) return;
    this.budgets.set(resource, { limit, remaining, resetAt: reset * 1000 });
  }

  /** Stop the whole lane after GitHub's rate limiting, refusing what waits. */
  pause(headers) {
    const now = this.clock.now();
    const retryAfter = Number(headers['retry-after']);
    let until = now + Math.max(MIN_PAUSE_MS, Number.isFinite(retryAfter) ? retryAfter * 1000 : 0);
    if (headers['x-ratelimit-remaining'] === '0') {
      until = Math.max(until, Number(headers['x-ratelimit-reset']) * 1000 || 0);
    }
    this.pausedUntil = Math.max(this.pausedUntil, until);
    for (const priority of PRIORITIES) {
      for (const job of this.queues[priority].splice(0)) {
        job.reject(new LaneRefusal('paused', `GitHub rate-limited ${this.name}`, { retryAfterMs: this.pausedUntil - now }));
      }
    }
  }

  /**
   * Record one poll of an observation and propose when to poll it next:
   * long enough that one poll of every active observation fits in the
   * observations' share of the pace.
   * @param {string} key - The observation: a tool or check and its arguments
   * @param {{rest?: number, graphql?: number}} points - What this poll cost
   * @returns {number} nextPollMs
   */
  observe(key, points) {
    const now = this.clock.now();
    this.observations.set(key, { rest: points.rest ?? 0, graphql: points.graphql ?? 0, at: now });
    return this.nextPollMs(now);
  }

  /** The points one poll of every observation active on the lane costs. */
  roundPoints(now = this.clock.now()) {
    const round = { rest: 0, graphql: 0 };
    for (const [key, observation] of this.observations) {
      if (now - observation.at > OBSERVATION_TTL_MS) {
        this.observations.delete(key);
        continue;
      }
      round.rest += observation.rest;
      round.graphql += observation.graphql;
    }
    return round;
  }

  nextPollMs(now = this.clock.now()) {
    const round = this.roundPoints(now);
    return Math.ceil(Math.max(
      MIN_POLL_MS,
      60_000 * round.rest / (OBSERVATION_SHARE * this.pace.rest),
      60_000 * round.graphql / (OBSERVATION_SHARE * this.pace.graphql),
      this.pausedUntil - now
    ));
  }

  /** Whether a request waits in the lane or is being sent. */
  get busy() {
    return this.pumping || PRIORITIES.some(priority => this.queues[priority].length > 0);
  }

  /** The lane's numbers, as GET /_lane answers them. */
  state() {
    const now = this.clock.now();
    return {
      installation: this.installationId,
      owner: this.owner,
      restPointsPerMinute: this.pace.rest,
      graphqlPointsPerMinute: this.pace.graphql,
      roundPoints: this.roundPoints(now),
      observations: this.observations.size,
      nextPollMs: this.nextPollMs(now),
      pausedForMs: Math.max(0, this.pausedUntil - now),
      queued: PRIORITIES.reduce((sum, priority) => sum + this.queues[priority].length, 0),
      writes: this.writes,
      stats: structuredClone(this.stats)
    };
  }
}

function checkPace(name, value, limit) {
  if (!Number.isFinite(value) || value <= 0 || value > limit) {
    throw new Error(`${name} must be a number of points a minute above 0 and at most GitHub's secondary limit of ${limit}, got ${value}`);
  }
}

function graphQLDocument(body) {
  if (body === undefined || body === null) return '';
  try {
    return JSON.parse(Buffer.isBuffer(body) ? body.toString('utf8') : String(body)).query ?? '';
  } catch {
    // Not JSON: treat the whole body as the document, so a doubt refuses.
    return String(body);
  }
}

function keptHeaders(headers) {
  const kept = {};
  const entries = headers instanceof Headers ? headers.entries() : Object.entries(headers ?? {});
  for (const [name, value] of entries) {
    const lower = name.toLowerCase();
    if (KEPT_REQUEST_HEADERS.includes(lower) && value !== undefined && value !== null) {
      kept[lower] = Array.isArray(value) ? value.join(', ') : String(value);
    }
  }
  return kept;
}

function passedHeaders(headers) {
  const passed = {};
  for (const name of PASSED_HEADERS) {
    const value = headers.get(name);
    if (value !== null) passed[name] = value;
  }
  return passed;
}

function pick(object, keep) {
  return Object.fromEntries(Object.entries(object).filter(([name]) => keep(name)));
}

/** Whether GitHub's answer is a primary or secondary rate limit. */
function isRateLimited(status, headers, body) {
  if (status !== 403 && status !== 429) return false;
  if (status === 429 || headers['retry-after'] !== undefined || headers['x-ratelimit-remaining'] === '0') return true;
  return /rate limit/i.test(body.toString('utf8', 0, Math.min(body.length, 2048)));
}
