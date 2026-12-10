export const isRagEnabled = (): boolean =>
  String(process.env.RAG_ENABLED ?? 'false').toLowerCase() === 'true';

export const getRagConfig = () => ({
  enabled: isRagEnabled(),
  embeddingModel: (process.env.RAG_EMBEDDING_MODEL || 'gemini-embedding-001').trim(),
  embeddingDim: 768,
  embeddingVersion: 'rag-v1',
  chunkTargetChars: Math.max(800, Number(process.env.RAG_CHUNK_TARGET_CHARS || '2200')),
  chunkOverlapChars: Math.max(100, Number(process.env.RAG_CHUNK_OVERLAP_CHARS || '360')),
  topK: Math.max(1, Math.min(10, Number(process.env.RAG_TOP_K || '5'))),
  minSimilarity: Math.max(0.1, Math.min(0.95, Number(process.env.RAG_MIN_SIMILARITY || '0.35'))),
  maxContextChars: Math.max(1500, Number(process.env.RAG_MAX_CONTEXT_CHARS || '7000')),
  embeddingCacheTtlSeconds: Math.max(3600, Number(process.env.REDIS_CACHE_TTL_SECONDS || '604800')),
});
