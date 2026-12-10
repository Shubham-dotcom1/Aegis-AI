import { supabase } from '../../config/supabase';
import { enqueueExtractionJob } from '../../queues/jobQueue';
import { sha256Hex } from '../../services/extraction/hashService';
import { bumpOrgDataVersion } from '../cache';
import { logAiEvent } from '../logger';
import { AIProvider } from '../provider';
import { chunkDocumentPages, DocumentPageInput } from './chunker';
import { getRagConfig, isRagEnabled } from './config';
import { embedTextsWithCache } from './embeddings';

export interface IndexDocumentResult {
  documentId: string;
  status: 'SKIPPED_DISABLED' | 'SKIPPED_UNCHANGED' | 'SKIPPED_EMPTY' | 'INDEXED' | 'FAILED';
  chunkCount: number;
  cacheHits: number;
  providerCalls: number;
}

export const toPgVectorLiteral = (vec: number[]): string => `[${vec.map((n) => Number(n) || 0).join(',')}]`;

/**
 * Enqueues background RAG indexing onto the existing PostgreSQL `processing_jobs` queue.
 */
export const enqueueRagIndexingJob = async (params: {
  orgId: string;
  documentId: string;
  contentHash?: string;
  documentName?: string;
}) => {
  if (!isRagEnabled()) return { job: null, deduplicated: false };
  const keyHash = params.contentHash || params.documentId;
  return enqueueExtractionJob({
    orgId: params.orgId,
    documentId: params.documentId,
    queueName: 'rag-indexing',
    idempotencyKey: `rag:${params.orgId}:${params.documentId}:${keyHash}`,
    payload: {
      documentName: params.documentName || 'Document',
    },
  });
};

/**
 * Chunks, embeds, and indexes an organization's document into PostgreSQL + pgvector,
 * reusing existing extracted page text (`document_pages`) without re-running OCR.
 */
export const indexDocumentForRag = async (params: {
  orgId: string;
  documentId: string;
  pages?: DocumentPageInput[];
  documentName?: string;
  extractionVersion?: string;
  forceReindex?: boolean;
  provider?: AIProvider;
}): Promise<IndexDocumentResult> => {
  if (!isRagEnabled()) {
    return {
      documentId: params.documentId,
      status: 'SKIPPED_DISABLED',
      chunkCount: 0,
      cacheHits: 0,
      providerCalls: 0,
    };
  }

  const cfg = getRagConfig();
  const { orgId, documentId } = params;

  try {
    let pages = params.pages;
    if (!pages || pages.length === 0) {
      const { data: pageRows, error: pageErr } = await supabase
        .from('document_pages')
        .select('page_number, full_text')
        .eq('org_id', orgId)
        .eq('document_id', documentId)
        .order('page_number', { ascending: true });

      if (pageErr) throw pageErr;
      pages = (pageRows || []) as DocumentPageInput[];
    }

    const chunks = chunkDocumentPages(pages);
    if (chunks.length === 0) {
      return {
        documentId,
        status: 'SKIPPED_EMPTY',
        chunkCount: 0,
        cacheHits: 0,
        providerCalls: 0,
      };
    }

    const aggregateHash = sha256Hex(chunks.map((c) => c.contentHash).join('|'));

    // Version-aware skip if already indexed for same content hash & embedding version
    if (!params.forceReindex) {
      const { data: existingIdx } = await supabase
        .from('ai_document_index')
        .select('indexing_status, content_hash, embedding_model, embedding_version, chunk_count')
        .eq('org_id', orgId)
        .eq('document_id', documentId)
        .maybeSingle();

      if (
        existingIdx &&
        existingIdx.indexing_status === 'INDEXED' &&
        existingIdx.content_hash === aggregateHash &&
        existingIdx.embedding_model === cfg.embeddingModel &&
        existingIdx.embedding_version === cfg.embeddingVersion
      ) {
        return {
          documentId,
          status: 'SKIPPED_UNCHANGED',
          chunkCount: Number(existingIdx.chunk_count || chunks.length),
          cacheHits: 0,
          providerCalls: 0,
        };
      }
    }

    const nowIso = new Date().toISOString();
    await supabase.from('ai_document_index').upsert(
      [
        {
          org_id: orgId,
          document_id: documentId,
          indexing_status: 'INDEXING',
          content_hash: aggregateHash,
          extraction_version: params.extractionVersion || 'paddleocr-3.7.0',
          embedding_model: cfg.embeddingModel,
          embedding_version: cfg.embeddingVersion,
          updated_at: nowIso,
        },
      ],
      { onConflict: 'document_id' }
    );

    const embResult = await embedTextsWithCache({
      texts: chunks.map((c) => c.content),
      orgId,
      provider: params.provider,
    });

    // Replace chunks atomically per document inside org scope
    const { error: delErr } = await supabase
      .from('ai_document_chunks')
      .delete()
      .eq('org_id', orgId)
      .eq('document_id', documentId);
    if (delErr) throw delErr;

    const chunkRows = chunks.map((chunk, i) => ({
      org_id: orgId,
      document_id: documentId,
      chunk_index: chunk.chunkIndex,
      page_number: chunk.pageNumber,
      section_title: chunk.sectionTitle,
      content: chunk.content,
      content_hash: chunk.contentHash,
      embedding: toPgVectorLiteral(embResult.vectors[i]),
      embedding_model: cfg.embeddingModel,
      metadata: {
        document_name: params.documentName || 'Document',
        embedding_version: cfg.embeddingVersion,
      },
    }));

    const { error: insertErr } = await supabase.from('ai_document_chunks').insert(chunkRows);
    if (insertErr) throw insertErr;

    await supabase.from('ai_document_index').upsert(
      [
        {
          org_id: orgId,
          document_id: documentId,
          indexing_status: 'INDEXED',
          content_hash: aggregateHash,
          extraction_version: params.extractionVersion || 'paddleocr-3.7.0',
          embedding_model: cfg.embeddingModel,
          embedding_version: cfg.embeddingVersion,
          chunk_count: chunks.length,
          error_message: null,
          updated_at: new Date().toISOString(),
        },
      ],
      { onConflict: 'document_id' }
    );

    logAiEvent('info', 'rag.document.indexed', {
      orgId,
      documentId,
      chunkCount: chunks.length,
      cacheHits: embResult.cacheHits,
      providerCalls: embResult.providerCalls,
    });

    await bumpOrgDataVersion(orgId, 'doc');

    return {
      documentId,
      status: 'INDEXED',
      chunkCount: chunks.length,
      cacheHits: embResult.cacheHits,
      providerCalls: embResult.providerCalls,
    };
  } catch (err: any) {
    logAiEvent('error', 'rag.document.index_failed', {
      orgId,
      documentId,
      error: err?.message || 'Indexing failure',
    });

    try {
      await supabase.from('ai_document_index').upsert(
        [
          {
            org_id: orgId,
            document_id: documentId,
            indexing_status: 'FAILED',
            content_hash: 'failed',
            error_message: String(err?.message || 'Unknown error').slice(0, 500),
            updated_at: new Date().toISOString(),
          },
        ],
        { onConflict: 'document_id' }
      );
    } catch {
      // Non-fatal if migration hasn't been applied yet
    }

    return {
      documentId,
      status: 'FAILED',
      chunkCount: 0,
      cacheHits: 0,
      providerCalls: 0,
    };
  }
};

/**
 * Ensures deleted documents cannot surface in semantic retrieval.
 */
export const deleteDocumentRagIndex = async (params: { orgId: string; documentId: string }): Promise<void> => {
  try {
    await supabase
      .from('ai_document_chunks')
      .delete()
      .eq('org_id', params.orgId)
      .eq('document_id', params.documentId);
    await supabase
      .from('ai_document_index')
      .delete()
      .eq('org_id', params.orgId)
      .eq('document_id', params.documentId);
    await bumpOrgDataVersion(params.orgId, 'doc');
  } catch {
    // Graceful no-op when migration 004 is not yet applied
  }
};
