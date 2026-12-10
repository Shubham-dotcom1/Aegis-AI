import { supabase } from '../config/supabase';
import { updateJobProgress } from '../queues/jobQueue';
import {
  emitRealtimeProgress,
  persistInvoiceDetails,
  persistPageRecords,
  runTieredExtractionPipeline,
} from '../services/extraction/documentRouter';
import {
  downloadAndVerifyStorageObject,
  resolveReadableSignedUrl,
} from '../services/extraction/storageService';
import { enqueueRagIndexingJob, indexDocumentForRag } from '../ai/rag/indexer';

let workerTimer: NodeJS.Timeout | null = null;
let workerBusy = false;
const WORKER_ID = `worker-${process.pid}`;

const processNextQueuedJob = async () => {
  if (workerBusy) return;
  workerBusy = true;

  try {
    // Priority order: interactive uploads BEFORE bulk PDFs and background RAG indexing
    for (const queueName of ['ocr-interactive', 'ocr-bulk', 'rag-indexing'] as const) {
      const nowIso = new Date().toISOString();
      const { data: candidate, error } = await supabase
        .from('processing_jobs')
        .select('*')
        .eq('queue_name', queueName)
        .eq('status', 'QUEUED')
        .eq('dead_lettered', false)
        .lte('next_retry_at', nowIso)
        .order('created_at', { ascending: true })
        .limit(1)
        .maybeSingle();

      if (error || !candidate) continue;

      // Optimistic claim
      const { data: claimed } = await supabase
        .from('processing_jobs')
        .update({
          status: 'PREPROCESSING',
          progress: 10,
          locked_at: nowIso,
          locked_by: WORKER_ID,
          attempts: Number(candidate.attempts || 0) + 1,
          updated_at: nowIso,
        })
        .eq('id', candidate.id)
        .eq('status', 'QUEUED')
        .select()
        .maybeSingle();

      if (!claimed) continue;

      try {
        const payload = claimed.payload || {};

        if (queueName === 'rag-indexing') {
          const idxResult = await indexDocumentForRag({
            orgId: claimed.org_id,
            documentId: claimed.document_id,
            documentName: String(payload.documentName || 'Document'),
          });

          await updateJobProgress({
            jobId: claimed.id,
            status: idxResult.status === 'FAILED' ? 'FAILED' : 'VERIFIED_DRAFT',
            progress: 100,
            resultSummary: idxResult,
          });
          break;
        }

        const bucket = payload.bucket === 'invoices' ? 'invoices' : 'documents';
        const objectKey = String(payload.objectKey || '');
        const expectedHash = String(payload.fileHash || '');

        const { buffer, actualSha256 } = await downloadAndVerifyStorageObject({
          bucket,
          objectKey,
          expectedSha256: expectedHash || undefined,
        });

        const pipeline = await runTieredExtractionPipeline({
          orgId: claimed.org_id,
          documentId: claimed.document_id,
          fileHash: actualSha256,
          buffer,
          filename: String(payload.filename || 'document'),
          mimeType: String(payload.mimeType || 'application/octet-stream'),
          hintedDocumentType: payload.hintedDocumentType || null,
          isInvoiceFlow: Boolean(payload.isInvoiceFlow),
          jobId: claimed.id,
        });

        if (pipeline.ocr_result) {
          await persistPageRecords({
            orgId: claimed.org_id,
            documentId: claimed.document_id,
            ocrResult: pipeline.ocr_result,
          });
          await enqueueRagIndexingJob({
            orgId: claimed.org_id,
            documentId: claimed.document_id,
            contentHash: actualSha256,
            documentName: String(payload.filename || 'Document'),
          });
        }

        await supabase
          .from('documents')
          .update({
            document_type: pipeline.classification.document_type,
            ai_confidence_score: Math.round((pipeline.classification.confidence || 0.9) * 100),
            page_count: pipeline.ocr_result?.page_count || 1,
            engine_version: pipeline.ocr_result?.engine_version,
            preprocessing_version: pipeline.ocr_result?.preprocessing_version,
            status: pipeline.final_status,
            extraction_metadata: {
              route: pipeline.route_taken,
              gemini_called: pipeline.gemini_called,
              warnings: pipeline.warnings,
            },
          })
          .eq('id', claimed.document_id);

        let createdInvoiceId = claimed.invoice_id;
        if (payload.isInvoiceFlow && pipeline.invoice_payload) {
          const signedUrl =
            (await resolveReadableSignedUrl(bucket, objectKey)) || objectKey;
          const savedInv = await persistInvoiceDetails({
            orgId: claimed.org_id,
            documentId: claimed.document_id,
            fileHash: actualSha256,
            storageKey: objectKey,
            storageUrlForLegacyFlags: signedUrl,
            pipeline,
          });
          createdInvoiceId = savedInv?.id || null;
        }

        await updateJobProgress({
          jobId: claimed.id,
          status: pipeline.final_status,
          progress: 100,
          stageTimings: pipeline.stage_timings_ms,
          resultSummary: {
            document_id: claimed.document_id,
            invoice_id: createdInvoiceId,
            route_taken: pipeline.route_taken,
            final_status: pipeline.final_status,
            warnings: pipeline.warnings,
          },
        });
      } catch (err: any) {
        const attempts = Number(claimed.attempts || 1);
        const maxAttempts = Number(claimed.max_attempts || 3);
        const exhausted = attempts >= maxAttempts;

        const retryDelayMs = Math.min(60000, 3000 * Math.pow(2, attempts - 1));
        await supabase
          .from('processing_jobs')
          .update({
            status: exhausted ? 'FAILED' : 'QUEUED',
            dead_lettered: exhausted,
            next_retry_at: new Date(Date.now() + retryDelayMs).toISOString(),
            error_message: err?.message || 'Worker execution failed',
            locked_at: null,
            locked_by: null,
            updated_at: new Date().toISOString(),
          })
          .eq('id', claimed.id);

        await emitRealtimeProgress({
          orgId: claimed.org_id,
          documentId: claimed.document_id,
          jobId: claimed.id,
          status: exhausted ? 'FAILED' : 'QUEUED',
          progress: 0,
        });
      }

      break;
    }
  } catch {
    // Polling skips gracefully when processing_jobs table does not exist yet
  } finally {
    workerBusy = false;
  }
};

export const startExtractionWorker = () => {
  if (workerTimer || String(process.env.ENABLE_BACKGROUND_WORKER ?? 'true').toLowerCase() === 'false') {
    return;
  }
  const intervalMs = Math.max(1500, Number(process.env.WORKER_POLL_MS || '3000'));
  workerTimer = setInterval(() => {
    void processNextQueuedJob();
  }, intervalMs);
};

export const stopExtractionWorker = () => {
  if (workerTimer) {
    clearInterval(workerTimer);
    workerTimer = null;
  }
};
