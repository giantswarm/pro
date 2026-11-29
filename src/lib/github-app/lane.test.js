import { describe, it } from 'node:test';
import assert from 'node:assert';

import { Lane, LaneRefusal, isGraphQLMutation, MIN_POLL_MS } from './lane.js';
import { FakeClock, settle } from './clock.js';

const API = 'https://api.github.com';

/** A scripted upstream: answers by handler, records each call and the time it came. */
function upstream(clock, handler = () => ({ status: 200, body: '[]' })) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init, at: clock.now() });
    const { status = 200, body = '', headers = {} } = handler(url, init, calls.length) ?? {};
    return new Response(status === 304 ? null : body, { status, headers });
  };
  return { fetch, calls };
}

function lane(clock, fetch, options = {}) {
  return new Lane({
    installationId: 1,
    owner: 'org-a',
    apiUrl: API,
    token: async () => 'ghs_installation',
    restPointsPerMinute: 600,
    clock,
    fetch,
    ...options
  });
}

async function refusal(promise) {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof LaneRefusal, `expected a LaneRefusal, got ${error}`);
    return error;
  }
  assert.fail('expected a refusal');
}

describe('Lane', () => {
  it('paces REST reads at the configured points a minute, one at a time', async () => {
    const clock = new FakeClock();
    const { fetch, calls } = upstream(clock);
    const l = lane(clock, fetch);
    const sent = Array.from({ length: 5 }, (_, i) => l.send({ url: `${API}/repos/org-a/r/issues/${i}` }));
    await clock.advance(1000);
    await Promise.all(sent);
    const gaps = calls.slice(1).map((call, i) => call.at - calls[i].at);
    assert.deepStrictEqual(gaps, [100, 100, 100, 100]);
  });

  it('sets the installation token and drops the caller\'s credentials', async () => {
    const clock = new FakeClock();
    const { fetch, calls } = upstream(clock);
    const l = lane(clock, fetch);
    await l.send({ url: `${API}/repos/org-a/r`, headers: { authorization: 'Bearer person', cookie: 'x', accept: 'application/vnd.github.raw' } });
    assert.strictEqual(calls[0].init.headers.authorization, 'Bearer ghs_installation');
    assert.strictEqual(calls[0].init.headers.cookie, undefined);
    assert.strictEqual(calls[0].init.headers.accept, 'application/vnd.github.raw');
  });

  it('refuses writes, GraphQL mutations and credential paths while writes are off, before any call', async () => {
    const clock = new FakeClock();
    const { fetch, calls } = upstream(clock);
    const l = lane(clock, fetch);
    assert.strictEqual((await refusal(l.send({ method: 'POST', url: `${API}/repos/org-a/r/issues/1/comments`, body: '{}' }))).reason, 'writes-off');
    assert.strictEqual((await refusal(l.send({ method: 'POST', url: `${API}/graphql`, body: JSON.stringify({ query: 'mutation { closeIssue(input: {}) { clientMutationId } }' }) }))).reason, 'writes-off');
    assert.strictEqual((await refusal(l.send({ method: 'GET', url: `${API}/app/installations` }))).reason, 'forbidden-path');
    assert.strictEqual((await refusal(l.send({ url: 'https://example.com/repos/org-a/r' }))).reason, 'forbidden-path');
    assert.strictEqual(calls.length, 0);

    await l.send({ method: 'POST', url: `${API}/graphql`, body: JSON.stringify({ query: 'query { viewer { login } } # mutation in a comment' }) });
    assert.strictEqual(calls.length, 1);
  });

  it('lets the installation\'s repository list through, and no other installation path', async () => {
    const clock = new FakeClock();
    const { fetch, calls } = upstream(clock);
    const l = lane(clock, fetch, { writes: true });
    for (const [method, path] of [['POST', '/installation/repositories'], ['GET', '/installation/token'],
      ['DELETE', '/installation/token'], ['GET', '/installation/repositories/1']]) {
      const request = { method, url: `${API}${path}`, ...(method === 'POST' ? { body: '{}' } : {}) };
      assert.strictEqual((await refusal(l.send(request))).reason, 'forbidden-path', `${method} ${path}`);
    }
    assert.strictEqual(calls.length, 0);
    await l.send({ url: `${API}/installation/repositories?per_page=100` });
    assert.strictEqual(calls.length, 1);
  });

  it('tells GraphQL mutations from queries, whatever comments and strings hold', () => {
    assert.strictEqual(isGraphQLMutation('mutation($id: ID!) { a }'), true);
    assert.strictEqual(isGraphQLMutation('query { search(query: "mutation") { issueCount } }'), false);
    assert.strictEqual(isGraphQLMutation('{ viewer { login } }'), false);
    assert.strictEqual(isGraphQLMutation('query { a } # mutation'), false);
    assert.strictEqual(isGraphQLMutation('{ a(b: """mutation""") }'), false);
    // A quote in a comment must not hide what follows it.
    assert.strictEqual(isGraphQLMutation('# "\nmutation { addStar(input: {}) { clientMutationId } }'), true);
    assert.strictEqual(isGraphQLMutation('# """\nmutation { a }\n# """'), true);
  });

  it('refuses writes for an account without an installation, but not its reads', async () => {
    const clock = new FakeClock();
    const { fetch, calls } = upstream(clock);
    const l = lane(clock, fetch, { writes: true });
    assert.strictEqual((await refusal(l.send({ method: 'POST', url: `${API}/repos/other/r/issues`, body: '{}', readsOnly: true }))).reason, 'not-installed');
    await l.send({ method: 'POST', url: `${API}/graphql`, body: JSON.stringify({ query: '{ repository(owner: "other", name: "r") { id } }' }), readsOnly: true });
    assert.strictEqual(calls.length, 1, 'a GraphQL query is a read, though a POST');
  });

  it('follows a redirect within the API, and none outside it', async () => {
    const clock = new FakeClock();
    const { fetch, calls } = upstream(clock, url => {
      if (url.endsWith('/repos/org-a/old/issues/1')) return { status: 301, headers: { location: `${API}/repositories/7/issues/1` } };
      if (url.endsWith('/repos/org-a/away/issues/1')) return { status: 302, headers: { location: 'https://example.com/elsewhere' } };
      if (url.endsWith('/repos/org-a/creds/issues/1')) return { status: 302, headers: { location: `${API}/app/installations` } };
      return { status: 200, body: '{"moved":true}' };
    });
    const l = lane(clock, fetch);
    const moved = l.send({ url: `${API}/repos/org-a/old/issues/1` });
    await clock.advance(1000);
    assert.strictEqual((await moved).body.toString(), '{"moved":true}');
    for (const repo of ['away', 'creds']) {
      const answer = l.send({ url: `${API}/repos/org-a/${repo}/issues/1` });
      await clock.advance(1000);
      assert.strictEqual((await answer).status, 302, repo);
    }
    assert.deepStrictEqual(calls.map(c => new URL(c.url).pathname), ['/repos/org-a/old/issues/1', '/repositories/7/issues/1', '/repos/org-a/away/issues/1', '/repos/org-a/creds/issues/1']);
  });

  it('counts each refusal once', async () => {
    const clock = new FakeClock();
    const l = lane(clock, upstream(clock).fetch, { restPointsPerMinute: 60, maxWaitMs: 1500 });
    const sent = [1, 2].map(n => l.send({ url: `${API}/repos/org-a/r/issues/${n}` }));
    await refusal(l.send({ url: `${API}/repos/org-a/r/issues/3` }));
    await clock.advance(3000);
    await Promise.all(sent);
    assert.strictEqual(l.state().stats.refused, 1);
  });

  it('sends the highest waiting class first', async () => {
    const clock = new FakeClock();
    const { fetch, calls } = upstream(clock);
    const l = lane(clock, fetch);
    const sent = [
      l.send({ url: `${API}/repos/org-a/r/issues/1`, priority: 'metrics' }),
      l.send({ url: `${API}/repos/org-a/r/issues/2`, priority: 'starting' }),
      l.send({ url: `${API}/repos/org-a/r/issues/3`, priority: 'continuing' }),
      l.send({ url: `${API}/repos/org-a/r/issues/4`, priority: 'merge' })
    ];
    await clock.advance(1000);
    await Promise.all(sent);
    // The first one was sent at once; the rest by class.
    assert.deepStrictEqual(calls.map(c => c.url.split('/').pop()), ['1', '4', '3', '2']);
  });

  it('refuses a request whose wait would exceed its limit, without queueing it', async () => {
    const clock = new FakeClock();
    const { fetch, calls } = upstream(clock);
    const l = lane(clock, fetch, { restPointsPerMinute: 60, maxWaitMs: 2500 });
    const sent = [1, 2, 3].map(n => l.send({ url: `${API}/repos/org-a/r/issues/${n}` }));
    const refused = await refusal(l.send({ url: `${API}/repos/org-a/r/issues/4` }));
    assert.strictEqual(refused.reason, 'saturated');
    assert.ok(refused.retryAfterMs >= 2500, `retryAfterMs ${refused.retryAfterMs}`);
    await clock.advance(5000);
    await Promise.all(sent);
    assert.strictEqual(calls.length, 3);
  });

  it('pauses the whole lane after GitHub\'s rate limit, refusing what waits and what comes', async () => {
    const clock = new FakeClock();
    const { fetch, calls } = upstream(clock, (url, init, n) => n === 1
      ? { status: 403, body: '{"message":"You have exceeded a secondary rate limit"}', headers: { 'retry-after': '120' } }
      : { status: 200, body: '{}' });
    const l = lane(clock, fetch);
    const first = l.send({ url: `${API}/repos/org-a/r/issues/1` });
    const queued = refusal(l.send({ url: `${API}/repos/org-a/r/issues/2` }));
    await clock.advance(10);
    assert.strictEqual((await first).status, 403, 'GitHub\'s own answer reaches its caller');
    assert.strictEqual((await queued).reason, 'paused');
    const later = await refusal(l.send({ url: `${API}/repos/org-a/r/issues/3` }));
    assert.strictEqual(later.reason, 'paused');
    assert.ok(later.retryAfterMs > 100_000);
    assert.ok(l.nextPollMs() >= later.retryAfterMs);
    await clock.advance(121_000);
    await l.send({ url: `${API}/repos/org-a/r/issues/4` });
    assert.strictEqual(calls.length, 2);
  });

  it('keeps the last tenth of the primary budget for running work', async () => {
    const clock = new FakeClock();
    const reset = String(Math.floor(clock.now() / 1000) + 600);
    const { fetch } = upstream(clock, () => ({
      status: 200, body: '{}',
      headers: { 'x-ratelimit-resource': 'core', 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '400', 'x-ratelimit-reset': reset }
    }));
    const l = lane(clock, fetch);
    await l.send({ url: `${API}/repos/org-a/r/issues/1` });
    await clock.advance(200);
    assert.strictEqual((await refusal(l.send({ url: `${API}/repos/org-a/r/issues/2`, priority: 'starting' }))).reason, 'reserve');
    const running = l.send({ url: `${API}/repos/org-a/r/issues/3`, priority: 'continuing' });
    await clock.advance(200);
    assert.strictEqual((await running).status, 200);
  });

  it('answers an unchanged GET from its cache after a 304', async () => {
    const clock = new FakeClock();
    const { fetch, calls } = upstream(clock, (url, init) => init.headers['if-none-match'] === 'W/"1"'
      ? { status: 304, headers: { etag: 'W/"1"' } }
      : { status: 200, body: '{"n":1}', headers: { etag: 'W/"1"', 'content-type': 'application/json' } });
    const l = lane(clock, fetch);
    const first = await l.send({ url: `${API}/repos/org-a/r/issues/1` });
    await clock.advance(200);
    const second = await l.send({ url: `${API}/repos/org-a/r/issues/1` });
    assert.strictEqual(first.cache, 'miss');
    assert.strictEqual(second.cache, 'hit');
    assert.strictEqual(second.status, 200);
    assert.strictEqual(second.body.toString(), '{"n":1}');
    assert.strictEqual(calls[1].init.headers['if-none-match'], 'W/"1"');
    // A caller holding the current ETag gets the 304 itself.
    await clock.advance(200);
    const own = await l.send({ url: `${API}/repos/org-a/r/issues/1`, headers: { 'if-none-match': 'W/"1"' } });
    assert.strictEqual(own.status, 304);
    assert.strictEqual(l.state().stats.notModified, 2);
  });

  it('proposes nextPollMs from the points one round of all active observations costs', () => {
    const clock = new FakeClock();
    const l = lane(clock, upstream(clock).fetch, { restPointsPerMinute: 450 });
    assert.strictEqual(l.observe('only', { rest: 2 }), MIN_POLL_MS);
    for (let i = 0; i < 300; i++) l.observe(`board ${i}`, { rest: 2 });
    // 301 observations of 2 points at 0.8 × 450 points a minute.
    assert.strictEqual(l.nextPollMs(), Math.ceil(60_000 * 602 / 360));
  });

  it('keeps 300 polling observations below the configured share under load', async () => {
    const clock = new FakeClock();
    const { fetch, calls } = upstream(clock);
    const l = lane(clock, fetch, { restPointsPerMinute: 600 });
    const refusals = [];
    let stop = false;
    const observer = async key => {
      while (!stop) {
        let points = 0;
        let wait;
        try {
          for (const page of [1, 2]) {
            await l.send({ url: `${API}/orgs/org-a/projectsV2/1/items?page=${page}&key=${key}`, priority: 'starting', onCharge: (kind, cost) => { points += cost; } });
          }
          wait = l.observe(key, { rest: points });
        } catch (error) {
          if (!(error instanceof LaneRefusal)) throw error;
          refusals.push({ at: clock.now(), reason: error.reason });
          wait = error.retryAfterMs;
        }
        await clock.sleep(wait);
      }
    };
    const observers = Array.from({ length: 300 }, (_, i) => observer(`o${i}`));
    for (let minute = 0; minute < 12; minute++) await clock.advance(60_000);
    stop = true;
    await clock.advance(300_000);
    await Promise.all(observers);

    // No 60 s window holds more than the configured 600 points.
    const times = calls.map(call => call.at);
    let busiest = 0;
    for (let i = 0, j = 0; i < times.length; i++) {
      while (times[i] - times[j] >= 60_000) j++;
      busiest = Math.max(busiest, i - j + 1);
    }
    assert.ok(busiest <= 600, `busiest minute held ${busiest} requests`);
    // Once nextPollMs has spread the observers, nothing is refused, and the
    // lane runs at the observations' share of the pace.
    const start = Date.parse('2026-11-28T09:00:00Z');
    const settled = refusals.filter(r => r.at >= start + 6 * 60_000);
    assert.deepStrictEqual(settled, []);
    const lastMinutes = times.filter(t => t >= start + 8 * 60_000 && t < start + 12 * 60_000).length / 4;
    assert.ok(lastMinutes <= 0.8 * 600 + 10, `steady state ran ${lastMinutes} requests a minute`);
    await settle();
  });
});
