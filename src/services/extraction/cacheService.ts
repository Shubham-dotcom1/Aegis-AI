import { supabase } from '../../config/supabase';
import {
  isRedisEnabled,
  redisAcquireLock,
  redisGetJson,
  redisReleaseLock,
  redisSetJson,
} from '../../config/redis';
import { buildVersionedCacheKey, CacheKeyParts, PIPELINE_VERSIONS } from './hashService';

export const isCacheEnabled = (): boolean =>
  String(process.env.OCR_CACHE_ENABLED ?? 'true').toLowerCase() !== 'false';

const getRedisCacheTtlSeconds = (): number =>
  Math.max(300, Number(process.env.REDIS_CACHE_TTL_SECONDS || '604800')); // Default 7 days

export interface CachedExtractionEntry<T = any> {
  id: string;
  result_json: T;
  source_summary: string;
  created_at: string;
  layer?: 'redis' | 'postgres';
}

export const acquireInFlightExtractionLock = async (
  orgId: string,
  fileHash: string
): Promise<boolean> => {
  if (!isRedisEnabled()) return true;
  return redisAcquireLock(`ocr:lock:${orgId}:${fileHash}`, 60);
};

export const releaseInFlightExtractionLock = async (
  orgId: string,
  fileHash: string
): Promise<void> => {
  if (!isRedisEnabled()) return;
  await redisReleaseLock(`ocr:lock:${orgId}:${fileHash}`);
};

export const lookupExtractionCache = async <T = any>(
  parts: CacheKeyParts
): Promise<CachedExtractionEntry<T> | null> => {
  if (!isCacheEnabled()) return null;

  const redisKey = buildVersionedCacheKey(parts);

  // 1. Fast Redis / Upstash cache check (only non-buffer metadata JSON)
  if (isRedisEnabled()) {
    const redisHit = await redisGetJson<T>(redisKey);
    if (redisHit) {
      return {
        id: redisKey,
        result_json: redisHit,
        source_summary: 'redis_cache',
        created_at: new Date().toISOString(),
        layer: 'redis',
      };
    }
  }

  // 2. Authoritative PostgreSQL cache check
  const engineVersion = parts.engineVersion || PIPELINE_VERSIONS.engineVersion;
  const preprocessingVersion = parts.preprocessingVersion || PIPELINE_VERSIONS.preprocessingVersion;
  const schemaVersion = parts.schemaVersion || PIPELINE_VERSIONS.schemaVersion;
  const promptVersion = parts.promptVersion || PIPELINE_VERSIONS.promptVersion;

  try {
    const { data, error } = await supabase
      .from('extraction_cache')
      .select('id, result_json, source_summary, created_at, hit_count')
      .eq('org_id', parts.orgId)
      .eq('content_hash', parts.contentHash)
      .eq('document_type', parts.documentType)
      .eq('engine_version', engineVersion)
      .eq('preprocessing_version', preprocessingVersion)
      .eq('schema_version', schemaVersion)
      .eq('prompt_version', promptVersion)
      .maybeSingle();

    if (error || !data) return null;

    await supabase
      .from('extraction_cache')
      .update({
        hit_count: Number(data.hit_count || 0) + 1,
        last_accessed_at: new Date().toISOString(),
      })
      .eq('id', data.id);

    // Warm Redis asynchronously on Postgres hit
    if (isRedisEnabled() && data.result_json) {
      await redisSetJson(redisKey, data.result_json, getRedisCacheTtlSeconds());
    }

    return {
      id: data.id,
      result_json: data.result_json as T,
      source_summary: data.source_summary,
      created_at: data.created_at,
      layer: 'postgres',
    };
  } catch {
    return null;
  }
};

export const saveExtractionCache = async <T = any>(
  parts: CacheKeyParts,
  resultJson: T,
  sourceSummary: string
): Promise<void> => {
  if (!isCacheEnabled()) return;

  const engineVersion = parts.engineVersion || PIPELINE_VERSIONS.engineVersion;
  const preprocessingVersion = parts.preprocessingVersion || PIPELINE_VERSIONS.preprocessingVersion;
  const schemaVersion = parts.schemaVersion || PIPELINE_VERSIONS.schemaVersion;
  const promptVersion = parts.promptVersion || PIPELINE_VERSIONS.promptVersion;
  const redisKey = buildVersionedCacheKey({
    ...parts,
    engineVersion,
    preprocessingVersion,
    schemaVersion,
    promptVersion,
  });

  // Never store huge multi-page OCR blobs in Upstash Redis; keep Redis lean (< 64 KB JSON)
  if (isRedisEnabled()) {
    const serializedLen = Buffer.byteLength(JSON.stringify(resultJson || {}), 'utf8');
    if (serializedLen <= 65536) {
      await redisSetJson(redisKey, resultJson, getRedisCacheTtlSeconds());
    }
  }

  try {
    await supabase.from('extraction_cache').upsert(
      [
        {
          org_id: parts.orgId,
          content_hash: parts.contentHash,
          document_type: parts.documentType,
          engine_version: engineVersion,
          preprocessing_version: preprocessingVersion,
          schema_version: schemaVersion,
          prompt_version: promptVersion,
          source_summary: sourceSummary,
          result_json: resultJson,
          last_accessed_at: new Date().toISOString(),
        },
      ],
      {
        onConflict:
          'org_id,content_hash,document_type,engine_version,preprocessing_version,schema_version,prompt_version',
      }
    );
  } catch {
    // Non-fatal if cache table has not been migrated yet
  }
};
