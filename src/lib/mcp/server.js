/**
 * MCP Server Implementation
 *
 * WHY:
 * - Provides a Model Context Protocol server for AI assistant integration
 * - Enables AI-powered interaction with Giant Swarm project boards
 * - Allows conversational access to all roadmap management features
 *
 * HOW:
 * - Uses @modelcontextprotocol/sdk to implement MCP server
 * - Exposes tools and resources for AI consumption
 * - Runs as a stdio server for integration with AI assistants
 *
 * WHAT:
 * - Exports createMCPServer function to initialize the server
 * - Registers all tools and resources
 * - Handles tool calls and resource requests
 * - Provides error handling and logging
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema
} from '@modelcontextprotocol/sdk/types.js';

import { tools, toolHandlers } from './tools.js';
import { BOARDS } from '../project.js';
import { validateToolArguments } from './validate.js';
import { listResources, readResource } from './resources.js';
import { logger } from '../logger.js';
import { serverIcon } from './icon.js';
import { version } from '../version.js';

/** The request _meta key a caller names its call's priority class with (docs/github-lane.md). */
export const PRIORITY_META_KEY = 'giantswarm.io/priority';

/** Canonical JSON: object keys sorted, so equal arguments make one key. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

const toolsByName = new Map(tools.map(tool => [tool.name, tool]));

/**
 * Create and configure the MCP server
 * @param {Object} [options]
 * @param {import('../github-app/app-mode.js').AppMode} [options.appMode] - App mode: act
 *   through the workspace GitHub App's lanes (docs/app-mode.md), as its installation
 *   for an organization's principal, with their own grant for a person
 * @returns {Server} - Configured MCP server instance
 */
export function createMCPServer({ appMode } = {}) {
  const server = new Server(
    {
      name: 'giantswarm-pro',
      version,
      icons: [serverIcon]
    },
    {
      capabilities: {
        tools: {},
        resources: {}
      }
    }
  );

  /**
   * Handler: list_tools
   * Returns the list of available tools
   */
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    // Routine operation - no logging needed
    return { tools };
  });

  /**
   * Handler: call_tool
   * Executes a requested tool
   */
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name, arguments: args } = request.params;

    // Only log tool name, not full args (reduces noise)
    logger.info(`MCP: Tool called: ${name}`);

    const handler = toolHandlers[name];

    if (!handler) {
      logger.error('MCP: Unknown tool', { tool: name });
      throw new Error(`Unknown tool: ${name}`);
    }

    try {
      if (BOARDS[args?.board]?.kind === 'issues') {
        const supported = ['list_issues', 'get_issue_details', 'get_board_schema', 'update_issue_field'];
        if (!supported.includes(name)) throw new Error(`${name} is unavailable on repository issue board '${args.board}' (kind "issues")`);
        if (name === 'update_issue_field' && typeof args.fieldName === 'string' && args.fieldName.toLowerCase() !== 'status') {
          throw new Error(`Repository issue board '${args.board}' (kind "issues") supports updating only Status, got '${args.fieldName}'`);
        }
      }
      // A person's call acts with their own grant of the App (HTTP only).
      const person = appMode ? extra?.authInfo?.extra?.person : undefined;
      if (appMode?.boardToken && appMode.boardToken.boardKey === args?.board && !person) {
        // The board token reads the board's fields and items, and nothing else.
        const supported = ['list_issues', 'get_issue_details', 'get_board_schema'];
        if (!supported.includes(name)) throw new Error(`${name} is unavailable on board '${args.board}': App mode reads it with a board token, which reads only its fields and items`);
      }
      // Every call is checked against the tool's declared inputSchema, so no
      // handler runs with a missing, unknown or mistyped argument.
      const validated = validateToolArguments(toolsByName.get(name), args);
      if (validated.error) {
        throw new Error(validated.error);
      }

      const tool = toolsByName.get(name);
      let credential;
      if (appMode) {
        const priority = request.params._meta?.[PRIORITY_META_KEY];
        if (person) {
          // A person acts with their own user access token of the App, which
          // the verifier confirmed: GitHub decides what they may read and
          // write, so neither the organization nor PRO_WRITES applies.
          credential = appMode.personCredential({ ...person, token: extra.authInfo.token }, { priority });
        } else {
          // The calling organization comes only from the verified token (HTTP);
          // stdio has no caller to check.
          const organization = extra?.authInfo?.extra?.organization;
          if (extra?.authInfo && organization !== appMode.organization) {
            throw new Error(`pro accepts calls only for ${appMode.organization}: the call's verified organization is ${organization ?? 'unknown'}.`);
          }
          // With writes off, the App's installation makes no write: the tool stays
          // listed, with its write annotations, so a caller can tell it from the reads.
          if (!appMode.writes && tool.annotations?.readOnlyHint !== true) {
            throw new Error(`Writes are off in App mode (PRO_WRITES unset): ${name} changes GitHub and was not run.`);
          }
          credential = appMode.credential({ priority });
        }
        extra = { ...extra, authInfo: { ...extra?.authInfo, token: credential }, laneCredential: credential };
      }

      const result = await handler(validated.args, extra);

      // If result has an error, throw it
      if (result.error) {
        throw new Error(result.error);
      }

      if (credential && tool.annotations?.readOnlyHint === true) {
        // Every read can be polled: its cost paces the next poll.
        const nextPollMs = credential.observe(`${name} ${canonical(validated.args)}`);
        result._meta = {
          ...result._meta,
          ...(nextPollMs !== undefined ? { nextPollMs } : {}),
          github: credential.points
        };
      }

      return result;
    } catch (error) {
      logger.error('MCP: Tool execution error', {
        tool: name,
        error: error.message
      });

      return {
        content: [{
          type: 'text',
          text: `Error: ${error.message}`
        }],
        isError: true
      };
    }
  });

  /**
   * Handler: list_resources
   * Returns the list of available resources
   */
  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    // Routine operation - no logging needed
    return await listResources();
  });

  /**
   * Handler: read_resource
   * Reads a specific resource
   */
  server.setRequestHandler(ReadResourceRequestSchema, async (request, extra) => {
    const { uri } = request.params;

    logger.info(`MCP: Reading resource: ${uri}`);

    try {
      // App mode: a principal's own token never goes to GitHub, and only the
      // configured organization can read as the workspace App. A person reads
      // with their own grant of the App.
      const person = appMode ? extra?.authInfo?.extra?.person : undefined;
      if (appMode && extra?.authInfo && !person && extra.authInfo.extra?.organization !== appMode.organization) {
        throw new Error(`pro accepts calls only for ${appMode.organization}.`);
      }
      let context = extra;
      if (appMode) {
        const credential = person ? appMode.personCredential({ ...person, token: extra.authInfo.token }) : appMode.credential();
        context = { ...extra, authInfo: { ...extra?.authInfo, token: credential } };
      }
      return await readResource(uri, context);
    } catch (error) {
      logger.error('MCP: Resource read error', {
        uri,
        error: error.message
      });

      throw error;
    }
  });

  return server;
}

/**
 * Start the MCP server with stdio transport
 */
export async function startMCPServer({ appMode } = {}) {
  const server = createMCPServer({ appMode });
  const transport = new StdioServerTransport();

  await server.connect(transport);

  // Handle process termination
  process.on('SIGINT', async () => {
    await server.close();
    process.exit(0);
  });

  process.on('SIGTERM', async () => {
    await server.close();
    process.exit(0);
  });
}
