import { Request, Response } from 'express';
import { supabase } from '../config/supabase';
import { ChatTurn, processCommandWithMeta, WorkspaceContext } from '../services/aiService';
import { AIProviderError } from '../ai/provider';
import { logAiEvent, newCorrelationId } from '../ai/logger';
import { getAiObservabilitySummary, recordAiAuditTrace } from '../ai/observability';
import { defaultToolRegistry } from '../ai/tools/registry';

const buildWorkspaceContext = async (orgId: string, activeModule?: string): Promise<WorkspaceContext> => {
  try {
    const [orgRes, invRes, cliRes, docRes, wfRes] = await Promise.all([
      supabase.from('organizations').select('name').eq('id', orgId).maybeSingle(),
      supabase.from('invoices').select('invoice_number, vendor_name, total_amount, status, invoice_date').eq('org_id', orgId).order('created_at', { ascending: false }).limit(20),
      supabase.from('clients').select('name, status, industry').eq('org_id', orgId).order('created_at', { ascending: false }).limit(15),
      supabase.from('documents').select('id, clients!inner(org_id)').eq('clients.org_id', orgId),
      supabase.from('workflows').select('name, status').eq('org_id', orgId).order('created_at', { ascending: false }).limit(10)
    ]);

    const invoices = invRes.data || [];
    const clients = cliRes.data || [];
    const documents = docRes.data || [];
    const workflows = wfRes.data || [];

    const totalRevenue = invoices.reduce((sum, inv) => sum + (Number(inv.total_amount) || 0), 0);
    const pendingInvoices = invoices.filter((inv) =>
      ['pending', 'unpaid', 'review', 'needs_manual_entry'].includes(String(inv.status || '').toLowerCase())
    ).length;

    return {
      orgName: orgRes.data?.name || 'Active Workspace',
      orgPlan: 'Standard',
      activeModule: activeModule || 'Workspace Dashboard',
      totalInvoices: invoices.length,
      totalRevenue,
      pendingInvoices,
      totalClients: clients.length,
      documentsCount: documents.length,
      activeWorkflows: workflows.filter((w) => w.status === 'active').length,
      recentInvoices: invoices.slice(0, 8),
      recentClients: clients.slice(0, 8),
      recentWorkflows: workflows.slice(0, 6)
    };
  } catch (err) {
    console.warn('Workspace context fetch fallback triggered:', (err as Error).message);
    return { activeModule: activeModule || 'Workspace Dashboard' };
  }
};

export const handleCommand = async (req: Request, res: Response): Promise<void> => {
  const correlationId = req.header('x-correlation-id') || newCorrelationId();
  res.setHeader('X-Correlation-Id', correlationId);

  try {
    const orgId = req.user!.orgId;
    const userId = req.user!.id;
    const { prompt, active_module, history } = req.body;

    if (!prompt || typeof prompt !== 'string') {
      res.status(400).json({ error: 'prompt is required' });
      return;
    }

    const sanitizedHistory: ChatTurn[] | undefined = Array.isArray(history)
      ? history
          .filter(
            (item: any) =>
              item &&
              typeof item.content === 'string' &&
              ['user', 'assistant', 'ai', 'model'].includes(String(item.role))
          )
          .slice(-8)
      : undefined;

    const context = await buildWorkspaceContext(orgId, typeof active_module === 'string' ? active_module : undefined);
    const result = await processCommandWithMeta(prompt, context, sanitizedHistory, {
      user: req.user!,
      correlationId,
    });
    const aiResponse = result.reply;

    const { data, error } = await supabase
      .from('ai_command_history')
      .insert([{ org_id: orgId, user_id: userId, prompt, response: aiResponse }])
      .select()
      .single();

    if (error) {
      logAiEvent('warn', 'command_center.history_save_failed', {
        correlationId,
        orgId,
        error: error.message,
      });
      res.status(200).json({
        response: aiResponse,
        meta: {
          correlation_id: result.correlationId,
          model_used: result.modelUsed,
          prompt_version: result.promptVersion,
          rag_used: result.ragUsed ?? false,
          cache_hit: result.cacheHit ?? false,
          sources: result.sources || [],
        },
      });
      return;
    }

    res.status(200).json({
      data,
      meta: {
        correlation_id: result.correlationId,
        model_used: result.modelUsed,
        prompt_version: result.promptVersion,
        rag_used: result.ragUsed ?? false,
        cache_hit: result.cacheHit ?? false,
        sources: result.sources || [],
      },
    });
  } catch (error: any) {
    const statusCode =
      error instanceof AIProviderError && error.statusCode ? error.statusCode : 500;
    logAiEvent('error', 'command_center.request_failed', {
      correlationId,
      statusCode,
      error: error?.message || 'Internal error',
    });
    res.status(statusCode).json({ error: error.message, correlation_id: correlationId });
  }
};

export const getHistory = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;
    const userId = req.user!.id;
    const { data, error } = await supabase
      .from('ai_command_history')
      .select('*')
      .eq('org_id', orgId)
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(100);

    if (error) throw error;
    res.status(200).json({ data: data || [] });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const deleteHistoryItem = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;
    const userId = req.user!.id;
    const { id } = req.params;
    if (!id) {
      res.status(400).json({ error: 'History id is required' });
      return;
    }

    const { error } = await supabase
      .from('ai_command_history')
      .delete()
      .eq('org_id', orgId)
      .eq('user_id', userId)
      .eq('id', String(id));

    if (error) throw error;
    res.status(200).json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const clearHistory = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;
    const userId = req.user!.id;
    const { error } = await supabase
      .from('ai_command_history')
      .delete()
      .eq('org_id', orgId)
      .eq('user_id', userId);

    if (error) throw error;
    res.status(200).json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const listRegisteredTools = async (_req: Request, res: Response): Promise<void> => {
  res.status(200).json({
    data: defaultToolRegistry.listMcpDescriptors(),
    mcp_server_deployed: false,
  });
};

export const executeRegisteredTool = async (req: Request, res: Response): Promise<void> => {
  const correlationId = req.header('x-correlation-id') || newCorrelationId();
  res.setHeader('X-Correlation-Id', correlationId);
  const started = Date.now();

  try {
    const user = req.user!;
    const { tool_name, args, confirmation_token, idempotency_key } = req.body || {};
    if (!tool_name || typeof tool_name !== 'string') {
      res.status(400).json({ error: 'tool_name is required', correlation_id: correlationId });
      return;
    }

    const out = await defaultToolRegistry.execute(
      {
        toolName: tool_name.trim(),
        args: args && typeof args === 'object' ? args : {},
        confirmationToken: typeof confirmation_token === 'string' ? confirmation_token.trim() : undefined,
        idempotencyKey: typeof idempotency_key === 'string' ? idempotency_key.trim() : undefined,
      },
      {
        orgId: user.orgId,
        userId: user.id,
        role: user.role,
        email: user.email,
        correlationId,
      }
    );

    const statusMap: Record<typeof out.status, number> = {
      EXECUTED: 200,
      CONFIRMATION_REQUIRED: 202,
      FORBIDDEN: 403,
      VALIDATION_ERROR: 400,
      NOT_FOUND: 404,
      FAILED: 500,
    };

    void recordAiAuditTrace({
      correlationId,
      orgId: user.orgId,
      userId: user.id,
      intent: 'tool_execution',
      promptVersion: 'tool-registry-v1',
      modelUsed: 'internal-tool',
      toolCalls: [out.toolName],
      latencyMs: Date.now() - started,
      status:
        out.status === 'EXECUTED'
          ? 'OK'
          : out.status === 'CONFIRMATION_REQUIRED'
          ? 'CONFIRMATION_REQUIRED'
          : out.status === 'FORBIDDEN'
          ? 'BLOCKED'
          : 'FAILED',
      errorSummary: out.error,
    });

    res.status(statusMap[out.status]).json(out);
  } catch (error: any) {
    res.status(500).json({ error: error.message, correlation_id: correlationId });
  }
};

export const getObservabilityMetrics = async (req: Request, res: Response): Promise<void> => {
  try {
    const summary = await getAiObservabilitySummary(req.user!.orgId);
    res.status(200).json({ data: summary });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};
