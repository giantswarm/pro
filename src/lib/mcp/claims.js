import { setTimeout as sleep } from 'node:timers/promises';
import { getOctokit, parseIssueRef } from '../rest-api.js';
import { claimsOf, winningClaim } from '../github-app/claims.js';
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
  if (credential.person) {
    // A marker written with a person's grant is the person's comment, which
    // never counts as a claim: only the App's installation writes claims.
    throw new Error(`Claims are written by the workspace GitHub App for its organization's principals: ${credential.person.login}'s call acts with their own grant of the App, and a marker it wrote would not count as a claim.`);
  }
  const issue = parseIssueRef(issueUrl);
  const { app, organization, config } = credential.appMode;
  const installation = await app.installation(issue.owner);
  if (!installation) throw new Error(`The workspace GitHub App is not installed on ${issue.owner}.`);
  const identity = await app.app();
  return {
    issue, organization, installation,
    client: getOctokit(credential),
    readClaims: async () => claimsOf(await readIssueComments(credential, issue), identity, config.claimAppSlugs)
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
    throw new Error(`Could not delete claim comment ${id}. Retry the tool. ${error.message}`, { cause: error });
  }
}

async function postClaim(ctx, runner, host) {
  // Escape '>' in JSON so a runner or host containing '-->' stays inside the marker.
  const marker = JSON.stringify({ installation: ctx.installation.id, organization: ctx.organization, runner, host }).replaceAll('>', '\\u003e');
  const body = `Claimed by ${ctx.organization}'s workspace.\n\n<!-- pro-claim ${marker} -->`;
  const { data: posted } = await ctx.client.rest.issues.createComment({ ...ctx.issue, body });
  return posted.id;
}

async function confirmClaim(ctx, postedId, signal) {
  try {
    for (const delay of [0, 100, 250]) {
      if (delay) await sleep(delay, undefined, { signal });
      const claims = await ctx.readClaims();
      if (claims.some(claim => claim.commentId === postedId && claim.ours)) return claims;
    }
  } catch (error) {
    throw new Error(`Could not confirm claim comment ${postedId}. Retry claim_issue. ${error.message}`, { cause: error });
  }
  throw new Error(`Claim comment ${postedId} is not visible yet. Retry claim_issue.`);
}

export async function handleClaimIssue({ issueUrl, runner, host }, extra) {
  const ctx = await claimContext(issueUrl, extra?.laneCredential);
  let claims = await ctx.readClaims();
  let postedId;
  if (!claims.length) {
    postedId = await postClaim(ctx, runner, host);
    claims = await confirmClaim(ctx, postedId, extra?.signal);
  }

  const winner = winningClaim(claims);
  for (const claim of claims.slice(1)) {
    // An earlier claim from this App wins too. Only withdraw this call's redundant post.
    const withdraw = winner.ours ? claim.commentId === postedId : claim.ours;
    if (withdraw) {
      await deleteComment(ctx, claim.commentId);
      winner.claims--;
    }
  }
  return answer({ won: winner.ours, claim: winner });
}

export async function handleUnclaimIssue({ issueUrl }, extra) {
  const ctx = await claimContext(issueUrl, extra?.laneCredential);
  const claims = await ctx.readClaims();
  const withdrawn = new Set();
  let removed = 0;
  for (const claim of claims.filter(claim => claim.ours)) {
    if (await deleteComment(ctx, claim.commentId)) removed++;
    withdrawn.add(claim.commentId);
  }
  // Read again for claims posted meanwhile. A lagging list may still include withdrawn IDs.
  const remaining = withdrawn.size ? (await ctx.readClaims()).filter(claim => !withdrawn.has(claim.commentId)) : claims;
  return answer({ removed, claim: winningClaim(remaining) });
}
