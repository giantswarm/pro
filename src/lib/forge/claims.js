/**
 * Claims: which installation executes an issue (docs/app-mode.md#claims).
 *
 * A claim is a marker comment that a GitHub App writes on the issue:
 *
 *   <!-- forge-claim {"installation":178098596,"organization":"bumblebee","runner":"r1","host":"h1","key":"…"} -->
 *
 * The comment may hold text for people around the marker. Only a comment an
 * App wrote counts: a person's comment that copies a marker is ignored.
 * When several claims stand, the one with the lowest comment ID wins.
 * Writing and withdrawing claims (claim_issue, unclaim_issue) come later;
 * this module reads them.
 */

const MARKER = /<!--\s*forge-claim\s+(\{[\s\S]*?\})\s*-->/;

/**
 * The marker of one comment, or null when the comment holds none or no App
 * wrote it.
 * @param {Object} comment - A REST issue comment
 * @returns {Object|null}
 */
export function parseClaimMarker(comment) {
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

/**
 * The winning claim among an issue's comments.
 * @param {Object[]} comments - The issue's REST comments, any order
 * @param {{id: number, bot: string}} app - This organization's App
 * @returns {Object|null} null, or the claim: `ours` is true when this
 *   organization's App wrote it
 */
export function claimOf(comments, app) {
  const claims = comments
    .map(comment => ({ comment, marker: parseClaimMarker(comment) }))
    .filter(({ comment, marker }) => marker && Number.isSafeInteger(comment.id))
    .sort((a, b) => a.comment.id - b.comment.id);
  if (claims.length === 0) return null;
  const { comment, marker } = claims[0];
  const ours = comment.performed_via_github_app?.id !== undefined
    ? comment.performed_via_github_app.id === app.id
    : comment.user.login === app.bot;
  return {
    ours,
    installation: Number(marker.installation),
    organization: marker.organization,
    runner: typeof marker.runner === 'string' ? marker.runner : '',
    host: typeof marker.host === 'string' ? marker.host : '',
    by: comment.user.login,
    commentId: comment.id,
    commentUrl: comment.html_url ?? '',
    createdAt: comment.created_at ?? null,
    claims: claims.length
  };
}
