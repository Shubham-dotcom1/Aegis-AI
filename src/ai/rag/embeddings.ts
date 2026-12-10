import { redisGetJson, redisSetJson } from '../../config/redis';
import { checkGeminiPermit, recordGeminiUsage } from '../../services/extraction/costControlService';
import { sha256Hex } from '../../services/extraction/hashService';
import { AIProvider, defaultAiProvider } from '../provider';
import { getRagConfig } from './config';

export interface EmbeddingBatchResult {
  vectors: number[][];
  cacheHits: number;
  providerCalls: number;
}

const buildEmbeddingCacheKey = (model: string, version: string, textHash: string): string =>
  `aegis:rag:emb:${version}:${model}:${textHash}`;

/**
 * Computes embeddings with SHA-256 deduplication and Redis vector caching.
 */
export const embedTextsWithCache = async (params: {
  texts: string[];
  orgId?: string;
  provider?: AIProvider;
}): Promise<EmbeddingBatchResult> => {
  const texts = params.texts.map((t) => String(t || '').trim());
  if (texts.length === 0) {
    return { vectors: [], cacheHits: 0, providerCalls: 0 };
  }

  const cfg = getRagConfig();
  const provider = params.provider || defaultAiProvider;
  const orgId = params.orgId || 'global';

  const hashes = texts.map((t) => sha256Hex(t));
  const results: Array<number[] | null> = new Array(texts.length).fill(null);
  const missingByHash = new Map<string, { text: string; indices: number[] }>();
  let cacheHits = 0;

  // 1. Check Redis embedding cache per unique text hash
  for (let i = 0; i < texts.length; i++) {
    const hash = hashes[i];
    const cacheKey = buildEmbeddingCacheKey(cfg.embeddingModel, cfg.embeddingVersion, hash);
    const cached = await redisGetJson<number[]>(cacheKey);
    if (Array.isArray(cached) && cached.length === cfg.embeddingDim) {
      results[i] = cached;
      cacheHits += 1;
    } else {
      const existingGroup = missingByHash.get(hash);
      if (existingGroup) {
        existingGroup.indices.push(i);
      } else {
        missingByHash.set(hash, { text: texts[i], indices: [i] });
      }
    }
  }

  // 2. Batch-embed uncached unique texts
  const missingEntries = Array.from(missingByHash.entries());
  let providerCalls = 0;
  const BATCH_SIZE = 20;

  if (missingEntries.length > 0) {
    if (!provider.embedTexts) {
      throw new Error(`AI provider "${provider.name}" does not support text embeddings.`);
    }

    for (let start = 0; start < missingEntries.length; start += BATCH_SIZE) {
      const permit = await checkGeminiPermit({ orgId, containsSensitiveInvoiceData: true });
      if (!permit.allowed) {
        throw new Error(`Embedding paused by AI quota guard: ${permit.reason}`);
      }

      const batch = missingEntries.slice(start, start + BATCH_SIZE);
      const batchTexts = batch.map(([, item]) => item.text);
      const vectors = await provider.embedTexts({
        model: cfg.embeddingModel,
        texts: batchTexts,
        outputDimensionality: cfg.embeddingDim,
      });
      providerCalls += 1;
      await recordGeminiUsage(orgId, batchTexts.length * 120);

      for (let j = 0; j < batch.length; j++) {
        const [hash, item] = batch[j];
        const vec = vectors[j];
        for (const idx of item.indices) {
          results[idx] = vec;
        }
        const cacheKey = buildEmbeddingCacheKey(cfg.embeddingModel, cfg.embeddingVersion, hash);
        await redisSetJson(cacheKey, vec, cfg.embeddingCacheTtlSeconds);
      }
    }
  }

  return {
    vectors: results.map((v) => v || []),
    cacheHits,
    providerCalls,
  };
};
