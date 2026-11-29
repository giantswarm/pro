import { getOctokit, parseIssueRef } from '../rest-api.js';
import { claimOf } from '../github-app/claims.js';
import { readIssueComments } from '../github-app/reads.js';
import { additiveWrite, destructiveWrite } from './annotations.js';

const issueUrl = { type: 'string', description: 'A GitHub issue URL or owner/repo#number.' };

export const claimIssueTool = {
  name: 'claim_issue',
  description: 'Claim an issue as the workspace GitHub App. Returns {won, claim}. The lowest App claim comment ID wins.',
  annotations: additiveWrite({ idempotent: true }),
  inputSchema: {
    type: 'object',
    properties: {
      issueUrl,
      runner: { type: 'string', description: 'Runner to record in the claim.' },
      host: { type: 'string', description: 'Host to record in the claim.' }
    },
    required: ['issueUrl']
  }
};

export const unclaimIssueTool = {
  name: 'unclaim_issue',
  description: 'Withdraw every claim the workspace GitHub App wrote on an issue. Returns {removed, claim} with the remaining winner or null.',
  annotations: destructiveWrite(),
  inputSchema: { type: 'object', properties: { issueUrl }, required: ['issueUrl'] }
};

async function claimContext(issueUrl, credential) {
  if (!credential) throw new Error('Claims are written by the workspace GitHub App; App mode only.');
  const issue = parseIssueRef(issueUrl);
  const { app, organization } = credential.appMode;
  const installation = await app.installation(issue.owner);
  if (!installation) throw new Error(`The workspace GitHub App is not installed on ${issue.owner}.`);
  return {
    issue, organization, installation, app: await app.app(),
    client: getOctokit(credential),
    readComments: () => readIssueComments(credential, issue)
  };
}

function answer(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
}

async function deleteComment({ issue: { owner, repo }, client }, id) {
  try {
    await client.rest.issues.deleteComment({ owner, repo, comment_id: id });
    return true;
  } catch (error) {
    if (error.status === 404) return false; // A concurrent withdrawal already removed it.
    throw error;
  }
}

export async function handleClaimIssue({ issueUrl, runner, host }, extra) {
  const ctx = await claimContext(issueUrl, extra?.laneCredential);
  const existing = claimOf(await ctx.readComments(), ctx.app);
  if (existing) return answer({ won: existing.ours, claim: existing });

  // Escape '>' in JSON so a runner or host containing '-->' stays inside the marker.
  const marker = JSON.stringify({ installation: ctx.installation.id, organization: ctx.organization, runner, host }).replaceAll('>', '\\u003e');
  const body = `Claimed by ${ctx.organization}'s workspace.\n\n<!-- pro-claim ${marker} -->`;
  const { data: posted } = await ctx.client.rest.issues.createComment({ ...ctx.issue, body });
  // A list read right after the write may not hold the new comment yet; it stands all the same.
  const reread = await ctx.readComments();
  const comments = reread.some(comment => comment.id === posted.id) ? reread : [...reread, posted];
  let claim = claimOf(comments, ctx.app);
  if (claim?.commentId !== posted.id) {
    await deleteComment(ctx, posted.id);
    claim = claimOf(comments.filter(comment => comment.id !== posted.id), ctx.app);
  }
  return answer({ won: claim?.ours ?? false, claim });
}

export async function handleUnclaimIssue({ issueUrl }, extra) {
  const ctx = await claimContext(issueUrl, extra?.laneCredential);
  const comments = await ctx.readComments();
  const ours = comments.filter(comment => claimOf([comment], ctx.app)?.ours);
  let removed = 0;
  for (const comment of ours) {
    if (await deleteComment(ctx, comment.id)) removed++;
  }
  // Read again for claims posted meanwhile; a lagging read may still list the withdrawn ones.
  const withdrawn = new Set(ours.map(comment => comment.id));
  const remaining = ours.length ? (await ctx.readComments()).filter(comment => !withdrawn.has(comment.id)) : comments;
  return answer({ removed, claim: claimOf(remaining, ctx.app) });
}
