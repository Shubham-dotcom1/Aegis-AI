import Redis from 'ioredis';
import { getUpstashRedis, hasUpstashEnv } from '../lib/redis';

let redisClient: Redis | null = null;
let lastWarnAt = 0;

export const isRedisEnabled = (): boolean =>
  hasUpstashEnv() ||
  (String(process.env.REDIS_ENABLED ?? 'false').toLowerCase() === 'true' &&
    Boolean((process.env.REDIS_URL || '').trim()));

const warnThrottled = (msg: string) => {
  const now = Date.now();
  if (now - lastWarnAt > 30000) {
    lastWarnAt = now;
    console.warn(`[Redis] ${msg}`);
  }
};

export const getRedisClient = (): Redis | null => {
  if (!isRedisEnabled()) return null;
  if (redisClient) return redisClient;

  const url = (process.env.REDIS_URL || '').trim();
  const useTls = url.startsWith('rediss://');

  redisClient = new Redis(url, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    connectTimeout: 2500,
    enableReadyCheck: true,
    retryStrategy: (times) => (times > 2 ? null : Math.min(times * 250, 1000)),
    tls: useTls ? { rejectUnauthorized: true } : undefined,
  });

  redisClient.on('error', (err) => {
    warnThrottled(err?.message || 'Connection error; degrading safely to PostgreSQL.');
  });

  return redisClient;
};

export const redisGetJson = async <T = any>(key: string): Promise<T | null> => {
  const upstash = getUpstashRedis();
  if (upstash) {
    try {
      const val = await upstash.get<T>(key);
      return val ?? null;
    } catch {
      // Fall back safely
    }
  }
  const client = getRedisClient();
  if (!client) return null;
  try {
    const raw = await client.get(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
};

export const redisSetJson = async (key: string, value: unknown, ttlSeconds = 604800): Promise<void> => {
  const ttl = Math.max(30, ttlSeconds);
  const upstash = getUpstashRedis();
  if (upstash) {
    try {
      await upstash.set(key, value, { ex: ttl });
      return;
    } catch {
      // Non-fatal
    }
  }
  const client = getRedisClient();
  if (!client) return;
  try {
    await client.set(key, JSON.stringify(value), 'EX', ttl);
  } catch {
    // Non-fatal: PostgreSQL remains source of truth
  }
};

export const redisAcquireLock = async (key: string, ttlSeconds = 60): Promise<boolean> => {
  const ttl = Math.max(5, ttlSeconds);
  const upstash = getUpstashRedis();
  if (upstash) {
    try {
      const res = await upstash.set(key, '1', { ex: ttl, nx: true });
      return res === 'OK';
    } catch {
      return true;
    }
  }
  const client = getRedisClient();
  if (!client) return true; // Without Redis, rely on Postgres UNIQUE constraints & in-process dedup
  try {
    const res = await client.set(key, '1', 'EX', ttl, 'NX');
    return res === 'OK';
  } catch {
    return true;
  }
};

export const redisReleaseLock = async (key: string): Promise<void> => {
  const upstash = getUpstashRedis();
  if (upstash) {
    try {
      await upstash.del(key);
      return;
    } catch {
      // Auto-expires via TTL
    }
  }
  const client = getRedisClient();
  if (!client) return;
  try {
    await client.del(key);
  } catch {
    // Auto-expires via TTL
  }
};

export const redisIncrementWithTtl = async (key: string, ttlSeconds: number): Promise<number | null> => {
  const upstash = getUpstashRedis();
  if (upstash) {
    try {
      const count = await upstash.incr(key);
      if (count === 1) {
        await upstash.expire(key, ttlSeconds);
      }
      return count;
    } catch {
      return null;
    }
  }
  const client = getRedisClient();
  if (!client) return null;
  try {
    const count = await client.incr(key);
    if (count === 1) {
      await client.expire(key, ttlSeconds);
    }
    return count;
  } catch {
    return null;
  }
};

export const closeRedisClient = async (): Promise<void> => {
  if (redisClient) {
    try {
      await redisClient.quit();
    } catch {
      redisClient.disconnect();
    } finally {
      redisClient = null;
    }
  }
};
