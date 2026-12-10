import { isRedisEnabled, redisGetJson, redisIncrementWithTtl, redisSetJson } from '../config/redis';
import { getPermissionsForRole } from '../middleware/rbac';
import { sha256Hex } from '../services/extraction/hashService';

export type DataScope = 'ws' | 'doc';

const localVersionFallback = new Map<string, number>();

export const isAiResponseCacheEnabled = (): boolean =>
  String(process.env.AI_RESPONSE_CACHE_ENABLED ?? 'true').toLowerCase() !== 'false';

export const getRagCacheTtlSeconds = (): number =>
  Math.max(60, Number(process.env.AI_RAG_CACHE_TTL_SECONDS || '900')); // 15m default

export const getAiResponseCacheTtlSeconds = (): number =>
  Math.max(30, Number(process.env.AI_RESPONSE_CACHE_TTL_SECONDS || '300')); // 5m default

const versionKey = (orgId: string, scope: DataScope): string => `aegis:ai:ver:${scope}:${orgId}`;

/**
 * Returns the monotonic tenant data epoch for workspace (`ws`) or document (`doc`) data.
 * Used inside cache keys for O(1) invalidation when invoices or documents mutate.
 */
export const getOrgDataVersion = async (orgId: string, scope: DataScope): Promise<number> => {
  const key = versionKey(orgId, scope);
  const local = localVersionFallback.get(key) ?? 1;
  if (!isRedisEnabled()) return local;

  const remote = await redisGetJson<number>(key);
  if (typeof remote === 'number' && remote >= 1) {
    localVersionFallback.set(key, Math.max(local, remote));
    return Math.max(local, remote);
  }
  return local;
};

/**
 * Bumps the tenant data epoch in Redis + local memory so stale cached results miss immediately.
 */
export const bumpOrgDataVersion = async (orgId: string, scope: DataScope): Promise<number> => {
  const key = versionKey(orgId, scope);
  const nextLocal = (localVersionFallback.get(key) ?? 1) + 1;
  localVersionFallback.set(key, nextLocal);

  if (isRedisEnabled()) {
    const incremented = await redisIncrementWithTtl(key, 60 * 60 * 24 * 30);
    if (typeof incremented === 'number' && incremented >= 1) {
      const resolved = Math.max(nextLocal, incremented);
      localVersionFallback.set(key, resolved);
      return resolved;
    }
  }
  return nextLocal;
};

/**
 * Normalizes a role's sorted permission fingerprint so cache keys never mix permission levels.
 */
export const buildPermissionFingerprint = (role: string | undefined): string => {
  const perms = getPermissionsForRole(role).sort();
  return sha256Hex(perms.join(',')).slice(0, 16);
};

export const buildRagRetrievalCacheKey = (params: {
  orgId: string;
  role: string | undefined;
  docVersion: number;
  ragVersion: string;
  topK: number;
  minSimilarity: number;
  query: string;
}): string => {
  const permScope = buildPermissionFingerprint(params.role);
  const normQuery = params.query.trim().toLowerCase().replace(/\s+/g, ' ');
  const digest = sha256Hex(
    [
      params.orgId,
      permScope,
      `docv:${params.docVersion}`,
      params.ragVersion,
      `k:${params.topK}`,
      `sim:${params.minSimilarity}`,
      normQuery,
    ].join('|')
  );
  return `aegis:rag:ret:${digest}`;
};

export const buildAiResponseCacheKey = (params: {
  orgId: string;
  userId?: string;
  role: string | undefined;
  wsVersion: number;
  docVersion: number;
  model: string;
  promptVersion: string;
  templateId: string;
  activeModule?: string;
  prompt: string;
}): string => {
  const permScope = buildPermissionFingerprint(params.role);
  const normPrompt = params.prompt.trim().toLowerCase().replace(/\s+/g, ' ');
  const digest = sha256Hex(
    [
      params.orgId,
      params.userId || 'anon',
      permScope,
      `ws:${params.wsVersion}`,
      `doc:${params.docVersion}`,
      params.model,
      params.promptVersion,
      params.templateId,
      params.activeModule || '',
      normPrompt,
    ].join('|')
  );
  return `aegis:ai:resp:${digest}`;
};

export interface CachedAiReplyPayload {
  reply: string;
  modelUsed: string;
  promptVersion: string;
  templateId: string;
  ragUsed: boolean;
  sources: Array<{
    documentId: string;
    documentName: string;
    pageNumber: number | null;
    section: string | null;
    similarity: number;
  }>;
}

export const getCachedJson = async <T>(key: string): Promise<T | null> => {
  if (!isRedisEnabled()) return null;
  return redisGetJson<T>(key);
};

export const setCachedJson = async (key: string, value: unknown, ttlSeconds: number): Promise<void> => {
  if (!isRedisEnabled()) return;
  await redisSetJson(key, value, ttlSeconds);
};
