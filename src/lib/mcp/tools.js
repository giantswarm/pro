/**
 * MCP Tools Implementation
 *
 * Exposes 10 tools for managing Giant Swarm project boards:
 *   - list_issues: Filter and list project items with generic field filters
 *   - get_issue_details: Get full details for a specific item
 *   - update_issue_field: Update a single-select field value
 *   - create_issue_in_project: Create a new issue and add to a board
 *   - add_existing_issue: Add an existing issue to a board
 *   - archive_item: Archive a project item
 *   - close_issue: Close the issue underlying a project item
 *   - reopen_issue: Reopen the issue underlying a project item
 *   - update_issue_labels: Add and/or remove labels on an issue
 *   - list_issue_comments: Fetch comments across multiple board items in one call
 */

import { listItems, getItemByID, resolveItemIssues, resolveBoardItem, updateItemField, clearItemField } from '../items.js';
import { findFieldByName, findMatchingOption, findMatchingIteration } from '../fields.js';
import { graphQLWithAuth } from '../api.js';
import { findMissingLabels, listIssueLabels, addLabelsToIssue, removeLabelFromIssue } from '../rest-api.js';
import {
  resolveBoardId,
  DEFAULT_BOARD,
  BOARDS,
  BOARD_NAMES,
  BOARD_NAMES_TEXT,
  REPO_ID_QUERY,
  CREATE_ISSUE_MUTATION,
  ADD_ITEM_TO_PROJECT_MUTATION,
  ARCHIVE_ITEM_MUTATION,
  ISSUE_NODE_ID_QUERY,
  UPDATE_ITEM_FIELD_MUTATION,
  USER_ID_QUERY,
  CLOSE_ISSUE_MUTATION,
  REOPEN_ISSUE_MUTATION,
  ADD_COMMENT_MUTATION,
  DETAIL_RELATIONS_PAGE
} from '../project.js';
import { logger } from '../logger.js';
import { name as serverName, version, isDevBuild } from '../version.js';
import { subIssueTools, subIssueToolHandlers } from './sub-issues.js';
import { timelineTools, timelineToolHandlers } from './timeline.js';
import { boardTools, boardToolHandlers, findBoardItemByIssue } from './board.js';
import { relationTools, relationToolHandlers } from './relations.js';
import { claimIssueTool, unclaimIssueTool, handleClaimIssue, handleUnclaimIssue } from './claims.js';
import {
  listIssueCommentsForItems,
  MAX_ITEMS_PER_CALL,
  DEFAULT_MAX_PER_ISSUE
} from '../comments.js';
import { READ_ONLY, additiveWrite, destructiveWrite } from './annotations.js';
import { updateRepositoryIssueStatus } from '../github-app/issue-board.js';
import { listIssuesAsApp, getIssueDetailsAsApp } from '../github-app/reads.js';

/**
 * Extract the GitHub token from MCP request extra context.
 * Returns the OAuth token if present, otherwise undefined (falls back to env var in api.js).
 * @param {Object} [extra] - MCP request extra context (contains authInfo for HTTP transport)
 * @returns {string|undefined}
 */
function extractToken(extra) {
  return extra?.authInfo?.token;
}

/**
 * Resolve a single project item ID to its underlying issue ref via the
 * batched resolveItemIssues helper, throwing when the item doesn't resolve.
 * @param {string} itemId - The project item ID
 * @param {string} [token] - Optional per-request GitHub token
 * @returns {Promise<{issueId: string, owner: string, repo: string, number: number, isPrivate: boolean, nameWithOwner: string}>}
 */
async function resolveSingleItemIssue(itemId, token) {
  const refs = await resolveItemIssues([itemId], token);
  const issue = refs.get(itemId);
  if (!issue) {
    throw new Error(`Could not resolve an underlying issue for item '${itemId}'`);
  }
  return issue;
}

// ---------------------------------------------------------------------------
// Tool: list_issues
// ---------------------------------------------------------------------------

/** Items list_issues returns when the call names no `limit`. */
export const DEFAULT_LIST_LIMIT = 50;

export const listIssuesTool = {
  name: 'list_issues',
  annotations: READ_ONLY,
  description: `List and filter issues from a project board (${BOARD_NAMES_TEXT}). Uses generic field filters -- read the board's schema resource first (e.g. roadmap://schema or customer://schema) to discover available fields and valid option values. Field filters go under \`filters\` only (e.g. \`filters: {"Team": "Honey Badger", "Status": "Backlog", "Quarter": "@current"}\`), and \`exclude\` leaves matching items out (e.g. \`exclude: {"Status": "Done"}\`); any other top-level argument that is not listed here is refused with an error naming it. Earlier releases took an unknown top-level string argument as a field filter: a call with \`Team: "X"\` becomes \`filters: {"Team": "X"}\`. Returns at most \`limit\` items (default ${DEFAULT_LIST_LIMIT}; 0 for every matching item, which on a large board takes seconds per hundred items: narrow it with \`closed\` or \`updated\`) as compact entries with \`repo\` (nameWithOwner), \`private\` flag, \`state\` (OPEN/CLOSED), \`createdAt\`/\`updatedAt\` timestamps, \`closedAt\` (only present when the item is closed), and a \`fields\` map of single-select, iteration, date and text values (only non-empty ones; the built-in Title is the entry's \`title\`). The repo URL is always https://github.com/{repo}. Next to \`count\` (items returned), \`hidden\` is the number of matching items left out because their content could not be read (typically issues in private repos the server's GitHub identity cannot access), and \`totalCount\` is GitHub's count of items matching the server-side query (unreadable items, draft issues and pull requests included). \`hidden > 0\` means the result is incomplete. \`truncated: true\` means the limit cut the list with items left: pass \`nextCursor\` as \`cursor\` with the same filters to continue. An issue with open dependencies carries their counts as \`openBlockedBy\` / \`openBlocking\`; when they cannot be read, \`dependencyCountsError\` says why.`,
  inputSchema: {
    type: 'object',
    properties: {
      board: {
        type: 'string',
        enum: BOARD_NAMES,
        description: 'Which board to query. Defaults to "roadmap".'
      },
      limit: {
        type: 'integer',
        minimum: 0,
        description: `Maximum number of items to return. Defaults to ${DEFAULT_LIST_LIMIT}; 0 returns every matching item (slow on a large board). A cut result says so with \`truncated: true\` and \`nextCursor\`.`
      },
      cursor: {
        type: 'string',
        description: 'Continue a cut result: the `nextCursor` of the previous call, with the same filters.'
      },
      repository: {
        type: 'string',
        description: 'Filter by repository. Accepts short name (e.g. "myrepo") which resolves to the board\'s owner ("giantswarm/myrepo" on the roadmap and customer boards), or full "owner/name" format. On the customer board each customer has their own repo (e.g. "giantswarm/<customer-name>"). On the roadmap board the repos are "giantswarm/roadmap" (public) and "giantswarm/giantswarm" (internal).'
      },
      filters: {
        type: 'object',
        description: 'Field filter map: keys are field names (e.g. "Status", "Team", "Quarter", "Target Date"), values what to match. Read the board schema resource first to discover available fields and valid options. Single-select: an option name, comma-separated for OR ("Backlog,Up Next"). Iteration: an iteration title ("Q4/2026") or "@current", "@next", "@previous". Date and number: GitHub comparison syntax (">2026-01-01", "2026-01-01..2026-03-31", "@today", ">1"). Text: the exact text. Fields standing for issue attributes (Assignees, Labels, Repository, Milestone, Parent issue) match like the issue filters. The only place for a field filter: a field name given as a top-level argument is refused.',
        additionalProperties: { type: 'string' }
      },
      exclude: {
        type: 'object',
        description: 'Leave out the items matching any entry: the same keys and values as `filters`, plus the issue filter names repository, assignee, label, milestone, type, parentIssue, updated, created, closed and reason (e.g. {"Status": "Done", "label": "wontfix,duplicate"}).',
        additionalProperties: { type: 'string' }
      },
      emptyFields: {
        type: 'array',
        items: { type: 'string' },
        description: 'Return only items where these fields have no value set. Works for single-select, text, date, number and iteration fields and for Assignees, Labels and Milestone (e.g. ["Team", "Kind"]).'
      },
      nonEmptyFields: {
        type: 'array',
        items: { type: 'string' },
        description: 'Return only items where these fields have a value set: the opposite of emptyFields (e.g. ["Quarter", "Assignees"]).'
      },
      milestone: {
        type: 'string',
        description: 'Filter by milestone title. Comma-separated for OR matching.'
      },
      type: {
        type: 'string',
        description: 'Filter by issue type (e.g. "Bug", "Task"). Comma-separated for OR matching.'
      },
      parentIssue: {
        type: 'string',
        description: 'Return only the sub-issues of this parent issue: its URL or "owner/repo#number".'
      },
      assignee: {
        type: 'string',
        description: 'Filter by assignee GitHub username (e.g. "octocat"). Supports comma-separated values for OR matching (e.g. "octocat,stevecat").'
      },
      label: {
        type: 'string',
        description: 'Filter by label name (e.g. "bug"). Supports comma-separated values for OR matching (e.g. "bug,enhancement").'
      },
      state: {
        type: 'string',
        enum: ['open', 'closed'],
        description: 'Filter by issue state: "open" or "closed".'
      },
      keyword: {
        type: 'string',
        description: 'Free text search matching issue titles and text fields. Matches are based on the beginning of words (e.g. "API" matches "API endpoints" but "PI" does not).'
      },
      updated: {
        type: 'string',
        description: 'Filter by last-updated date using GitHub Projects syntax. Examples: ">@today-7d" (updated in last 7 days), "<@today-30d" (not updated in last 30 days), "@today" (updated today), ">2025-01-01" (updated after a specific date).'
      },
      created: {
        type: 'string',
        description: 'Filter by creation date using GitHub Projects syntax. Examples: ">@today-90d" (created in last 90 days), "<@today-365d" (created more than a year ago), ">2025-01-01" (created after a specific date).'
      },
      closed: {
        type: 'string',
        description: 'Filter by closed date using GitHub Projects syntax. Only applies to closed items. Examples: ">@today-30d" (closed in last 30 days), "@today" (closed today), ">2025-01-01" (closed after a specific date).'
      },
      reason: {
        type: 'string',
        enum: ['completed', 'not planned', 'reopened'],
        description: 'Filter by close reason. Only applies to closed items.'
      }
    }
  }
};

export async function handleListIssues(args, extra) {
  try {
    if (extra?.laneCredential) {
      return await listIssuesAsApp(args, extra.laneCredential);
    }
    const token = extractToken(extra);
    const board = args.board || DEFAULT_BOARD;
    const boardId = resolveBoardId(board);

    const limit = args.limit ?? DEFAULT_LIST_LIMIT;
    if (!Number.isInteger(limit) || limit < 0) {
      return { error: `limit must be a whole number of items (default ${DEFAULT_LIST_LIMIT}; 0 for every matching item), got ${JSON.stringify(args.limit)}.` };
    }
    if (args.cursor !== undefined && (typeof args.cursor !== 'string' || args.cursor.trim() === '')) {
      return { error: `cursor must be the nextCursor string of a previous list_issues call, got ${JSON.stringify(args.cursor)}.` };
    }

    const filters = args.filters || {};

    logger.info('MCP: Listing issues', {
      board, repository: args.repository, filters,
      exclude: args.exclude, emptyFields: args.emptyFields,
      nonEmptyFields: args.nonEmptyFields, assignee: args.assignee,
      label: args.label, state: args.state, keyword: args.keyword,
      milestone: args.milestone, type: args.type, parentIssue: args.parentIssue,
      updated: args.updated, created: args.created, closed: args.closed,
      reason: args.reason, limit, cursor: args.cursor
    });

    const result = await listItems({
      boardId,
      repository: args.repository || null,
      filters,
      exclude: args.exclude || {},
      emptyFields: args.emptyFields || [],
      nonEmptyFields: args.nonEmptyFields || [],
      assignee: args.assignee || null,
      label: args.label || null,
      state: args.state || null,
      keyword: args.keyword || null,
      milestone: args.milestone || null,
      type: args.type || null,
      parentIssue: args.parentIssue || null,
      updated: args.updated || null,
      created: args.created || null,
      closed: args.closed || null,
      reason: args.reason || null,
      limit,
      after: args.cursor || null,
      token
    });

    if (result.status === 'error') {
      return { error: result.error };
    }

    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          count: result.data.length,
          hidden: result.hidden ?? 0,
          ...(typeof result.totalCount === 'number' ? { totalCount: result.totalCount } : {}),
          truncated: result.truncated === true,
          ...(result.truncated === true && result.nextCursor ? { nextCursor: result.nextCursor } : {}),
          ...(result.dependencyCountsError ? { dependencyCountsError: result.dependencyCountsError } : {}),
          issues: result.data
        })
      }]
    };
  } catch (error) {
    logger.error('MCP: Error listing issues', { error: error.message });
    return { error: error.message };
  }
}

// ---------------------------------------------------------------------------
// Tool: get_issue_details
// ---------------------------------------------------------------------------

export const getIssueDetailsTool = {
  name: 'get_issue_details',
  annotations: READ_ONLY,
  description: `Get detailed information about a specific issue, by its board item ID or by the issue's URL (on the board named by \`board\`, default "roadmap"), including repository metadata, title, description, comments, assignees, labels, field values, and its relations: the issues that block it (blockedBy), that it blocks (blocking) and that it relates to (relatesTo), the first ${DETAIL_RELATIONS_PAGE} of each with their state. Relations that cannot be read leave the rest in place and are named in relationsError; a pull request or draft has none. In App mode (docs/app-mode.md) the answer is structured for muster Workflows instead: issue, status, priority, assignee, parent, openBlockedBy, claim, closed and closedByApp.`,
  inputSchema: {
    type: 'object',
    properties: {
      itemId: {
        type: 'string',
        description: 'The ID of the project item to retrieve. Give this or issueUrl.'
      },
      issueUrl: {
        type: 'string',
        description: 'The issue\'s URL, or "owner/repo#number": its item on `board` is read. Give this or itemId.'
      },
      board: {
        type: 'string',
        enum: BOARD_NAMES,
        description: 'The board an issueUrl is looked up on. Defaults to "roadmap".'
      }
    }
  }
};

export async function handleGetIssueDetails(args, extra) {
  try {
    if (!args.itemId === !args.issueUrl) {
      return { error: 'get_issue_details takes either itemId (the board item ID) or issueUrl (the issue\'s URL or owner/repo#number), not both and not neither.' };
    }
    logger.info('MCP: Getting issue details', { itemId: args.itemId, issueUrl: args.issueUrl, board: args.board });
    if (extra?.laneCredential) {
      return await getIssueDetailsAsApp(args, extra.laneCredential);
    }
    const token = extractToken(extra);
    let itemId = args.itemId;
    if (!itemId) {
      const found = await findBoardItemByIssue({ issueUrl: args.issueUrl }, (args.board || DEFAULT_BOARD).toLowerCase(), token);
      if (!found.item) {
        return { error: found.reason };
      }
      itemId = found.item.id;
    }
    const issue = await getItemByID(itemId, token);

    return {
      content: [{
        type: 'text',
        text: JSON.stringify(issue)
      }]
    };
  } catch (error) {
    logger.error('MCP: Error getting issue details', { error: error.message });
    return { error: error.message };
  }
}

// ---------------------------------------------------------------------------
// Tool: update_issue_field
// ---------------------------------------------------------------------------

export const updateIssueFieldTool = {
  name: 'update_issue_field',
  annotations: destructiveWrite(),
  description: 'Update a field value for an issue on a project board. Name the item by itemId, or by issueUrl (the issue\'s URL or owner/repo#N, resolved to its item on the board). Supports single-select fields (Status, Kind, Team, etc.) and iteration fields (Quarter). Also supports date fields (Start Date, Target Date) when a specific date is known. The server resolves field and option names to internal IDs automatically. To clear/unset a field instead of setting it, pass `clear: true` (and omit `value`) -- this works for single-select, iteration, and date fields.',
  inputSchema: {
    type: 'object',
    properties: {
      itemId: {
        type: 'string',
        description: 'The ID of the project item to update. Pass this or issueUrl.'
      },
      issueUrl: {
        type: 'string',
        description: 'The issue (or pull request) whose board item to update, as a URL or owner/repo#N. Pass this or itemId.'
      },
      fieldName: {
        type: 'string',
        description: 'The field name (e.g., Team, Status, Kind, Stage, Impact, Quarter). Read the board schema resource to see available fields.'
      },
      value: {
        type: 'string',
        description: 'The value to set. For single-select/iteration fields: option name with case-insensitive matching (e.g. "Q2 2026"). For date fields: "YYYY-MM-DD" format. Required unless `clear` is true.'
      },
      clear: {
        type: 'boolean',
        description: 'Set to true to clear/unset the field value instead of setting it (e.g. remove an item\'s Quarter). When true, `value` is ignored. Works for single-select, iteration, and date fields.'
      },
      board: {
        type: 'string',
        enum: BOARD_NAMES,
        description: 'Which board the item belongs to. Defaults to "roadmap".'
      }
    },
    required: ['fieldName']
  }
};

/**
 * The project item ID a call names: its itemId, or the board item of its
 * issueUrl. Returns {itemId, onBoard} (onBoard: found on the board itself) or
 * {error} naming what is missing or wrong.
 */
async function resolveItemArg(args, board, boardName, token) {
  const hasItemId = typeof args.itemId === 'string' && args.itemId.trim() !== '';
  const hasIssueUrl = typeof args.issueUrl === 'string' && args.issueUrl.trim() !== '';
  if (hasItemId && hasIssueUrl) {
    return { error: `Pass itemId or issueUrl, not both: they name the same board item.` };
  }
  if (hasItemId) return { itemId: args.itemId };
  if (!hasIssueUrl) {
    return { error: `itemId or issueUrl is required: the project item ID of the issue on ${boardName}, or the issue's URL (owner/repo#N).` };
  }
  const found = await findBoardItemByIssue({ issueUrl: args.issueUrl }, board, token);
  if (!found.item) {
    return { error: `No item for ${args.issueUrl} on ${boardName}: ${found.reason} Add it with add_existing_issue.` };
  }
  return { itemId: found.item.id, onBoard: true };
}

export async function handleUpdateIssueField(args, extra) {
  try {
    const token = extractToken(extra);
    const board = (args.board || DEFAULT_BOARD).toLowerCase();
    if (extra?.laneCredential && BOARDS[board]?.kind === 'issues') {
      return await updateRepositoryIssueStatus(BOARDS[board], args, extra.laneCredential);
    }
    const boardId = resolveBoardId(board);
    const boardName = `the ${board} board (#${BOARDS[board].number})`;
    logger.info('MCP: Updating issue field', { ...args, board });

    if (typeof args.fieldName !== 'string' || args.fieldName.trim() === '') {
      return { error: `fieldName is required: the name of a field on ${boardName} (e.g. Status). Read the board schema resource for the fields.` };
    }

    const resolved = await resolveItemArg(args, board, boardName, token);
    if (resolved.error) return { error: resolved.error };
    const { itemId, onBoard } = resolved;

    const field = await findFieldByName(args.fieldName, boardId, token);
    if (!field) {
      return {
        error: `Field '${args.fieldName}' not on ${boardName}. Only single-select, iteration, and date fields can be updated.`
      };
    }

    // The item is resolved by its project item ID before any write, so a
    // wrong or misplaced ID is named instead of failing inside the mutation.
    if (!onBoard) await resolveBoardItem(itemId, board, token);

    // Clear path -- clearProjectV2ItemFieldValue takes only the field ID and
    // works uniformly across single-select, iteration, and date fields, so it
    // short-circuits before the per-type value resolution below.
    if (args.clear === true) {
      await clearItemField(itemId, field.id, boardId, token);
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            success: true,
            itemId: itemId,
            field: args.fieldName,
            cleared: true
          })
        }]
      };
    }

    if (typeof args.value !== 'string' || args.value.trim() === '') {
      return {
        error: `A value is required to update field '${args.fieldName}'. Pass a value, or set clear: true to unset the field.`
      };
    }

    let value;
    let resolvedName;

    if (field.__typename === 'ProjectV2SingleSelectField') {
      const option = findMatchingOption(field.options, args.value);
      if (!option) {
        return {
          error: `Value '${args.value}' not found in ${args.fieldName} options. Available: ${(field.options || []).map(o => o.name).join(', ')}`
        };
      }
      value = { singleSelectOptionId: option.id };
      resolvedName = option.name;

    } else if (field.__typename === 'ProjectV2IterationField') {
      const iteration = findMatchingIteration(field, args.value);
      if (!iteration) {
        const available = (field.configuration?.iterations || []).map(i => i.title);
        return {
          error: `Value '${args.value}' not found in ${args.fieldName} iterations. Available: ${available.join(', ')}`
        };
      }
      value = { iterationId: iteration.id };
      resolvedName = iteration.title;

    } else if (field.dataType === 'DATE') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(args.value)) {
        return {
          error: `Invalid date format '${args.value}' for field '${args.fieldName}'. Expected YYYY-MM-DD (e.g. "2026-06-30").`
        };
      }
      value = { date: args.value };
      resolvedName = args.value;

    } else {
      return {
        error: `Field '${args.fieldName}' has unsupported type '${field.__typename}' for updates.`
      };
    }

    await updateItemField(itemId, field.id, value, boardId, token);

    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          success: true,
          itemId: itemId,
          field: args.fieldName,
          value: resolvedName
        })
      }]
    };
  } catch (error) {
    logger.error('MCP: Error updating issue field', { error: error.message });
    return { error: error.message };
  }
}

// ---------------------------------------------------------------------------
// Tool: create_issue_in_project
// ---------------------------------------------------------------------------

export const createIssueInProjectTool = {
  name: 'create_issue_in_project',
  annotations: additiveWrite(),
  description: 'Create a new GitHub Issue in a specified repository and add it to a project board. Supports optional initial status, assignees, and labels. For public repos, only create sanitized, non-customer-specific content. If applying labels fails after the issue has already been created and added to the board, the issue is NOT rolled back -- the response reports success with a `warning` explaining that labels were not applied. If GitHub refuses the creation (the person or the GitHub App of the token lacks issues:write on the repository), the error names the repository and the missing permission and no issue is created.',
  inputSchema: {
    type: 'object',
    properties: {
      repository: {
        type: 'string',
        description: 'Repository name (e.g., "my-app") of the board\'s owner (the giantswarm org on the roadmap and customer boards), or full "owner/name" format. Use giantswarm/roadmap for public-safe issues and giantswarm/giantswarm for internal/customer-specific issues.'
      },
      title: {
        type: 'string',
        description: 'The title of the issue'
      },
      body: {
        type: 'string',
        description: 'The markdown body content of the issue'
      },
      assignees: {
        type: 'array',
        description: 'Optional GitHub usernames to assign to the new issue',
        items: { type: 'string' }
      },
      labels: {
        type: 'array',
        description: 'Optional label names to apply to the new issue. Every label must already exist in the repository -- non-existent labels cause the request to fail (with no issue created) rather than being auto-created.',
        items: { type: 'string' }
      },
      confirmPublicSafe: {
        type: 'boolean',
        description: 'Required when repository resolves to giantswarm/roadmap. Must be true to confirm the title/body are sanitized and safe for public visibility.'
      },
      initialStatus: {
        type: 'string',
        description: 'The status to set after adding to the board (e.g., "Todo")'
      },
      board: {
        type: 'string',
        enum: BOARD_NAMES,
        description: 'Which board to add the issue to. Defaults to "roadmap".'
      }
    },
    required: ['repository', 'title']
  }
};

/**
 * Whether a GitHub API error is a permission refusal: GraphQL reports it as a
 * FORBIDDEN error ("Resource not accessible by integration" for a GitHub App
 * user token where the person or the App lacks the permission), REST as 403.
 * @param {Error} error
 * @returns {boolean}
 */
export function isPermissionRefusal(error) {
  return error?.status === 403 ||
    (Array.isArray(error?.errors) && error.errors.some(e => e?.type === 'FORBIDDEN')) ||
    /Resource not accessible by integration/i.test(error?.message || '');
}

/**
 * The error returned when GitHub refuses to create an issue in a repository.
 * @param {string} owner
 * @param {string} repo
 * @returns {string}
 */
export function issueCreationRefusedMessage(owner, repo) {
  return `No issue was created: GitHub refused to create an issue in ${owner}/${repo} because the token lacks the issues:write permission there. ` +
    'A GitHub App user token writes only where the person may write and the App is installed: ' +
    `ask for write access to ${owner}/${repo}, or create the issue elsewhere and use add_existing_issue.`;
}

export async function handleCreateIssueInProject(args, extra) {
  try {
    const token = extractToken(extra);
    const board = (args.board || DEFAULT_BOARD).toLowerCase();
    const boardId = resolveBoardId(board);
    logger.info('MCP: Creating issue in project', { repository: args.repository, title: args.title, board });

    // Parse repository into owner/name
    let owner, repo;
    if (args.repository.includes('/')) {
      [owner, repo] = args.repository.split('/');
    } else {
      owner = BOARDS[board].owner;
      repo = args.repository;
    }

    if (owner.toLowerCase() === 'giantswarm' && repo.toLowerCase() === 'roadmap' && args.confirmPublicSafe !== true) {
      return {
        error: 'Creating issues in giantswarm/roadmap requires confirmPublicSafe=true to reduce accidental disclosure of internal or customer-specific information.'
      };
    }

    const labels = Array.isArray(args.labels)
      ? args.labels.map(l => String(l || '').trim()).filter(l => l !== '')
      : [];

    // Get repository node ID. Checked before label validation so a typo'd
    // repository name yields "Repository not found" rather than a
    // confusing label error.
    const repoResult = await graphQLWithAuth(REPO_ID_QUERY, { owner, repo }, token);
    if (!repoResult?.repository?.id) {
      return { error: `Repository '${owner}/${repo}' not found` };
    }
    const repositoryId = repoResult.repository.id;

    // Validate labels BEFORE creating the issue so a bad label name never
    // leaves an orphan issue behind.
    if (labels.length > 0) {
      const missing = await findMissingLabels(owner, repo, labels, token);
      if (missing.length > 0) {
        return {
          error: `Label(s) not found in ${owner}/${repo}: ${missing.join(', ')}. Create the label first or fix the name -- labels are not auto-created.`
        };
      }
    }

    const assigneeLogins = Array.isArray(args.assignees)
      ? args.assignees
          .map(login => String(login || '').trim())
          .filter(login => login !== '')
      : [];

    const assigneeIds = [];
    for (const login of assigneeLogins) {
      const userResult = await graphQLWithAuth(USER_ID_QUERY, { login }, token);
      if (!userResult?.user?.id) {
        return { error: `Assignee '${login}' not found` };
      }
      assigneeIds.push(userResult.user.id);
    }

    // Create the issue
    let createResult;
    try {
      createResult = await graphQLWithAuth(CREATE_ISSUE_MUTATION, {
        repositoryId,
        title: args.title,
        body: args.body || '',
        assigneeIds: assigneeIds.length > 0 ? assigneeIds : undefined
      }, token);
    } catch (error) {
      if (isPermissionRefusal(error)) {
        logger.error('MCP: Issue creation refused', { repository: `${owner}/${repo}`, error: error.message });
        return { error: issueCreationRefusedMessage(owner, repo) };
      }
      throw error;
    }

    const issue = createResult.createIssue.issue;

    // Add the issue to the project board
    const addResult = await graphQLWithAuth(ADD_ITEM_TO_PROJECT_MUTATION, {
      projectId: boardId,
      contentId: issue.id
    }, token);

    const projectItemId = addResult.addProjectV2ItemById.item.id;

    // Apply labels (already validated above to exist in the repository).
    // The issue and its board membership are already committed at this point,
    // so a failure here is best-effort: log it and surface a warning rather
    // than failing the whole call, since a caller retrying on failure would
    // otherwise create a duplicate issue.
    let labelWarning;
    let labelsApplied = false;
    if (labels.length > 0) {
      try {
        await addLabelsToIssue(owner, repo, issue.number, labels, token);
        labelsApplied = true;
      } catch (error) {
        logger.error('MCP: Failed to apply labels after issue creation', {
          issueUrl: issue.url, labels, error: error.message
        });
        labelWarning = `Issue was created and added to the board, but applying labels failed: ${error.message}`;
      }
    }

    // Set initial status if provided
    if (args.initialStatus) {
      const statusField = await findFieldByName('status', boardId, token);
      if (statusField) {
        const statusOption = findMatchingOption(statusField.options, args.initialStatus);
        if (statusOption) {
          await graphQLWithAuth(UPDATE_ITEM_FIELD_MUTATION, {
            projectId: boardId,
            itemId: projectItemId,
            fieldId: statusField.id,
            value: { singleSelectOptionId: statusOption.id }
          }, token);
        }
      }
    }

    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          success: true,
          issueUrl: issue.url,
          issueNumber: issue.number,
          projectItemId,
          labels: labelsApplied ? labels : undefined,
          warning: labelWarning
        })
      }]
    };
  } catch (error) {
    logger.error('MCP: Error creating issue in project', { error: error.message });
    return { error: error.message };
  }
}

// ---------------------------------------------------------------------------
// Tool: add_existing_issue
// ---------------------------------------------------------------------------

export const addExistingIssueTool = {
  name: 'add_existing_issue',
  annotations: additiveWrite({ idempotent: true }),
  description: 'Add an existing GitHub issue to a project board. At least one of issueUrl or issueNodeId must be provided.',
  inputSchema: {
    type: 'object',
    properties: {
      issueUrl: {
        type: 'string',
        description: 'Full URL of the issue (e.g., "https://github.com/giantswarm/roadmap/issues/123")'
      },
      issueNodeId: {
        type: 'string',
        description: 'The global node ID of the issue (starts with "I_")'
      },
      board: {
        type: 'string',
        enum: BOARD_NAMES,
        description: 'Which board to add the issue to. Defaults to "roadmap".'
      }
    }
  }
};

export async function handleAddExistingIssue(args, extra) {
  try {
    const token = extractToken(extra);
    const board = args.board || DEFAULT_BOARD;
    const boardId = resolveBoardId(board);
    logger.info('MCP: Adding existing issue to project', { ...args, board });

    let contentId = args.issueNodeId;

    // If URL is provided, resolve it to a node ID
    if (!contentId && args.issueUrl) {
      const urlMatch = args.issueUrl.match(/github\.com\/([^/]+)\/([^/]+)\/issues\/(\d+)/);
      if (!urlMatch) {
        return { error: `Could not parse issue URL: ${args.issueUrl}` };
      }
      const [, owner, repo, numberStr] = urlMatch;
      const result = await graphQLWithAuth(ISSUE_NODE_ID_QUERY, {
        owner,
        repo,
        number: parseInt(numberStr, 10)
      }, token);

      if (!result?.repository?.issue?.id) {
        return { error: `Issue not found: ${args.issueUrl}` };
      }
      contentId = result.repository.issue.id;
    }

    if (!contentId) {
      return { error: 'Either issueUrl or issueNodeId is required' };
    }

    const addResult = await graphQLWithAuth(ADD_ITEM_TO_PROJECT_MUTATION, {
      projectId: boardId,
      contentId
    }, token);

    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          success: true,
          projectItemId: addResult.addProjectV2ItemById.item.id
        })
      }]
    };
  } catch (error) {
    logger.error('MCP: Error adding existing issue', { error: error.message });
    return { error: error.message };
  }
}

// ---------------------------------------------------------------------------
// Tool: archive_item
// ---------------------------------------------------------------------------

export const archiveItemTool = {
  name: 'archive_item',
  annotations: destructiveWrite(),
  description: 'Archive a project item, removing it from the active board view without deleting the underlying issue.',
  inputSchema: {
    type: 'object',
    properties: {
      itemId: {
        type: 'string',
        description: 'The project item ID to archive'
      },
      board: {
        type: 'string',
        enum: BOARD_NAMES,
        description: 'Which board the item belongs to. Defaults to "roadmap".'
      }
    },
    required: ['itemId']
  }
};

export async function handleArchiveItem(args, extra) {
  try {
    const token = extractToken(extra);
    const board = args.board || DEFAULT_BOARD;
    const boardId = resolveBoardId(board);
    logger.info('MCP: Archiving item', { itemId: args.itemId, board });

    await resolveBoardItem(args.itemId, board, token);

    await graphQLWithAuth(ARCHIVE_ITEM_MUTATION, {
      projectId: boardId,
      itemId: args.itemId
    }, token);

    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          success: true,
          itemId: args.itemId,
          archived: true
        })
      }]
    };
  } catch (error) {
    logger.error('MCP: Error archiving item', { error: error.message });
    return { error: error.message };
  }
}

// ---------------------------------------------------------------------------
// Tool: close_issue
// ---------------------------------------------------------------------------

export const closeIssueTool = {
  name: 'close_issue',
  // Not idempotent: a repeated call with `comment` posts the comment again.
  annotations: destructiveWrite({ idempotent: false }),
  description: 'Close the GitHub issue underlying a single project board item. Board-independent (queries by item ID). Optionally posts a comment before closing. Operates on exactly one item per call -- there is no bulk close. Comments on issues in public repos require confirmPublicSafe=true. This does not change the board\'s Status field -- unless the board has GitHub\'s built-in "item closed -> set Status" workflow enabled, pair this call with update_issue_field if the board Status should reflect the closure.',
  inputSchema: {
    type: 'object',
    properties: {
      itemId: {
        type: 'string',
        description: 'The project item ID whose underlying issue should be closed'
      },
      stateReason: {
        type: 'string',
        enum: ['completed', 'not_planned'],
        description: 'Why the issue is being closed. Defaults to "completed".'
      },
      comment: {
        type: 'string',
        description: 'Optional comment to post on the issue before closing it'
      },
      confirmPublicSafe: {
        type: 'boolean',
        description: 'Required when comment is provided and the underlying issue is in a public repository. Must be true to confirm the comment is sanitized and safe for public visibility.'
      }
    },
    required: ['itemId']
  }
};

export async function handleCloseIssue(args, extra) {
  try {
    const token = extractToken(extra);
    logger.info('MCP: Closing issue', { itemId: args.itemId, stateReason: args.stateReason });

    // Validate stateReason before any network calls -- an invalid value must not
    // have side effects (e.g. posting a comment) before the error is returned.
    let stateReason;
    if (!args.stateReason) {
      stateReason = 'COMPLETED';
    } else if (args.stateReason === 'completed') {
      stateReason = 'COMPLETED';
    } else if (args.stateReason === 'not_planned') {
      stateReason = 'NOT_PLANNED';
    } else {
      return { error: `Invalid stateReason '${args.stateReason}'. Must be "completed" or "not_planned".` };
    }

    const issue = await resolveSingleItemIssue(args.itemId, token);

    if (args.comment) {
      if (issue.isPrivate === false && args.confirmPublicSafe !== true) {
        return {
          error: `Posting a comment to ${issue.nameWithOwner} (public) requires confirmPublicSafe=true to reduce accidental disclosure of internal or customer-specific information.`
        };
      }
      await graphQLWithAuth(ADD_COMMENT_MUTATION, { subjectId: issue.issueId, body: args.comment }, token);
    }

    const result = await graphQLWithAuth(CLOSE_ISSUE_MUTATION, { issueId: issue.issueId, stateReason }, token);
    const closed = result.closeIssue.issue;

    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          success: true,
          itemId: args.itemId,
          issueUrl: closed.url,
          state: closed.state,
          stateReason: closed.stateReason,
          commentPosted: Boolean(args.comment)
        })
      }]
    };
  } catch (error) {
    logger.error('MCP: Error closing issue', { error: error.message });
    return { error: error.message };
  }
}

// ---------------------------------------------------------------------------
// Tool: reopen_issue
// ---------------------------------------------------------------------------

export const reopenIssueTool = {
  name: 'reopen_issue',
  // Not idempotent: a repeated call with `comment` posts the comment again.
  annotations: destructiveWrite({ idempotent: false }),
  description: 'Reopen the GitHub issue underlying a single project board item. Board-independent (queries by item ID). Optionally posts a comment before reopening. Operates on exactly one item per call -- there is no bulk reopen. Comments on issues in public repos require confirmPublicSafe=true. This does not change the board\'s Status field -- unless the board has GitHub\'s built-in "item closed -> set Status" workflow enabled, pair this call with update_issue_field if the board Status should reflect the reopening.',
  inputSchema: {
    type: 'object',
    properties: {
      itemId: {
        type: 'string',
        description: 'The project item ID whose underlying issue should be reopened'
      },
      comment: {
        type: 'string',
        description: 'Optional comment to post on the issue before reopening it'
      },
      confirmPublicSafe: {
        type: 'boolean',
        description: 'Required when comment is provided and the underlying issue is in a public repository. Must be true to confirm the comment is sanitized and safe for public visibility.'
      }
    },
    required: ['itemId']
  }
};

export async function handleReopenIssue(args, extra) {
  try {
    const token = extractToken(extra);
    logger.info('MCP: Reopening issue', { itemId: args.itemId });

    const issue = await resolveSingleItemIssue(args.itemId, token);

    if (args.comment) {
      if (issue.isPrivate === false && args.confirmPublicSafe !== true) {
        return {
          error: `Posting a comment to ${issue.nameWithOwner} (public) requires confirmPublicSafe=true to reduce accidental disclosure of internal or customer-specific information.`
        };
      }
      await graphQLWithAuth(ADD_COMMENT_MUTATION, { subjectId: issue.issueId, body: args.comment }, token);
    }

    const result = await graphQLWithAuth(REOPEN_ISSUE_MUTATION, { issueId: issue.issueId }, token);
    const reopened = result.reopenIssue.issue;

    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          success: true,
          itemId: args.itemId,
          issueUrl: reopened.url,
          state: reopened.state,
          commentPosted: Boolean(args.comment)
        })
      }]
    };
  } catch (error) {
    logger.error('MCP: Error reopening issue', { error: error.message });
    return { error: error.message };
  }
}

// ---------------------------------------------------------------------------
// Tool: update_issue_labels
// ---------------------------------------------------------------------------

export const updateIssueLabelsTool = {
  name: 'update_issue_labels',
  annotations: destructiveWrite(),
  description: 'Add and/or remove labels on the issue underlying a project board item. At least one of addLabels or removeLabels must be provided. Labels being added must already exist in the repository -- non-existent labels are rejected with an error listing them, rather than being auto-created.',
  inputSchema: {
    type: 'object',
    properties: {
      itemId: {
        type: 'string',
        description: 'The ID of the project item whose underlying issue should be updated'
      },
      addLabels: {
        type: 'array',
        description: 'Label names to add to the issue. Must already exist in the repository.',
        items: { type: 'string' }
      },
      removeLabels: {
        type: 'array',
        description: 'Label names to remove from the issue.',
        items: { type: 'string' }
      }
    },
    required: ['itemId']
  }
};

export async function handleUpdateIssueLabels(args, extra) {
  try {
    const addLabels = Array.isArray(args.addLabels)
      ? args.addLabels.map(l => String(l || '').trim()).filter(l => l !== '')
      : [];
    const removeLabels = Array.isArray(args.removeLabels)
      ? args.removeLabels.map(l => String(l || '').trim()).filter(l => l !== '')
      : [];

    if (addLabels.length === 0 && removeLabels.length === 0) {
      return { error: 'At least one of addLabels or removeLabels must be provided.' };
    }

    const token = extractToken(extra);
    logger.info('MCP: Updating issue labels', { itemId: args.itemId, addLabels, removeLabels });

    const issue = (await resolveItemIssues([args.itemId], token)).get(args.itemId);
    if (!issue) {
      return { error: `Could not resolve the underlying issue for item '${args.itemId}'.` };
    }
    const { owner, repo, number: issueNumber } = issue;

    // Snapshot of labels currently on the issue, used below to report which
    // requested removals actually changed anything (removeLabelFromIssue
    // swallows a 404 whether the label was never applied or never existed,
    // so this is the only way to distinguish an effective removal from a
    // no-op).
    const issueLabels = await listIssueLabels(owner, repo, issueNumber, token);
    const currentLabels = new Set(issueLabels.map(l => l.toLowerCase()));

    // Validate additions exist in the repo BEFORE mutating anything -- GitHub's
    // add-labels endpoint would otherwise silently create missing labels.
    if (addLabels.length > 0) {
      const missing = await findMissingLabels(owner, repo, addLabels, token);
      if (missing.length > 0) {
        return {
          error: `Label(s) not found in ${owner}/${repo}: ${missing.join(', ')}. Create the label first or fix the name -- labels are not auto-created.`
        };
      }
    }

    if (addLabels.length > 0) {
      await addLabelsToIssue(owner, repo, issueNumber, addLabels, token);
    }

    // Only report additions that actually changed something -- labels already
    // present pre-call are a no-op, mirroring how `removed` below is computed.
    const added = addLabels.filter(name => !currentLabels.has(name.toLowerCase()));

    const removed = [];
    for (const name of removeLabels) {
      await removeLabelFromIssue(owner, repo, issueNumber, name, token);
      if (currentLabels.has(name.toLowerCase())) {
        removed.push(name);
      }
    }

    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          success: true,
          itemId: args.itemId,
          repository: `${owner}/${repo}`,
          issueNumber,
          added,
          removed
        })
      }]
    };
  } catch (error) {
    logger.error('MCP: Error updating issue labels', { error: error.message });
    return { error: error.message };
  }
}

// ---------------------------------------------------------------------------
// Tool: list_issue_comments
// ---------------------------------------------------------------------------

export const listIssueCommentsTool = {
  name: 'list_issue_comments',
  annotations: READ_ONLY,
  description: `Fetch comments for multiple board items in a single call. Board-independent (queries by item ID). Resolves each item to its underlying GitHub issue and returns the comment author, timestamps, and body for each. Bounded response: max ${MAX_ITEMS_PER_CALL} itemIds per call, and only the newest ${DEFAULT_MAX_PER_ISSUE} comments per issue by default (override with maxPerIssue); long comment bodies are truncated with an explicit truncation indicator. Each comment includes \`createdAt\`, plus \`updatedAt\` when it differs from \`createdAt\` (i.e. the comment was edited). Ordering differs by mode: without \`since\`, the newest comments by creation time are kept; with \`since\`, the newest comments by last-updated time are kept (so a recently-edited older comment survives ahead of an untouched newer one, and its \`updatedAt\` shows why). The response's \`itemCount\` counts result items (including error entries), not comments.`,
  inputSchema: {
    type: 'object',
    properties: {
      itemIds: {
        type: 'array',
        items: { type: 'string' },
        description: `The project item IDs to fetch comments for. Max ${MAX_ITEMS_PER_CALL} per call.`
      },
      since: {
        type: 'string',
        description: 'Only return comments created/updated at or after this ISO 8601 timestamp (e.g. "2026-06-01T00:00:00Z"). Changes which comments are kept when maxPerIssue trims the results -- see the tool description.'
      },
      maxPerIssue: {
        type: 'number',
        description: `Maximum number of comments to return per issue, keeping the newest ones. Defaults to ${DEFAULT_MAX_PER_ISSUE}.`
      }
    },
    required: ['itemIds']
  }
};

export async function handleListIssueComments(args, extra) {
  try {
    const token = extractToken(extra);
    const itemIds = args.itemIds;

    logger.info('MCP: Listing issue comments', {
      itemCount: Array.isArray(itemIds) ? itemIds.length : 0,
      since: args.since,
      maxPerIssue: args.maxPerIssue
    });

    const results = await listIssueCommentsForItems({
      itemIds,
      since: args.since || null,
      maxPerIssue: args.maxPerIssue,
      token
    });

    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          itemCount: results.length,
          items: results
        })
      }]
    };
  } catch (error) {
    logger.error('MCP: Error listing issue comments', { error: error.message });
    return { error: error.message };
  }
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Tool: get_server_version
// ---------------------------------------------------------------------------

export const getServerVersionTool = {
  name: 'get_server_version',
  annotations: READ_ONLY,
  description: 'The running pro server\'s name and version: the release tag it was built from (as in the MCP serverInfo), and isDevBuild: true for a checkout that runs no release.',
  inputSchema: { type: 'object', properties: {} }
};

export async function handleGetServerVersion() {
  return { content: [{ type: 'text', text: JSON.stringify({ name: serverName, version, isDevBuild }) }] };
}

export const tools = [
  listIssuesTool,
  getIssueDetailsTool,
  updateIssueFieldTool,
  createIssueInProjectTool,
  addExistingIssueTool,
  archiveItemTool,
  closeIssueTool,
  reopenIssueTool,
  updateIssueLabelsTool,
  listIssueCommentsTool,
  claimIssueTool,
  unclaimIssueTool,
  getServerVersionTool,
  ...subIssueTools,
  ...timelineTools,
  ...boardTools,
  ...relationTools
];

export const toolHandlers = {
  list_issues: handleListIssues,
  get_issue_details: handleGetIssueDetails,
  update_issue_field: handleUpdateIssueField,
  create_issue_in_project: handleCreateIssueInProject,
  add_existing_issue: handleAddExistingIssue,
  archive_item: handleArchiveItem,
  close_issue: handleCloseIssue,
  reopen_issue: handleReopenIssue,
  update_issue_labels: handleUpdateIssueLabels,
  list_issue_comments: handleListIssueComments,
  claim_issue: handleClaimIssue,
  unclaim_issue: handleUnclaimIssue,
  get_server_version: handleGetServerVersion,
  ...subIssueToolHandlers,
  ...timelineToolHandlers,
  ...boardToolHandlers,
  ...relationToolHandlers
};
