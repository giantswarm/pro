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
 *   - PRO_APP_ID and the other PRO_APP_* / PRO_FORGE_* variables: App mode,
 *     acting as an organization's GitHub App instead of a person (docs/app-mode.md)
 */

import { startMCPServer } from '../src/lib/mcp/server.js';
import { startHTTPServer } from '../src/lib/mcp/http.js';
import { logger } from '../src/lib/logger.js';
import { tools } from '../src/lib/mcp/tools.js';
import { BOARDS } from '../src/lib/project.js';
import { version } from '../src/lib/version.js';
import { selfUpdate } from '../src/lib/selfupdate.js';
import { Forge, forgeConfigFromEnv } from '../src/lib/forge/forge.js';
import { startLaneServer } from '../src/lib/forge/lane-server.js';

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
  const resourceCount = boardCount * 2; // schema + overview per board
  logger.info(`Giant Swarm PRO MCP Server v${version} (${tools.length} tools, ${resourceCount} resources, ${boardCount} boards)`);

  let forgeConfig;
  try {
    forgeConfig = forgeConfigFromEnv(process.env);
  } catch (error) {
    logger.error(error.message);
    process.exit(1);
  }
  const forge = forgeConfig ? new Forge(forgeConfig) : undefined;
  if (forge) {
    logger.info(`App mode: acting as GitHub App ${forgeConfig.appId} on ${forgeConfig.homeOwner}, writes ${forge.writes ? 'on' : 'off'}`);
    if (forgeConfig.laneAddress) {
      startLaneServer(forge, forgeConfig.laneAddress).catch(error => {
        logger.error(`Failed to start the forge lane endpoint: ${error.message}`);
        process.exit(1);
      });
    }
  }

  switch (transport) {
    case 'stdio':
      if (!forge && !process.env.GITHUB_API_TOKEN) {
        logger.error('GITHUB_API_TOKEN environment variable is required for stdio transport (or PRO_APP_ID for App mode).');
        process.exit(1);
      }
      logger.info('Starting with stdio transport');
      startMCPServer({ forge }).catch(error => {
        logger.error(`Failed to start MCP server: ${error.message}`);
        process.exit(1);
      });
      break;

    case 'streamable-http':
      logger.info('Starting with streamable HTTP transport');
      startHTTPServer({ forge }).catch(error => {
        logger.error(`Failed to start HTTP server: ${error.message}`);
        process.exit(1);
      });
      break;

    default:
      logger.error(`Unknown transport: ${transport}. Use 'stdio' or 'streamable-http'.`);
      process.exit(1);
  }
}
