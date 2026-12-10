import { supabase } from '../../config/supabase';
import { hasPermission } from '../../middleware/rbac';
import { sanitizeUntrustedText } from '../guardrails';
import {
  buildRagRetrievalCacheKey,
  getCachedJson,
  getOrgDataVersion,
  getRagCacheTtlSeconds,
  setCachedJson,
} from '../cache';
import { logAiEvent } from '../logger';
import { RetrievedDocumentSnippet } from '../orchestrator';
import { AIProvider } from '../provider';
import { getRagConfig, isRagEnabled } from './config';
import { embedTextsWithCache } from './embeddings';
import { toPgVectorLiteral } from './indexer';

export interface RagRetrievalOutput {
  snippets: RetrievedDocumentSnippet[];
  sources: Array<{
    documentId: string;
    documentName: string;
    pageNumber: number | null;
    section: string | null;
    similarity: number;
  }>;
  ragAttempted: boolean;
  cacheHit?: boolean;
}

/**
 * Deterministic check deciding whether semantic document retrieval should run for a query.
 */
export const shouldRunRagRetrieval = (prompt: string): boolean => {
  const lower = String(prompt || '').toLowerCase();
  if (!lower.trim()) return false;
  return /\b(document|pdf|contract|agreement|policy|policies|clause|terms|nda|report|uploaded|file|vault|statement|policy|certificate|compliance\s+doc)\b/.test(
    lower
  );
};

export interface MatchedChunkRow {
  chunk_id: string;
  document_id: string;
  document_type?: string | null;
  storage_key?: string | null;
  page_number?: number | null;
  section_title?: string | null;
  content: string;
  metadata?: Record<string, any> | null;
  similarity: number;
}

export type VectorSearchFn = (params: {
  orgId: string;
  queryEmbeddingLiteral: string;
  matchCount: number;
  minSimilarity: number;
}) => Promise<MatchedChunkRow[]>;

const defaultVectorSearch: VectorSearchFn = async ({
  orgId,
  queryEmbeddingLiteral,
  matchCount,
  minSimilarity,
}) => {
  const { data, error } = await supabase.rpc('match_ai_document_chunks', {
    p_org_id: orgId,
    p_query_embedding: queryEmbeddingLiteral,
    p_match_count: matchCount,
    p_min_similarity: minSimilarity,
  });

  if (error) {
    throw error;
  }
  return (data || []) as MatchedChunkRow[];
};

const resolveReadableDocName = (row: MatchedChunkRow): string => {
  const metaName = row.metadata && typeof row.metadata.document_name === 'string' ? row.metadata.document_name : '';
  if (metaName.trim()) return sanitizeUntrustedText(metaName);
  if (row.storage_key) {
    const parts = String(row.storage_key).split('/');
    const leaf = parts[parts.length - 1];
    if (leaf) return sanitizeUntrustedText(leaf);
  }
  return row.document_type ? `${row.document_type} (${row.document_id.slice(0, 8)})` : `Document ${row.document_id.slice(0, 8)}`;
};

export interface CacheAdapter {
  getJson: <T>(key: string) => Promise<T | null>;
  setJson: (key: string, value: unknown, ttlSeconds: number) => Promise<void>;
  getDocVersion: (orgId: string) => Promise<number>;
}

const defaultRagCacheAdapter: CacheAdapter = {
  getJson: getCachedJson,
  setJson: setCachedJson,
  getDocVersion: (orgId: string) => getOrgDataVersion(orgId, 'doc'),
};

/**
 * Enforces `documents.read` RBAC + mandatory `org_id` tenant isolation before vector search,
 * checks versioned/permission-scoped Redis cache, bounds context size, and strips control chars.
 */
export const retrieveRelevantDocumentChunks = async (params: {
  orgId: string;
  userRole: string | undefined;
  query: string;
  topK?: number;
  minSimilarity?: number;
  provider?: AIProvider;
  searchFn?: VectorSearchFn;
  cacheAdapter?: CacheAdapter;
  forceEnabledForTest?: boolean;
}): Promise<RagRetrievalOutput> => {
  if (!params.forceEnabledForTest && !isRagEnabled()) {
    return { snippets: [], sources: [], ragAttempted: false, cacheHit: false };
  }

  // Permission boundary enforced BEFORE any cache lookup, DB vector retrieval, or LLM call
  if (!hasPermission(params.userRole, 'documents.read')) {
    logAiEvent('warn', 'rag.retrieval.forbidden', {
      orgId: params.orgId,
      role: params.userRole,
    });
    return { snippets: [], sources: [], ragAttempted: false, cacheHit: false };
  }

  const cfg = getRagConfig();
  const topK = params.topK ?? cfg.topK;
  const minSimilarity = params.minSimilarity ?? cfg.minSimilarity;
  const cache = params.cacheAdapter || defaultRagCacheAdapter;

  try {
    const docVersion = await cache.getDocVersion(params.orgId);
    const cacheKey = buildRagRetrievalCacheKey({
      orgId: params.orgId,
      role: params.userRole,
      docVersion,
      ragVersion: cfg.embeddingVersion,
      topK,
      minSimilarity,
      query: params.query,
    });

    const cachedResult = await cache.getJson<{
      snippets: RetrievedDocumentSnippet[];
      sources: RagRetrievalOutput['sources'];
    }>(cacheKey);

    if (cachedResult && Array.isArray(cachedResult.snippets)) {
      logAiEvent('info', 'rag.retrieval.cache_hit', {
        orgId: params.orgId,
        matchedCount: cachedResult.snippets.length,
      });
      return {
        snippets: cachedResult.snippets,
        sources: cachedResult.sources || [],
        ragAttempted: true,
        cacheHit: true,
      };
    }

    const emb = await embedTextsWithCache({
      texts: [params.query],
      orgId: params.orgId,
      provider: params.provider,
    });

    const queryVec = emb.vectors[0];
    if (!queryVec || queryVec.length === 0) {
      return { snippets: [], sources: [], ragAttempted: true, cacheHit: false };
    }

    const searchFn = params.searchFn || defaultVectorSearch;
    const rows = await searchFn({
      orgId: params.orgId,
      queryEmbeddingLiteral: toPgVectorLiteral(queryVec),
      matchCount: topK,
      minSimilarity,
    });

    const snippets: RetrievedDocumentSnippet[] = [];
    const sources: RagRetrievalOutput['sources'] = [];
    let totalChars = 0;

    for (const row of rows) {
      const cleanSnippet = sanitizeUntrustedText(row.content);
      if (!cleanSnippet) continue;
      if (totalChars + cleanSnippet.length > cfg.maxContextChars && snippets.length > 0) {
        break;
      }

      const docName = resolveReadableDocName(row);
      snippets.push({
        documentId: row.document_id,
        documentName: docName,
        pageNumber: row.page_number ?? null,
        section: row.section_title ?? null,
        snippet: cleanSnippet,
      });

      sources.push({
        documentId: row.document_id,
        documentName: docName,
        pageNumber: row.page_number ?? null,
        section: row.section_title ?? null,
        similarity: Number(Number(row.similarity || 0).toFixed(4)),
      });

      totalChars += cleanSnippet.length;
    }

    await cache.setJson(cacheKey, { snippets, sources }, getRagCacheTtlSeconds());

    logAiEvent('info', 'rag.retrieval.completed', {
      orgId: params.orgId,
      matchedCount: snippets.length,
      cacheHits: emb.cacheHits,
    });

    return { snippets, sources, ragAttempted: true, cacheHit: false };
  } catch (err: any) {
    logAiEvent('warn', 'rag.retrieval.degraded', {
      orgId: params.orgId,
      error: err?.message || 'Vector retrieval unavailable',
    });
    return { snippets: [], sources: [], ragAttempted: true, cacheHit: false };
  }
};
