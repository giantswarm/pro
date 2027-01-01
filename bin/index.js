#!/usr/bin/env node

/**
 * Giant Swarm PRO MCP Server
 *
 * Starts the MCP server with the selected transport:
 *   --transport=stdio            (default) stdio transport for local AI clients
 *   --transport=streamable-http  HTTP transport for remote/K8s deployment
 *
 * Required environment variables:
 *   - GITHUB_API_TOKEN: GitHub PAT with project:write and repo:write scopes
 *
 * Optional environment variables:
 *   - HTTP_PORT: Port for HTTP transport (default: 8080)
 *   - PRO_EXTRA_BOARDS: JSON object of further boards to serve (docs/extra-boards.md)
 *   - PRO_APP_ID reaches GitHub through the installation's workspace GitHub App, as its
 *     installation for an organization's principal and with their own token for a person (docs/app-mode.md)
 */

import { startMCPServer } from '../src/lib/mcp/server.js';
import { startHTTPServer } from '../src/lib/mcp/http.js';
import { logger } from '../src/lib/logger.js';
import { listResources } from '../src/lib/mcp/resources.js';
import { tools } from '../src/lib/mcp/tools.js';
import { BOARDS } from '../src/lib/project.js';
import { version } from '../src/lib/version.js';
import { selfUpdate } from '../src/lib/selfupdate.js';
import { AppMode, appModeConfigFromEnv } from '../src/lib/github-app/app-mode.js';
import { startLaneServer } from '../src/lib/github-app/lane-server.js';

// Handle --self-update flag
if (process.argv.includes('--self-update')) {
  selfUpdate().catch(error => {
    logger.error(`Self-update failed: ${error.message}`);
    process.exit(1);
  });
} else {
  // Parse --transport flag from argv
  const transportArg = process.argv.find(arg => arg.startsWith('--transport='));
  const transport = transportArg ? transportArg.split('=')[1] : 'stdio';

  const boardCount = Object.keys(BOARDS).length;
  const resourceCount = (await listResources()).resources.length;
  logger.info(`Giant Swarm PRO MCP Server v${version} (${tools.length} tools, ${resourceCount} resources, ${boardCount} boards)`);

  let appModeConfig;
  try {
    appModeConfig = appModeConfigFromEnv(process.env);
  } catch (error) {
    logger.error(error.message);
    process.exit(1);
  }
  const appMode = appModeConfig ? new AppMode(appModeConfig) : undefined;
  if (appMode) {
    logger.info(`App mode: acting as GitHub App ${appModeConfig.appId} on ${appModeConfig.homeOwner}, the installation's writes ${appMode.writes ? 'on' : 'off'}`);
    if (appModeConfig.repositories) {
      logger.info(`App mode: the installation's tokens cover only ${appModeConfig.repositories.join(', ')}`);
    } else {
      logger.warn('App mode: PRO_APP_REPOSITORIES is unset, so the principal reaches every repository of the App\'s installations');
    }
    if (appMode.boardToken) {
      // The token's scopes and the board's owner are checked before pro serves anything.
      try {
        await appMode.boardToken.ready();
        // The board's items show only from the App's repositories on its owner.
        if (!await appMode.app.installation(appMode.boardToken.owner)) {
          throw new Error(`${appMode.app.absence(appMode.boardToken.owner)}, the owner of ${appMode.boardToken.board}`);
        }
      } catch (error) {
        logger.error(`Board token: ${error.message}`);
        process.exit(1);
      }
      logger.info(`App mode: reading board '${appMode.boardToken.boardKey}' (${appMode.boardToken.board}) with the board token`);
    }
    if (appModeConfig.laneAddress) {
      startLaneServer(appMode, appModeConfig.laneAddress).catch(error => {
        logger.error(`Failed to start the GitHub lane endpoint: ${error.message}`);
        process.exit(1);
      });
    }
  }

  switch (transport) {
    case 'stdio':
      if (!appMode && !process.env.GITHUB_API_TOKEN) {
        logger.error('GITHUB_API_TOKEN environment variable is required for stdio transport (or PRO_APP_ID for App mode).');
        process.exit(1);
      }
      logger.info('Starting with stdio transport');
      startMCPServer({ appMode }).catch(error => {
        logger.error(`Failed to start MCP server: ${error.message}`);
        process.exit(1);
      });
      break;

    case 'streamable-http':
      logger.info('Starting with streamable HTTP transport');
      startHTTPServer({ appMode }).catch(error => {
        logger.error(`Failed to start HTTP server: ${error.message}`);
        process.exit(1);
      });
      break;

    default:
      logger.error(`Unknown transport: ${transport}. Use 'stdio' or 'streamable-http'.`);
      process.exit(1);
  }
}
