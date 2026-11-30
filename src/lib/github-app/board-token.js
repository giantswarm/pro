/**
 * The board token (docs/app-mode.md#a-board-owned-by-a-user-account). No
 * GitHub App can read a Projects board owned by a user account: GitHub gives
 * Apps a permission for organization boards only. So App mode may read
 * exactly one such board with a classic personal access token whose scopes
 * are exactly `repo` and `read:project`. `repo` reaches every repository its
 * person can, so the token gets a lane of its own, narrowed by this module:
 *
 * - It sends only GETs of the board's project, fields and items.
 * - Every answer must name exactly those two scopes. A 304 names none, so
 *   it stands for the last check only while that check is recent.
 * - An item keeps its place only when its repository is one of the App's,
 *   before anything of it is cached, logged or answered. An item without its
 *   content is an error, not an empty board.
 *
 * Every other read (issues, comments, claims, pull requests) stays the App's.
 */

import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { Lane, LaneRefusal } from './lane.js';
import { systemClock } from './clock.js';

/** The board token's scopes, no more and no fewer. */
export const BOARD_TOKEN_SCOPES = Object.freeze(['repo', 'read:project']);

/**
 * How long one answer's X-OAuth-Scopes stands for the token. GitHub sends
 * none with a 304, so after this the lane reads a cached answer anew.
 */
export const SCOPE_CHECK_MS = 5 * 60_000;

const BOARD_RE = /^(?:https:\/\/github\.com\/)?(users|orgs)\/([^/\s]+)\/projects\/(\d+)\/?$/;
const LOGIN_RE = /^[A-Za-z0-9-]+$/;
/** Below the board: the project itself, its fields, its items, one item. */
const BOARD_PARTS = /^(?:|\/fields|\/items|\/items\/\d+)$/;
const QUERY_PARAMETERS = new Set(['q', 'fields', 'per_page', 'after', 'before']);
const WANTED = 'a classic personal access token with exactly the repo and read:project scopes';

/**
 * Why an X-OAuth-Scopes header isn't exactly the board token's scopes.
 * @param {string|null} header
 * @returns {string|null} The problem, or null for exactly repo and read:project
 */
export function scopeProblem(header) {
  if (header === null || header === undefined) return `GitHub named no scopes for it, and it must be ${WANTED}`;
  const scopes = String(header).split(',').map(scope => scope.trim());
  const exact = scopes.length === BOARD_TOKEN_SCOPES.length && BOARD_TOKEN_SCOPES.every(scope => scopes.includes(scope));
  return exact ? null : `its scopes are '${scopes.join(', ')}', and it must be ${WANTED}`;
}

/** What is wrong with the token file's text, never quoting it. */
function tokenProblem(token) {
  if (!token) return 'the file is empty';
  if (token.startsWith('github_pat_')) return `the file holds a fine-grained token, which can't read a board owned by a user account; use ${WANTED}`;
  if (/\s/.test(token)) return 'the file holds more than one word; it must hold the token alone';
  return null;
}

/**
 * Read the board token's configuration: PRO_BOARD_TOKEN_BOARD, the board as
 * users/<user>/projects/<number>, and PRO_BOARD_TOKEN_FILE, the token's
 * file. The board must be one Projects board of the registry.
 * @param {Object} env - process.env
 * @param {Object} boards - The board registry (project.js BOARDS)
 * @param {string[]} problems - Collects what is wrong
 * @returns {Object|undefined} The board token's configuration, or undefined when it is off or wrong
 */
export function boardTokenConfigFromEnv(env, boards, problems) {
  const value = env.PRO_BOARD_TOKEN_BOARD?.trim();
  const tokenFile = env.PRO_BOARD_TOKEN_FILE?.trim();
  if (!value && !tokenFile) return undefined;
  if (!value || !tokenFile) {
    problems.push('PRO_BOARD_TOKEN_BOARD and PRO_BOARD_TOKEN_FILE go together: the board read with a board token and the file holding it');
    return undefined;
  }
  const named = value.split(/[\s,;]+/).filter(Boolean);
  if (named.length > 1) {
    problems.push(`PRO_BOARD_TOKEN_BOARD names ${named.length} boards, and a board token reads exactly one`);
    return undefined;
  }
  const match = BOARD_RE.exec(value);
  if (!match) {
    problems.push(`PRO_BOARD_TOKEN_BOARD must be users/<user>/projects/<number>, got '${value}'`);
    return undefined;
  }
  const [, scope, owner, numberText] = match;
  if (scope === 'orgs') {
    problems.push(`PRO_BOARD_TOKEN_BOARD ${value} is a board of an organization, and a board token reads only a board owned by a user account; the App reads an organization's boards itself, with Organization projects: read`);
    return undefined;
  }
  if (!LOGIN_RE.test(owner)) {
    problems.push(`PRO_BOARD_TOKEN_BOARD: '${owner}' is not a GitHub login`);
    return undefined;
  }
  const number = Number(numberText);
  const keys = Object.keys(boards).filter(key => boards[key].kind !== 'issues' &&
    boards[key].owner?.toLowerCase() === owner.toLowerCase() && boards[key].number === number);
  if (keys.length === 0) {
    problems.push(`PRO_BOARD_TOKEN_BOARD ${value} is none of the boards; add it to PRO_EXTRA_BOARDS with its id, number and owner`);
    return undefined;
  }
  if (keys.length > 1) {
    problems.push(`PRO_BOARD_TOKEN_BOARD ${value} is more than one board (${keys.join(', ')}), and a board token reads exactly one`);
    return undefined;
  }
  let token;
  try {
    token = readFileSync(tokenFile, 'utf8').trim();
  } catch (error) {
    problems.push(`PRO_BOARD_TOKEN_FILE ${tokenFile} can't be read (${error.code ?? error.message})`);
    return undefined;
  }
  const problem = tokenProblem(token);
  if (problem) {
    problems.push(`PRO_BOARD_TOKEN_FILE ${tokenFile}: ${problem}`);
    return undefined;
  }
  return { boardKey: keys[0], owner, number, id: boards[keys[0]].id, tokenFile };
}

/** The owner/name of an issue or pull request item's repository, or null without content. */
function repositoryOf(item) {
  const type = String(item?.content_type ?? '').toLowerCase().replace(/_/g, '');
  if (type !== 'issue' && type !== 'pullrequest') return null;
  let path = '';
  try {
    path = new URL(item.content?.html_url).pathname;
  } catch {
    return null;
  }
  const match = /^\/([^/]+)\/([^/]+)\/(?:issues|pull)\/\d+$/.exec(path);
  return match ? `${match[1]}/${match[2]}` : null;
}

/** One board of a user account, its token and the lane the token goes through. */
export class BoardToken {
  /**
   * @param {Object} options
   * @param {string} options.boardKey - The board's key in the registry
   * @param {string} options.owner - The user account the board belongs to
   * @param {number} options.number - The board's number
   * @param {string} options.id - The board's node ID, as the registry has it
   * @param {string} options.tokenFile - The token's file, read again for every request
   * @param {string} options.apiUrl
   * @param {number} [options.restPointsPerMinute]
   * @param {number} [options.cacheBytes]
   * @param {Object} [options.clock]
   * @param {Function} [options.fetch]
   */
  constructor({ boardKey, owner, number, id, tokenFile, apiUrl, restPointsPerMinute, cacheBytes, clock = systemClock, fetch }) {
    this.boardKey = boardKey;
    this.owner = owner;
    this.number = number;
    this.id = id;
    this.tokenFile = tokenFile;
    this.clock = clock;
    this.board = `users/${owner}/projects/${number}`;
    this.base = `/users/${owner}/projectsV2/${number}`;
    // GitHub's Link headers name the owner by ID: learnt from the verified board.
    this.ownerId = null;
    this.checkedAt = -Infinity;
    this.repositories = null;
    this.repositoriesKey = '';
    this.verified = null;
    this.lane = new Lane({
      installationId: 'board-token',
      name: `the board token of ${this.board}`,
      owner,
      apiUrl,
      token: () => this.readToken(),
      writes: false,
      restPointsPerMinute,
      cacheBytes,
      clock,
      fetch,
      guard: this
    });
  }

  async readToken() {
    const token = (await readFile(this.tokenFile, 'utf8')).trim();
    const problem = tokenProblem(token);
    if (problem) throw new LaneRefusal('board-token', `PRO_BOARD_TOKEN_FILE ${this.tokenFile}: ${problem}`, { status: 403 });
    return token;
  }

  /**
   * Check the token and the board once, before the first read: a failure is
   * tried again on the next read. pro checks it at start too.
   */
  ready() {
    this.verified ??= this.verify().catch(error => {
      this.verified = null;
      throw error;
    });
    return this.verified;
  }

  async verify() {
    const response = await this.lane.send({ url: new URL(this.base.slice(1), this.lane.api).href });
    if (response.status !== 200) {
      let message = '';
      try {
        message = JSON.parse(response.body.toString('utf8')).message ?? '';
      } catch {
        // not JSON: the status alone
      }
      throw new Error(`Reading ${this.board} with the board token: HTTP ${response.status}${message ? ` ${message}` : ''}`);
    }
    const project = JSON.parse(response.body.toString('utf8'));
    const owner = project?.owner;
    if (owner?.type !== 'User') {
      throw new Error(`${this.board} belongs to ${owner?.type ?? 'an account of unknown kind'} ${owner?.login ?? ''}, and a board token reads only a board owned by a user account`);
    }
    if (String(owner.login).toLowerCase() !== this.owner.toLowerCase() || !Number.isSafeInteger(owner.id)) {
      throw new Error(`${this.board} belongs to ${owner.login}, not ${this.owner}`);
    }
    if (project.node_id !== this.id) {
      throw new Error(`PRO_EXTRA_BOARDS gives board '${this.boardKey}' the id ${this.id}, but ${this.board} is ${project.node_id}`);
    }
    this.ownerId = owner.id;
  }

  /**
   * The App's repositories, owner/name: the only ones the board's items
   * may come from. Called before every board read.
   * @param {string[]} names
   */
  keepRepositories(names) {
    const repositories = new Set(names.map(name => name.toLowerCase()));
    this.repositories = repositories;
    this.repositoriesKey = createHash('sha256').update([...repositories].sort().join('\n')).digest('hex').slice(0, 16);
  }

  /** The path below the board, or null for a path outside it. */
  below(path) {
    const lower = path.toLowerCase();
    const prefixes = [this.base];
    if (this.ownerId !== null) prefixes.push(`/user/${this.ownerId}/projectsV2/${this.number}`);
    for (const prefix of prefixes.map(p => p.toLowerCase())) {
      if (lower === prefix || lower.startsWith(`${prefix}/`)) return path.slice(prefix.length);
    }
    return null;
  }

  // --- The lane's guard ---

  /** Only GETs of the board's project, fields and items, with the parameters pro sends. */
  refusal(method, path, params) {
    if (method !== 'GET') return `The board token sends GET requests only, not ${method} ${path}`;
    const below = this.below(path);
    if (below === null || !BOARD_PARTS.test(below)) {
      return `The board token reads only ${this.base}, its fields and its items, not ${path}`;
    }
    for (const name of params.keys()) {
      if (!QUERY_PARAMETERS.has(name)) return `The board token sends no '${name}' parameter`;
    }
    return null;
  }

  /** A cached answer is revalidated only while the last scope check stands. */
  conditional() {
    return this.clock.now() - this.checkedAt < SCOPE_CHECK_MS;
  }

  /** Every answer names exactly the token's scopes, except a 304 to a revalidation. */
  check({ status, headers, conditional }) {
    const scopes = headers.get('x-oauth-scopes');
    if (status === 304 && conditional && scopes === null) return;
    const problem = status === 401
      ? 'GitHub refused it (401): it is wrong, expired or revoked'
      : scopeProblem(scopes);
    if (problem) {
      this.checkedAt = -Infinity;
      throw new LaneRefusal('board-token', `The board token of ${this.board} was not used: ${problem}`, { status: 403 });
    }
    this.checkedAt = this.clock.now();
  }

  /** Item answers keep only items of the App's repositories, cut before the lane caches them. */
  view() {
    const repositories = this.repositories;
    return { key: this.repositoriesKey, filter: (path, body) => this.cut(path, body, repositories) };
  }

  cut(path, body, repositories) {
    const below = this.below(path);
    if (below === null || !below.startsWith('/items')) return body;
    if (!repositories) throw new Error(`The board token read items of ${this.board} before the App's repositories were known`);
    const data = JSON.parse(body.toString('utf8'));
    if (below !== '/items') return this.keeps(data, repositories) ? body : Buffer.from('null');
    if (!Array.isArray(data)) throw new Error(`Reading ${this.board}: expected a list of items`);
    return Buffer.from(JSON.stringify(data.filter(item => this.keeps(item, repositories))));
  }

  keeps(item, repositories) {
    if (/^draft_?issue$/i.test(String(item?.content_type ?? ''))) return false;
    const repository = repositoryOf(item);
    if (!repository) {
      throw new Error(`The board token read an item of ${this.board} without its content, as GitHub answers for a repository the token can't see; the read is refused rather than answered without it`);
    }
    return repositories.has(repository.toLowerCase());
  }
}
