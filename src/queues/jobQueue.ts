import { supabase } from '../config/supabase';
import { ExtractionStatus } from '../types/extraction';

export type QueueName = 'ocr-interactive' | 'ocr-bulk' | 'gemini-extraction' | 'rag-indexing';

export interface EnqueueJobParams {
  orgId: string;
  documentId?: string;
  invoiceId?: string;
  queueName: QueueName;
  idempotencyKey: string;
  payload: Record<string, any>;
  maxAttempts?: number;
}

export const getQueueProvider = (): 'postgres' | 'redis' => {
  const provider = (process.env.QUEUE_PROVIDER || 'postgres').trim().toLowerCase();
  return provider === 'redis' && String(process.env.REDIS_ENABLED).toLowerCase() === 'true'
    ? 'redis'
    : 'postgres';
};

/**
 * Idempotently enqueues a job into PostgreSQL `processing_jobs`.
 * Notice we store ONLY metadata & storage keys in `payload`, never raw file buffers.
 */
export const enqueueExtractionJob = async (params: EnqueueJobParams) => {
  try {
    const { data: existing } = await supabase
      .from('processing_jobs')
      .select('id, status, progress, queue_name, result_summary, error_message')
      .eq('idempotency_key', params.idempotencyKey)
      .maybeSingle();

    if (existing) {
      return { job: existing, deduplicated: true };
    }

    const { data: created, error } = await supabase
      .from('processing_jobs')
      .insert([
        {
          org_id: params.orgId,
          document_id: params.documentId || null,
          invoice_id: params.invoiceId || null,
          queue_name: params.queueName,
          status: 'QUEUED' as ExtractionStatus,
          progress: 5,
          idempotency_key: params.idempotencyKey,
          payload: params.payload,
          max_attempts: params.maxAttempts ?? 3,
        },
      ])
      .select()
      .single();

    if (error) {
      if (error.code === '23505') {
        const { data: raceExisting } = await supabase
          .from('processing_jobs')
          .select('id, status, progress, queue_name, result_summary, error_message')
          .eq('idempotency_key', params.idempotencyKey)
          .maybeSingle();
        if (raceExisting) return { job: raceExisting, deduplicated: true };
      }
      throw error;
    }

    return { job: created, deduplicated: false };
  } catch {
    // Graceful fallback if processing_jobs table hasn't been created yet
    return { job: null, deduplicated: false };
  }
};

export const updateJobProgress = async (params: {
  jobId: string | undefined;
  status: ExtractionStatus;
  progress: number;
  resultSummary?: Record<string, any>;
  stageTimings?: Record<string, number>;
  errorMessage?: string;
}) => {
  if (!params.jobId) return;
  try {
    const patch: Record<string, any> = {
      status: params.status,
      progress: params.progress,
      updated_at: new Date().toISOString(),
    };
    if (params.resultSummary) patch.result_summary = params.resultSummary;
    if (params.stageTimings) patch.stage_timings = params.stageTimings;
    if (params.errorMessage !== undefined) patch.error_message = params.errorMessage;

    await supabase.from('processing_jobs').update(patch).eq('id', params.jobId);
  } catch {
    // Non-fatal pre-migration
  }
};

export const getJobStatusById = async (orgId: string, jobId: string) => {
  const { data, error } = await supabase
    .from('processing_jobs')
    .select('id, document_id, invoice_id, queue_name, status, progress, result_summary, stage_timings, error_message, created_at, updated_at')
    .eq('id', jobId)
    .eq('org_id', orgId)
    .maybeSingle();

  if (error) throw error;
  return data;
};
