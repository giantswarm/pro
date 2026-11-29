/**
 * The lane endpoint: a stand-in for https://api.github.com on loopback, so
 * devctl serve in the same pod sends its GitHub requests through pro's lanes
 * without ever holding the App key or an installation token
 * (docs/github-lane.md#the-lane-endpoint-for-devctl).
 */

import { createServer } from 'node:http';
import { ownerOfPath, refusalResponse } from './app-mode.js';
import { LaneRefusal } from './lane.js';
import { logger } from '../logger.js';

const MAX_BODY_BYTES = 1024 * 1024;
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

/**
 * Parse "host:port" and refuse anything but a loopback host.
 * @param {string} address - e.g. 127.0.0.1:8081
 * @returns {{host: string, port: number}}
 */
export function parseLaneAddress(address) {
  const match = /^\[?([^\]]+?)\]?:(\d+)$/.exec(address);
  if (!match) throw new Error(`PRO_LANE_ADDRESS must be host:port on loopback, got '${address}'`);
  const [, host, port] = match;
  if (!LOOPBACK.has(host)) {
    throw new Error(`PRO_LANE_ADDRESS must listen on loopback (127.0.0.1 or ::1), got '${host}': the lane endpoint takes no credential, so only the pod may reach it`);
  }
  return { host, port: Number(port) };
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new LaneRefusal('bad-request', 'Request body too large for the lane', { status: 413 });
    chunks.push(chunk);
  }
  return chunks.length ? Buffer.concat(chunks) : undefined;
}

function answer(res, { status, headers, body }) {
  res.writeHead(status, headers);
  res.end(body);
}

/**
 * Handle one lane endpoint request.
 * @param {import('./app-mode.js').AppMode} appMode
 */
export function laneHandler(appMode) {
  return async (req, res) => {
    try {
      const url = new URL(req.url, 'http://lane.invalid');
      if (url.pathname === '/_lane') {
        if (req.method !== 'GET') throw new LaneRefusal('bad-request', 'GET /_lane only', { status: 405 });
        const { lane } = await appMode.laneFor(url.searchParams.get('owner') || appMode.homeOwner);
        const observation = url.searchParams.get('observation');
        if (observation) {
          lane.observe(observation, {
            rest: Number(url.searchParams.get('restPoints')) || 0,
            graphql: Number(url.searchParams.get('graphqlPoints')) || 0
          });
        }
        answer(res, { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(lane.state()) });
        return;
      }

      const owner = ownerOfPath(url.pathname) ?? req.headers['x-lane-owner'];
      if (!owner) {
        throw new LaneRefusal('no-owner', `${url.pathname} names no account: send X-Lane-Owner with the account whose installation it is for`, { status: 400 });
      }
      const maxWait = req.headers['x-lane-max-wait-ms'];
      const priority = req.headers['x-lane-priority'] || undefined;
      const credential = appMode.credential({ owner });
      const response = await credential.send({
        method: req.method,
        url: `${appMode.apiUrl}${url.pathname}${url.search}`,
        headers: req.headers,
        body: ['GET', 'HEAD'].includes(req.method) ? undefined : await readBody(req),
        priority,
        maxWaitMs: maxWait !== undefined && Number.isFinite(Number(maxWait)) ? Number(maxWait) : undefined
      });
      const headers = { ...response.headers, 'x-lane-cache': response.cache };
      // Pages and redirects within the API point back at the lane, so a
      // client following them stays in it.
      for (const name of ['link', 'location']) {
        if (headers[name]) headers[name] = headers[name].split(appMode.apiUrl).join(`http://${req.headers.host}`);
      }
      answer(res, { status: response.status, headers, body: response.body });
    } catch (error) {
      if (error instanceof LaneRefusal) {
        answer(res, refusalResponse(error));
        return;
      }
      logger.error('GitHub lane endpoint error', { error: error.message });
      answer(res, refusalResponse(new LaneRefusal('upstream', error.message, { status: 502 })));
    }
  };
}

/**
 * Listen on the loopback lane address.
 * @param {import('./app-mode.js').AppMode} appMode
 * @param {string} address - host:port on loopback
 * @returns {Promise<import('node:http').Server>}
 */
export async function startLaneServer(appMode, address) {
  const { host, port } = parseLaneAddress(address);
  const server = createServer(laneHandler(appMode));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  logger.info(`GitHub lane endpoint listening on ${host}:${server.address().port} (loopback only)`);
  return server;
}
