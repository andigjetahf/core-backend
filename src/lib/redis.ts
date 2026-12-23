import { randomBytes, randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { config } from '../config';

const KEY_PREFIX = 'core:';
const RELEASE_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
end
return 0
`;

const SLIDING_RATE_LIMIT_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local maxCount = tonumber(ARGV[3])
local member = ARGV[4]
redis.call("zremrangebyscore", key, "-inf", now - windowMs)
local count = redis.call("zcard", key)
if count >= maxCount then
  redis.call("pexpire", key, windowMs)
  return {0, count}
end
redis.call("zadd", key, now, member)
redis.call("pexpire", key, windowMs)
return {1, count + 1}
`;

export interface DistributedLockHandle {
  acquired: boolean;
  mode: 'redis' | 'memory';
  release: () => Promise<void>;
}

const localLocks = new Map<string, { token: string; expiresAt: number }>();
const localRateLimits = new Map<string, number[]>();
const localCooldowns = new Map<string, number>();
const localEventBuckets = new Map<string, { expiresAt: number; members: Map<string, number> }>();

let redisClient: Redis | null = null;
let lastErrorLogAt = 0;

function logRedisErrorThrottled(err: unknown): void {
  const now = Date.now();
  if (now - lastErrorLogAt < 30_000) return;
  lastErrorLogAt = now;
  const msg = err instanceof Error ? err.message : String(err);
  console.warn(`[Redis:core] Unavailable (${msg}) — falling back to in-memory store.`);
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of localLocks.entries()) {
    if (v.expiresAt <= now) localLocks.delete(k);
  }
  for (const [k, exp] of localCooldowns.entries()) {
    if (exp <= now) localCooldowns.delete(k);
  }
  for (const [k, list] of localRateLimits.entries()) {
    const kept = list.filter((ts) => now - ts < 10 * 60_000);
    if (kept.length === 0) localRateLimits.delete(k);
    else if (kept.length !== list.length) localRateLimits.set(k, kept);
  }
  for (const [k, entry] of localEventBuckets.entries()) {
    if (entry.expiresAt <= now) {
      localEventBuckets.delete(k);
      continue;
    }
    for (const [m, ts] of entry.members.entries()) {
      if (ts < now - 24 * 60 * 60_000) entry.members.delete(m);
    }
    if (entry.members.size === 0) localEventBuckets.delete(k);
  }
}, 60_000).unref();

export function getRedisClient(): Redis | null {
  if (!config.redisUrl || config.nodeEnv === 'test') {
    return null;
  }
  if (!redisClient) {
    redisClient = new Redis(config.redisUrl, {
      connectTimeout: 2500,
      commandTimeout: 1500,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      enableReadyCheck: true,
      retryStrategy: (times: number) => Math.min(times * 500, 10_000),
    });
    redisClient.on('ready', () => {
      console.log('[Redis:core] Connected to CT 130 Redis Broker.');
    });
    redisClient.on('error', logRedisErrorThrottled);
  }
  return redisClient;
}

function getReadyRedis(): Redis | null {
  const client = getRedisClient();
  return client && client.status === 'ready' ? client : null;
}

function acquireMemoryLock(fullKey: string, token: string, ttlMs: number): DistributedLockHandle {
  const now = Date.now();
  const existing = localLocks.get(fullKey);
  if (existing && existing.expiresAt > now) {
    return {
      acquired: false,
      mode: 'memory',
      release: async () => {},
    };
  }
  localLocks.set(fullKey, { token, expiresAt: now + ttlMs });
  return {
    acquired: true,
    mode: 'memory',
    release: async () => {
      const cur = localLocks.get(fullKey);
      if (cur && cur.token === token) {
        localLocks.delete(fullKey);
      }
    },
  };
}

export async function acquireDistributedLock(
  lockName: string,
  ttlMs: number
): Promise<DistributedLockHandle> {
  const fullKey = `${KEY_PREFIX}lock:${lockName}`;
  const token = randomUUID();
  const safeTtl = Math.max(500, Math.floor(ttlMs));
  const redis = getReadyRedis();

  if (redis) {
    try {
      const res = await redis.set(fullKey, token, 'PX', safeTtl, 'NX');
      if (res !== 'OK') {
        return {
          acquired: false,
          mode: 'redis',
          release: async () => {},
        };
      }
      return {
        acquired: true,
        mode: 'redis',
        release: async () => {
          const cur = getReadyRedis();
          if (cur) {
            await cur.eval(RELEASE_LOCK_LUA, 1, fullKey, token).catch(() => null);
          }
          const mem = localLocks.get(fullKey);
          if (mem && mem.token === token) localLocks.delete(fullKey);
        },
      };
    } catch (err) {
      logRedisErrorThrottled(err);
    }
  }

  return acquireMemoryLock(fullKey, token, safeTtl);
}

export async function consumeSlidingRateLimit(
  bucket: string,
  windowMs: number,
  maxCount: number
): Promise<{ allowed: boolean; count: number }> {
  const fullKey = `${KEY_PREFIX}rl:${bucket}`;
  const now = Date.now();
  const redis = getReadyRedis();

  if (redis) {
    try {
      const member = `${now}-${randomBytes(4).toString('hex')}`;
      const raw = (await redis.eval(
        SLIDING_RATE_LIMIT_LUA,
        1,
        fullKey,
        String(now),
        String(windowMs),
        String(maxCount),
        member
      )) as [number, number];
      return {
        allowed: Number(raw?.[0]) === 1,
        count: Number(raw?.[1]) || 0,
      };
    } catch (err) {
      logRedisErrorThrottled(err);
    }
  }

  const prev = localRateLimits.get(fullKey) || [];
  const recent = prev.filter((ts) => now - ts < windowMs);
  if (recent.length >= maxCount) {
    localRateLimits.set(fullKey, recent);
    return { allowed: false, count: recent.length };
  }
  recent.push(now);
  localRateLimits.set(fullKey, recent);
  return { allowed: true, count: recent.length };
}

export async function tryAcquireCooldown(key: string, ttlMs: number): Promise<boolean> {
  const fullKey = `${KEY_PREFIX}cd:${key}`;
  const safeTtl = Math.max(100, Math.floor(ttlMs));
  const redis = getReadyRedis();

  if (redis) {
    try {
      const res = await redis.set(fullKey, '1', 'PX', safeTtl, 'NX');
      return res === 'OK';
    } catch (err) {
      logRedisErrorThrottled(err);
    }
  }

  const now = Date.now();
  const expiresAt = localCooldowns.get(fullKey) || 0;
  if (now < expiresAt) {
    return false;
  }
  localCooldowns.set(fullKey, now + safeTtl);
  return true;
}

/**
 * Records an occurrence inside a time window and returns total count (unique by memberId if supplied).
 */
export async function recordSlidingEvent(
  bucket: string,
  windowMs: number,
  memberId?: string
): Promise<number> {
  const fullKey = `${KEY_PREFIX}ev:${bucket}`;
  const safeWindow = Math.max(1000, Math.floor(windowMs));
  const now = Date.now();
  const member = memberId ? String(memberId) : `${now}-${randomBytes(4).toString('hex')}`;
  const redis = getReadyRedis();

  if (redis) {
    try {
      const results = await redis
        .multi()
        .zremrangebyscore(fullKey, '-inf', now - safeWindow)
        .zadd(fullKey, now, member)
        .zcard(fullKey)
        .pexpire(fullKey, safeWindow)
        .exec();
      const cardVal = Number(results?.[2]?.[1]);
      if (Number.isFinite(cardVal)) {
        return cardVal;
      }
    } catch (err) {
      logRedisErrorThrottled(err);
    }
  }

  let entry = localEventBuckets.get(fullKey);
  if (!entry) {
    entry = { expiresAt: now + safeWindow, members: new Map() };
    localEventBuckets.set(fullKey, entry);
  }
  const cutoff = now - safeWindow;
  for (const [m, ts] of entry.members.entries()) {
    if (ts < cutoff) entry.members.delete(m);
  }
  entry.members.set(member, now);
  entry.expiresAt = now + safeWindow;
  return entry.members.size;
}

/**
 * Returns the active occurrence count inside a time window without mutating state.
 */
export async function getSlidingEventCount(bucket: string, windowMs: number): Promise<number> {
  const fullKey = `${KEY_PREFIX}ev:${bucket}`;
  const safeWindow = Math.max(1000, Math.floor(windowMs));
  const now = Date.now();
  const redis = getReadyRedis();

  if (redis) {
    try {
      const results = await redis
        .multi()
        .zremrangebyscore(fullKey, '-inf', now - safeWindow)
        .zcard(fullKey)
        .exec();
      const cardVal = Number(results?.[1]?.[1]);
      if (Number.isFinite(cardVal)) return cardVal;
    } catch (err) {
      logRedisErrorThrottled(err);
    }
  }

  const entry = localEventBuckets.get(fullKey);
  if (!entry) return 0;
  const cutoff = now - safeWindow;
  for (const [m, ts] of entry.members.entries()) {
    if (ts < cutoff) entry.members.delete(m);
  }
  if (entry.members.size === 0) {
    localEventBuckets.delete(fullKey);
    return 0;
  }
  return entry.members.size;
}

export async function clearSlidingEvents(bucket: string): Promise<void> {
  const fullKey = `${KEY_PREFIX}ev:${bucket}`;
  localEventBuckets.delete(fullKey);
  const redis = getReadyRedis();
  if (redis) {
    try {
      await redis.del(fullKey);
    } catch (err) {
      logRedisErrorThrottled(err);
    }
  }
}

export async function disconnectRedis(): Promise<void> {
  if (!redisClient) return;
  const client = redisClient;
  redisClient = null;
  try {
    await client.quit();
  } catch {
    client.disconnect();
  }
}
