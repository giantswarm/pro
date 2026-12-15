/**
 * Claims: which installation executes an issue (docs/app-mode.md#claims).
 *
 * A claim is a marker comment that a GitHub App writes on the issue:
 *
 *   <!-- pro-claim {"installation":12345678,"organization":"org-a","runner":"r1","host":"h1"} -->
 *
 * The workspace App's markers always count. Foreign markers must be from
 * GitHub App bots other than GitHub Actions and match any configured slug list.
 * A person's marker never counts, also when written through the App: only an
 * App's installation can claim, and pro writes claims for principals only.
 * The lowest comment ID wins. After posting, claim_issue waits for its own
 * marker in the listing before deciding. Before reporting a loss, it deletes
 * its visible claims, including leftovers. unclaim_issue withdraws every
 * claim written by the workspace App.
 */

const MARKER = /<!--\s*pro-claim\s+(\{[\s\S]*?\})\s*-->/;

/**
 * Parse the marker payload of a bot comment. claimFrom checks the author's
 * App identity before accepting it.
 * @param {Object} comment - A REST issue comment
 * @returns {Object|null}
 */
function parseClaimMarker(comment) {
  if (comment?.user?.type !== 'Bot' || typeof comment.body !== 'string') return null;
  const match = MARKER.exec(comment.body);
  if (!match) return null;
  let marker;
  try {
    marker = JSON.parse(match[1]);
  } catch {
    return null;
  }
  if (!marker || typeof marker !== 'object' || !Number.isSafeInteger(Number(marker.installation)) ||
      typeof marker.organization !== 'string' || !marker.organization) {
    return null;
  }
  return marker;
}

function claimFrom(comment, app, appSlugs) {
  const marker = parseClaimMarker(comment);
  if (!marker || !Number.isSafeInteger(comment.id)) return null;

  const author = comment.performed_via_github_app;
  const login = comment.user.login?.toLowerCase();
  const ours = author?.id !== undefined ? author.id === app.id : login === app.bot.toLowerCase();
  if (!ours) {
    const botSlug = login?.endsWith('[bot]') ? login.slice(0, -5) : undefined;
    const slug = author?.slug?.toLowerCase() ?? botSlug;
    if ((!author && !botSlug) || login === 'github-actions[bot]' || slug === 'github-actions') return null;
    if (appSlugs && !appSlugs.includes(slug)) return null;
  }
  return {
    ours,
    installation: Number(marker.installation),
    organization: marker.organization,
    runner: typeof marker.runner === 'string' ? marker.runner : '',
    host: typeof marker.host === 'string' ? marker.host : '',
    by: comment.user.login,
    commentId: comment.id,
    commentUrl: comment.html_url ?? '',
    createdAt: comment.created_at ?? null
  };
}

/** All accepted claims in winner order, regardless of the order of the comments. */
export function claimsOf(comments, app, appSlugs) {
  return comments.map(comment => claimFrom(comment, app, appSlugs))
    .filter(Boolean)
    .sort((a, b) => a.commentId - b.commentId);
}

export function winningClaim(claims) {
  return claims.length ? { ...claims[0], claims: claims.length } : null;
}

/** The winning claim among an issue's REST comments. */
export function claimOf(comments, app, appSlugs) {
  return winningClaim(claimsOf(comments, app, appSlugs));
}
