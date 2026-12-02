import { Redis } from '@upstash/redis';
import { Ratelimit } from '@upstash/ratelimit';

const hasUpstashEnv = (): boolean =>
  Boolean(
    (process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || '').trim() &&
      (process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || '').trim()
  );

let cachedRedis: Redis | null = null;
let cachedGeminiLimiter: Ratelimit | null = null;
let cachedApiLimiter: Ratelimit | null = null;
const ephemeralCache = new Map<string, number>();

/**
 * Lazily initializes the official @upstash/redis HTTP/REST client via UPSTASH_REDIS_REST_URL
 * and UPSTASH_REDIS_REST_TOKEN when configured, returning null otherwise so Postgres fallback continues safely.
 */
export const getUpstashRedis = (): Redis | null => {
  if (!hasUpstashEnv()) return null;
  if (!cachedRedis) {
    cachedRedis = Redis.fromEnv();
  }
  return cachedRedis;
};

/**
 * Direct singleton export for standard Upstash usage when UPSTASH_REDIS_REST_URL/TOKEN are set.
 */
export const redis: Redis | null = getUpstashRedis();

export const getGeminiRatelimiter = (): Ratelimit | null => {
  const client = getUpstashRedis();
  if (!client) return null;
  if (!cachedGeminiLimiter) {
    const perMinuteLimit = Math.max(1, Number(process.env.GEMINI_RPM_LIMIT || '15'));
    cachedGeminiLimiter = new Ratelimit({
      redis: client,
      limiter: Ratelimit.slidingWindow(perMinuteLimit, '60 s'),
      prefix: 'aegis:ratelimit:gemini',
      ephemeralCache,
      analytics: false,
    });
  }
  return cachedGeminiLimiter;
};

export const getUploadRatelimiter = (): Ratelimit | null => {
  const client = getUpstashRedis();
  if (!client) return null;
  if (!cachedApiLimiter) {
    const perMinuteLimit = Math.max(5, Number(process.env.UPLOAD_RPM_LIMIT || '60'));
    cachedApiLimiter = new Ratelimit({
      redis: client,
      limiter: Ratelimit.slidingWindow(perMinuteLimit, '60 s'),
      prefix: 'aegis:ratelimit:upload',
      ephemeralCache,
      analytics: false,
    });
  }
  return cachedApiLimiter;
};

export { hasUpstashEnv };
