import { supabase } from '../config/supabase';
import { redactSensitiveText } from './logger';

export interface AiAuditTraceInput {
  correlationId: string;
  orgId: string;
  userId?: string;
  intent: string;
  promptVersion: string;
  modelUsed: string;
  ragUsed?: boolean;
  cacheHit?: boolean;
  toolCalls?: string[];
  latencyMs: number;
  status: 'OK' | 'BLOCKED' | 'FAILED' | 'CONFIRMATION_REQUIRED';
  errorSummary?: string;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Persists redacted AI request traces to `public.ai_audit_traces` (additive table from migration 004).
 * Never stores secrets, raw prompts, or raw documents; degrades silently if migration 004 isn't applied yet.
 */
export const recordAiAuditTrace = async (trace: AiAuditTraceInput): Promise<void> => {
  if (!UUID_REGEX.test(trace.orgId)) return;

  try {
    const safeError = trace.errorSummary
      ? redactSensitiveText(trace.errorSummary).slice(0, 400)
      : null;

    await supabase.from('ai_audit_traces').insert([
      {
        correlation_id: trace.correlationId,
        org_id: trace.orgId,
        user_id: trace.userId && UUID_REGEX.test(trace.userId) ? trace.userId : null,
        intent: trace.intent,
        prompt_version: trace.promptVersion,
        model_used: trace.modelUsed,
        rag_used: Boolean(trace.ragUsed),
        cache_hit: Boolean(trace.cacheHit),
        tool_calls: Array.isArray(trace.toolCalls) ? trace.toolCalls : [],
        latency_ms: Math.max(0, Math.round(trace.latencyMs)),
        status: trace.status,
        error_summary: safeError,
      },
    ]);
  } catch {
    // Non-fatal if migration 004 is not yet applied
  }
};

export interface AiObservabilitySummary {
  total_requests: number;
  cache_hits: number;
  cache_hit_rate_pct: number;
  rag_requests: number;
  avg_latency_ms: number;
  error_count: number;
  models: Record<string, number>;
  recent_traces: any[];
}

export const getAiObservabilitySummary = async (orgId: string): Promise<AiObservabilitySummary> => {
  if (!UUID_REGEX.test(orgId)) {
    return {
      total_requests: 0,
      cache_hits: 0,
      cache_hit_rate_pct: 0,
      rag_requests: 0,
      avg_latency_ms: 0,
      error_count: 0,
      models: {},
      recent_traces: [],
    };
  }

  try {
    const { data, error } = await supabase
      .from('ai_audit_traces')
      .select('id, correlation_id, intent, prompt_version, model_used, rag_used, cache_hit, tool_calls, latency_ms, status, error_summary, created_at')
      .eq('org_id', orgId)
      .order('created_at', { ascending: false })
      .limit(100);

    if (error) throw error;
    const rows = data || [];
    const total = rows.length;
    const cacheHits = rows.filter((r) => r.cache_hit).length;
    const ragRequests = rows.filter((r) => r.rag_used).length;
    const errorCount = rows.filter((r) => r.status === 'FAILED').length;
    const totalLatency = rows.reduce((sum, r) => sum + (Number(r.latency_ms) || 0), 0);
    const models: Record<string, number> = {};

    for (const r of rows) {
      const m = String(r.model_used || 'unknown');
      models[m] = (models[m] || 0) + 1;
    }

    return {
      total_requests: total,
      cache_hits: cacheHits,
      cache_hit_rate_pct: total > 0 ? Math.round((cacheHits / total) * 100) : 0,
      rag_requests: ragRequests,
      avg_latency_ms: total > 0 ? Math.round(totalLatency / total) : 0,
      error_count: errorCount,
      models,
      recent_traces: rows.slice(0, 20),
    };
  } catch {
    return {
      total_requests: 0,
      cache_hits: 0,
      cache_hit_rate_pct: 0,
      rag_requests: 0,
      avg_latency_ms: 0,
      error_count: 0,
      models: {},
      recent_traces: [],
    };
  }
};
