import crypto from "crypto";
import { redisClient } from "../config/redisClient.js"; // <- adjust path

// ============================================================
// SINGLE SOURCE OF TRUTH for refresh-token lifetime.
// Cookie maxAge, Redis entry expiry and key expiry all derive from this.
// (The JWT's own `expiresIn` in user.getRefreshToken() must also be "7d".)
// ============================================================
export const REFRESH_TOKEN_TTL_DAYS = 7;
export const REFRESH_TOKEN_TTL_MS =
  REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000;

// Cap concurrent sessions per user so a user (or a load test that never
// logs out) can't grow the set forever. Oldest sessions are evicted first.
const MAX_SESSIONS_PER_USER = Number(process.env.MAX_SESSIONS_PER_USER || 20);

// Data model: one sorted set per user
//   key    = rt:user:<userId>
//   member = sha256(refreshToken)        (raw tokens are never stored)
//   score  = absolute expiry time in epoch ms (per-token 7-day expiry)
const userKey = (userId) => `rt:user:${String(userId)}`;
const hashToken = (token) =>
  crypto.createHash("sha256").update(String(token)).digest("hex");

export class SessionStoreUnavailableError extends Error {
  constructor(cause) {
    super("Session store unavailable");
    this.name = "SessionStoreUnavailableError";
    this.cause = cause;
  }
}

async function run(fn) {
  try {
    return await fn();
  } catch (err) {
    console.error("Refresh token store error:", err.message);
    throw new SessionStoreUnavailableError(err);
  }
}

// Shared Lua tail: trim set, cap size, align key expiry with newest token.
const TRIM_AND_EXPIRE = `
  local size = redis.call('ZCARD', KEYS[1])
  local max = tonumber(MAXS)
  if size > max then
    redis.call('ZREMRANGEBYRANK', KEYS[1], 0, size - max - 1)
  end
  local last = redis.call('ZRANGE', KEYS[1], -1, -1, 'WITHSCORES')
  if last[2] then
    redis.call('PEXPIREAT', KEYS[1], last[2])
  end
`;

// ARGV: 1=member 2=expiresAtMs 3=nowMs 4=maxSessions
const ADD_SCRIPT = `
  local MAXS = ARGV[4]
  redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[3])
  redis.call('ZADD', KEYS[1], ARGV[2], ARGV[1])
  ${TRIM_AND_EXPIRE}
  return 1
`;

// ARGV: 1=oldMember 2=newMember 3=newExpiresAtMs 4=nowMs 5=maxSessions
// Atomic check-and-swap: two concurrent refreshes with the same token can
// never both succeed.
const ROTATE_SCRIPT = `
  local MAXS = ARGV[5]
  local score = redis.call('ZSCORE', KEYS[1], ARGV[1])
  if not score then return 0 end
  redis.call('ZREM', KEYS[1], ARGV[1])
  if tonumber(score) <= tonumber(ARGV[4]) then return 0 end
  redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[4])
  redis.call('ZADD', KEYS[1], ARGV[3], ARGV[2])
  ${TRIM_AND_EXPIRE}
  return 1
`;

/** Store a newly issued refresh token (login / signup). */
export const saveRefreshToken = (userId, token) =>
  run(async () => {
    const now = Date.now();
    await redisClient.eval(ADD_SCRIPT, {
      keys: [userKey(userId)],
      arguments: [
        hashToken(token),
        String(now + REFRESH_TOKEN_TTL_MS),
        String(now),
        String(MAX_SESSIONS_PER_USER),
      ],
    });
  });

/** Cheap read-only check (no DB, no write). */
export const isRefreshTokenActive = (userId, token) =>
  run(async () => {
    const score = await redisClient.zScore(userKey(userId), hashToken(token));
    return score !== null && score !== undefined && Number(score) > Date.now();
  });

/** Atomically replace oldToken with newToken. Returns true on success. */
export const rotateRefreshToken = (userId, oldToken, newToken) =>
  run(async () => {
    const now = Date.now();
    const result = await redisClient.eval(ROTATE_SCRIPT, {
      keys: [userKey(userId)],
      arguments: [
        hashToken(oldToken),
        hashToken(newToken),
        String(now + REFRESH_TOKEN_TTL_MS),
        String(now),
        String(MAX_SESSIONS_PER_USER),
      ],
    });
    return Number(result) === 1;
  });

/** Revoke a single session (logout). */
export const revokeRefreshToken = (userId, token) =>
  run(async () => {
    await redisClient.zRem(userKey(userId), hashToken(token));
  });

/** Revoke every session of a user (logout all). Returns number of sessions removed. */
export const revokeAllRefreshTokens = (userId) =>
  run(async () => {
    const key = userKey(userId);
    const count = await redisClient.zCard(key);
    await redisClient.del(key);
    return count;
  });

export const countActiveSessions = (userId) =>
  run(async () => {
    return await redisClient.zCount(userKey(userId), `(${Date.now()}`, "+inf");
  });
