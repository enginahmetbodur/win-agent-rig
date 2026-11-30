// Per-turn seat tokens for the team bus.
//
// A token is minted in memory for one seat turn, handed to the child process
// (mcp.json + RIG_BUS_TOKEN) and revoked when the turn ends. Only the sha256
// hash is kept, so a heap dump or a log of the map never shows a usable token.
// Nothing is persisted: every token rotates on restart.
import crypto from 'node:crypto';

const TOKEN_PREFIX = 'rst_';
const TOKEN_PATTERN = /^rst_[0-9a-f]{64}$/;

/** @type {Map<string, { teamId: string, seatId: string, projectId: string }>} */
const tokensByHash = new Map();

function hashToken(token) {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export function issueSeatToken({ teamId, seatId, projectId } = {}) {
  if (!teamId || !seatId) throw new Error('issueSeatToken requires teamId and seatId');
  const token = TOKEN_PREFIX + crypto.randomBytes(32).toString('hex');
  tokensByHash.set(hashToken(token), {
    teamId: String(teamId),
    seatId: String(seatId),
    projectId: String(projectId || '')
  });
  return token;
}

export function resolveSeatToken(token) {
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) return null;
  const entry = tokensByHash.get(hashToken(token));
  return entry ? { ...entry } : null;
}

export function revokeSeatToken(token) {
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) return false;
  return tokensByHash.delete(hashToken(token));
}

export function revokeSeatTokens({ seatId, teamId } = {}) {
  if (!seatId && !teamId) return 0;
  let removed = 0;
  for (const [hash, entry] of tokensByHash) {
    if ((seatId && entry.seatId === String(seatId)) || (teamId && entry.teamId === String(teamId))) {
      tokensByHash.delete(hash);
      removed += 1;
    }
  }
  return removed;
}
