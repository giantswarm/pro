/**
 * Persons (docs/app-mode.md#persons): next to an organization's principals,
 * a person calls pro over HTTP with their user access token of pro's own
 * GitHub App, the grant muster holds and refreshes for them. pro acts with
 * that token, so GitHub sees the person acting through the App and decides
 * what they may read and write.
 *
 * Each person gets a context of their own, keyed by their GitHub user ID: a
 * lane that sends with their current token (pacing, refusals and the
 * conditional cache, as an installation's lane), and the caches App-mode
 * reads keep. A LaneCredential takes it in place of the AppMode, so every
 * tool runs unchanged. Nothing in it is shared with the App's installations
 * or with another person, and nothing in it reaches an installation token:
 * its App is the App's identity alone. A context idle for PERSON_IDLE_MS is
 * dropped.
 */

import { Lane } from './lane.js';
import { DEFAULT_CACHE_BYTES } from './cache.js';

/** A person's context is dropped after this long without a call. */
export const PERSON_IDLE_MS = 30 * 60_000;
/** How often idle contexts are looked for, at most. */
const SWEEP_EVERY_MS = 60_000;
/** The share of PRO_CACHE_MB one person's lane caches. */
const PERSON_CACHE_SHARE = 1 / 8;

/** One person's lane and caches. */
class PersonContext {
  /**
   * @param {import('./app-mode.js').AppMode} appMode
   * @param {{id: number, login: string}} person
   */
  constructor(appMode, { id, login }) {
    this.person = Object.freeze({ id, login });
    this.apiUrl = appMode.apiUrl;
    this.homeOwner = appMode.homeOwner;
    this.config = appMode.config;
    // The App's identity (its ID, slug and bot) for claims and closedByApp:
    // never its installations or their tokens.
    this.app = Object.freeze({ app: () => appMode.app.app() });
    // Orders the label writes to one issue across all callers; it holds no answer.
    this.labelWrites = appMode.labelWrites;
    this.itemIndex = new Map();
    this.claimCache = new Map();
    this.token = null;
    this.usedAt = 0;
    this.lane = new Lane({
      installationId: null,
      name: `the grant of ${login}`,
      owner: login,
      apiUrl: appMode.apiUrl,
      token: async () => this.token,
      // GitHub decides a person's writes: PRO_WRITES governs the App's.
      writes: true,
      restPointsPerMinute: appMode.config.restPointsPerMinute,
      graphqlPointsPerMinute: appMode.config.graphqlPointsPerMinute,
      cacheBytes: Math.floor((appMode.config.cacheBytes ?? DEFAULT_CACHE_BYTES) * PERSON_CACHE_SHARE),
      clock: appMode.config.clock,
      fetch: appMode.config.fetch
    });
  }

  /** Every request of a person's call goes through their own lane, whatever account it touches. */
  async laneFor() {
    return { lane: this.lane, installed: true };
  }
}

/** The contexts of the persons who called recently. */
export class Persons {
  /**
   * @param {import('./app-mode.js').AppMode} appMode
   * @param {Object} [options]
   * @param {number} [options.idleMs]
   */
  constructor(appMode, { idleMs = PERSON_IDLE_MS } = {}) {
    this.appMode = appMode;
    this.idleMs = idleMs;
    this.contexts = new Map();
    this.sweptAt = -Infinity;
  }

  now() {
    return this.appMode.config.clock?.now() ?? Date.now();
  }

  /**
   * The context of a verified person, sending with the token of their latest call.
   * @param {{id: number, login: string, token: string}} person - From the person verifier, never from an argument
   */
  contextOf({ id, login, token }) {
    if (!Number.isSafeInteger(id) || typeof login !== 'string' || !login || typeof token !== 'string' || !token) {
      throw new Error('A person\'s call needs their verified GitHub user ID, login and token');
    }
    const now = this.now();
    this.sweep(now);
    let context = this.contexts.get(id);
    if (!context) {
      context = new PersonContext(this.appMode, { id, login });
      this.contexts.set(id, context);
    }
    context.token = token;
    context.usedAt = now;
    return context;
  }

  /** Drop the contexts idle for longer than idleMs, with nothing in their lane. */
  sweep(now = this.now()) {
    if (now - this.sweptAt < SWEEP_EVERY_MS) return;
    this.sweptAt = now;
    for (const [id, context] of this.contexts) {
      if (now - context.usedAt > this.idleMs && !context.lane.busy) this.contexts.delete(id);
    }
  }
}
