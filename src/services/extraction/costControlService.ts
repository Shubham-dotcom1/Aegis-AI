import { supabase } from '../../config/supabase';
import { getRedisClient, isRedisEnabled, redisIncrementWithTtl } from '../../config/redis';
import { getGeminiRatelimiter, getUpstashRedis } from '../../lib/redis';

export interface GeminiCostConfig {
  enabled: boolean;
  freeTierMode: boolean;
  allowSensitiveDocuments: boolean;
  modelFast: string;
  modelExtract: string;
  dailyMaxRequests: number;
  monthlyMaxRequests: number;
  maxConcurrentGeminiJobs: number;
}

let inFlightGeminiCount = 0;

export const getGeminiCostConfig = (): GeminiCostConfig => {
  const parsePosInt = (raw: string | undefined, fallback: number): number => {
    const num = Number(raw);
    return Number.isFinite(num) && num >= 0 ? Math.floor(num) : fallback;
  };

  return {
    enabled: String(process.env.GEMINI_ENABLED ?? 'true').toLowerCase() === 'true',
    freeTierMode: String(process.env.GEMINI_FREE_TIER_MODE ?? 'true').toLowerCase() === 'true',
    allowSensitiveDocuments:
      String(process.env.GEMINI_ALLOW_SENSITIVE_DOCUMENTS ?? 'true').toLowerCase() === 'true',
    modelFast: (process.env.GEMINI_MODEL_FAST || 'gemini-3.5-flash-lite').trim(),
    modelExtract: (process.env.GEMINI_MODEL_EXTRACT || 'gemini-3.5-flash').trim(),
    // Safe free-tier defaults when unset; customize via env after verifying provider quotas
    dailyMaxRequests: parsePosInt(process.env.GEMINI_DAILY_MAX_REQUESTS, 200),
    monthlyMaxRequests: parsePosInt(process.env.GEMINI_MONTHLY_MAX_REQUESTS, 3000),
    maxConcurrentGeminiJobs: Math.max(1, parsePosInt(process.env.MAX_CONCURRENT_GEMINI_JOBS, 1)),
  };
};

export interface GeminiPermitResult {
  allowed: boolean;
  reason?: string;
}

const getPeriodKeys = () => {
  const now = new Date();
  const daily = now.toISOString().slice(0, 10); // YYYY-MM-DD
  const monthly = now.toISOString().slice(0, 7); // YYYY-MM
  return { daily, monthly };
};

export const checkGeminiPermit = async (params: {
  orgId: string;
  containsSensitiveInvoiceData?: boolean;
}): Promise<GeminiPermitResult> => {
  const cfg = getGeminiCostConfig();

  if (!cfg.enabled) {
    return { allowed: false, reason: 'GEMINI_ENABLED=false' };
  }

  if (!process.env.GEMINI_API_KEY) {
    return { allowed: false, reason: 'GEMINI_API_KEY is missing' };
  }

  if (cfg.freeTierMode && params.containsSensitiveInvoiceData && !cfg.allowSensitiveDocuments) {
    return {
      allowed: false,
      reason: 'Sensitive customer document blocked from free-tier Gemini (GEMINI_ALLOW_SENSITIVE_DOCUMENTS=false)',
    };
  }

  if (inFlightGeminiCount >= cfg.maxConcurrentGeminiJobs) {
    return { allowed: false, reason: 'Gemini concurrency cap reached' };
  }

  const { daily, monthly } = getPeriodKeys();

  // Official @upstash/ratelimit sliding-window protection per org when Upstash REST env is configured
  const geminiLimiter = getGeminiRatelimiter();
  if (geminiLimiter) {
    try {
      const rl = await geminiLimiter.limit(`org:${params.orgId}`);
      if (!rl.success) {
        return { allowed: false, reason: 'Gemini per-minute sliding-window rate limit reached (Upstash)' };
      }
    } catch {
      // Non-fatal fallback
    }
  }

  // Fast Redis daily/monthly cap check when Upstash REST or ioredis is enabled
  if (isRedisEnabled()) {
    try {
      const upstash = getUpstashRedis();
      let dailyVal = 0;
      let monthlyVal = 0;
      if (upstash) {
        const [rDaily, rMonthly] = await upstash.mget<number[]>(
          `gemini:daily:${daily}`,
          `gemini:monthly:${monthly}`
        );
        dailyVal = Number(rDaily || 0);
        monthlyVal = Number(rMonthly || 0);
      } else {
        const client = getRedisClient();
        if (client) {
          const [rDaily, rMonthly] = await client.mget(
            `gemini:daily:${daily}`,
            `gemini:monthly:${monthly}`
          );
          dailyVal = Number(rDaily || 0);
          monthlyVal = Number(rMonthly || 0);
        }
      }
      if (cfg.dailyMaxRequests > 0 && dailyVal >= cfg.dailyMaxRequests) {
        return { allowed: false, reason: `Daily Gemini cap (${cfg.dailyMaxRequests}) reached` };
      }
      if (cfg.monthlyMaxRequests > 0 && monthlyVal >= cfg.monthlyMaxRequests) {
        return { allowed: false, reason: `Monthly Gemini cap (${cfg.monthlyMaxRequests}) reached` };
      }
    } catch {
      // Fall back to Postgres counters
    }
  }

  try {
    const { data: counters } = await supabase
      .from('ai_usage_counters')
      .select('period_type, request_count')
      .eq('scope_key', 'global')
      .in('period_key', [daily, monthly]);

    const dailyCount =
      counters?.find((c) => c.period_type === 'daily')?.request_count || 0;
    const monthlyCount =
      counters?.find((c) => c.period_type === 'monthly')?.request_count || 0;

    if (cfg.dailyMaxRequests > 0 && dailyCount >= cfg.dailyMaxRequests) {
      return { allowed: false, reason: `Daily Gemini cap (${cfg.dailyMaxRequests}) reached` };
    }
    if (cfg.monthlyMaxRequests > 0 && monthlyCount >= cfg.monthlyMaxRequests) {
      return { allowed: false, reason: `Monthly Gemini cap (${cfg.monthlyMaxRequests}) reached` };
    }
  } catch {
    // Allow execution if optional counter table hasn't been migrated yet
  }

  return { allowed: true };
};

export const trackGeminiSlotStart = (): (() => void) => {
  inFlightGeminiCount += 1;
  let released = false;
  return () => {
    if (!released) {
      released = true;
      inFlightGeminiCount = Math.max(0, inFlightGeminiCount - 1);
    }
  };
};

export const recordGeminiUsage = async (orgId: string, estimatedTokens = 0): Promise<void> => {
  const { daily, monthly } = getPeriodKeys();

  if (isRedisEnabled()) {
    await Promise.all([
      redisIncrementWithTtl(`gemini:daily:${daily}`, 86400 * 2),
      redisIncrementWithTtl(`gemini:monthly:${monthly}`, 86400 * 35),
    ]);
  }

  const scopes = [
    { scopeKey: 'global', periodType: 'daily', periodKey: daily },
    { scopeKey: 'global', periodType: 'monthly', periodKey: monthly },
    { scopeKey: orgId, periodType: 'daily', periodKey: daily },
  ];

  for (const s of scopes) {
    try {
      const { data: existing } = await supabase
        .from('ai_usage_counters')
        .select('id, request_count, estimated_tokens')
        .eq('scope_key', s.scopeKey)
        .eq('period_type', s.periodType)
        .eq('period_key', s.periodKey)
        .maybeSingle();

      if (existing) {
        await supabase
          .from('ai_usage_counters')
          .update({
            request_count: (existing.request_count || 0) + 1,
            estimated_tokens: Number(existing.estimated_tokens || 0) + estimatedTokens,
            updated_at: new Date().toISOString(),
          })
          .eq('id', existing.id);
      } else {
        await supabase.from('ai_usage_counters').insert([
          {
            scope_key: s.scopeKey,
            period_type: s.periodType,
            period_key: s.periodKey,
            request_count: 1,
            estimated_tokens: estimatedTokens,
          },
        ]);
      }
    } catch {
      // Non-fatal if counter table isn't created yet
    }
  }
};
