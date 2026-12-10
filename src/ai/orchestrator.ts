import { AuthedUser } from '../middleware/auth';
import { hasPermission } from '../middleware/rbac';
import {
  checkGeminiPermit,
  getGeminiCostConfig,
  recordGeminiUsage,
  trackGeminiSlotStart,
} from '../services/extraction/costControlService';
import {
  buildAiResponseCacheKey,
  CachedAiReplyPayload,
  getAiResponseCacheTtlSeconds,
  getCachedJson,
  getOrgDataVersion,
  isAiResponseCacheEnabled,
  setCachedJson,
} from './cache';
import { defaultModelCircuitBreaker, ModelCircuitBreaker } from './circuitBreaker';
import {
  sanitizeUntrustedText,
  validateAndSanitizeOutput,
  validateChatInput,
  wrapUntrustedBlock,
} from './guardrails';
import { logAiEvent, newCorrelationId } from './logger';
import { recordAiAuditTrace } from './observability';
import { getPromptTemplate, PromptTemplateId } from './prompts';
import { AIProvider, AIProviderError, defaultAiProvider, ProviderMessage } from './provider';
import { retrieveRelevantDocumentChunks, RagRetrievalOutput, shouldRunRagRetrieval } from './rag/retriever';
import { isRagEnabled } from './rag/config';

export interface WorkspaceContextData {
  orgName?: string;
  orgPlan?: string;
  activeModule?: string;
  totalInvoices?: number;
  totalRevenue?: number;
  pendingInvoices?: number;
  totalClients?: number;
  documentsCount?: number;
  activeWorkflows?: number;
  recentInvoices?: Array<{
    invoice_number?: string;
    vendor_name?: string;
    total_amount?: number;
    status?: string;
    invoice_date?: string | null;
  }>;
  recentClients?: Array<{
    name?: string;
    status?: string;
    industry?: string;
  }>;
  recentWorkflows?: Array<{
    name?: string;
    status?: string;
  }>;
}

export interface ChatTurnInput {
  role: 'user' | 'assistant' | 'ai' | 'model';
  content: string;
}

export interface RetrievedDocumentSnippet {
  documentId: string;
  documentName: string;
  pageNumber?: number | null;
  section?: string | null;
  snippet: string;
}

export interface ResponseCacheAdapter {
  getJson: <T>(key: string) => Promise<T | null>;
  setJson: (key: string, value: unknown, ttlSeconds: number) => Promise<void>;
  getVersions: (orgId: string) => Promise<{ wsVersion: number; docVersion: number }>;
}

const defaultResponseCacheAdapter: ResponseCacheAdapter = {
  getJson: getCachedJson,
  setJson: setCachedJson,
  getVersions: async (orgId: string) => {
    const [wsVersion, docVersion] = await Promise.all([
      getOrgDataVersion(orgId, 'ws'),
      getOrgDataVersion(orgId, 'doc'),
    ]);
    return { wsVersion, docVersion };
  },
};

export interface OrchestratorCommandInput {
  prompt: string;
  context?: WorkspaceContextData;
  history?: ChatTurnInput[];
  user?: Pick<AuthedUser, 'id' | 'orgId' | 'role'>;
  correlationId?: string;
  ragSnippets?: RetrievedDocumentSnippet[];
  provider?: AIProvider;
  circuitBreaker?: ModelCircuitBreaker;
  cacheAdapter?: ResponseCacheAdapter;
}

export interface OrchestratorCommandResult {
  reply: string;
  correlationId: string;
  promptVersion: string;
  templateId: PromptTemplateId;
  modelUsed: string;
  fallbackTriggered: boolean;
  latencyMs: number;
  blockedByGuardrail: boolean;
  ragUsed?: boolean;
  cacheHit?: boolean;
  sources?: RagRetrievalOutput['sources'];
}

export type RequestComplexity = 'standard' | 'complex';

export interface IntentClassification {
  templateId: PromptTemplateId;
  complexity: RequestComplexity;
}

const GREETING_PATTERN = /^(hi|hello|hey|greetings|hola|good\s*(morning|afternoon|evening)|sup)$/i;

/**
 * Deterministic intent & complexity classifier (zero extra LLM calls).
 */
export const classifyRequestIntent = (
  prompt: string,
  hasRagSnippets = false
): IntentClassification => {
  const lower = prompt.toLowerCase();

  if (hasRagSnippets || /\b(contract|agreement|policy|clause|document|pdf|uploaded|file|report|nda)\b/.test(lower)) {
    const complex = /\b(compare|reconcile|audit|multi|across|contradict|analy[sz]e|comprehensive|risk)\b/.test(lower);
    return { templateId: 'document_rag', complexity: complex ? 'complex' : 'standard' };
  }

  if (/\b(create\s+invoice|generate\s+invoice|send\s+reminder|delete|update\s+record|execute|run\s+workflow)\b/.test(lower)) {
    return { templateId: 'tool_assistant', complexity: 'standard' };
  }

  if (/\b(gst|gstin|cgst|sgst|igst|hsn|tax|invoice|ledger|reconcil|anomal|gaap|ifrs|audit|var|sharpe|runway)\b/.test(lower)) {
    const complex = /\b(audit|anomal|reconcil|forecast|multi|var|sharpe|sensitivity|comprehensive)\b/.test(lower) || prompt.length > 260;
    return { templateId: 'invoice_compliance', complexity: complex ? 'complex' : 'standard' };
  }

  return {
    templateId: 'general_finance',
    complexity: prompt.length > 350 ? 'complex' : 'standard',
  };
};

/**
 * Deterministic model routing using existing configured Gemini models.
 */
export const selectChatModels = (
  complexity: RequestComplexity,
  modelFast: string,
  modelExtract: string
): string[] => {
  if (complexity === 'complex') {
    return Array.from(new Set([modelExtract, modelFast]));
  }
  return Array.from(new Set([modelFast, modelExtract]));
};

export const formatWorkspaceContext = (ctx?: WorkspaceContextData): string => {
  if (!ctx) return 'No workspace telemetry supplied.';

  const lines: string[] = [
    `Organization: ${ctx.orgName || 'Active Workspace'} (${ctx.orgPlan || 'Standard'})`,
    `Active UI Module: ${ctx.activeModule || 'Workspace Dashboard'}`,
    `Live Metrics: ${ctx.totalInvoices ?? 0} invoices ($${Number(ctx.totalRevenue || 0).toFixed(2)} total billed, ${ctx.pendingInvoices ?? 0} pending/review), ${ctx.totalClients ?? 0} clients, ${ctx.documentsCount ?? 0} vault documents, ${ctx.activeWorkflows ?? 0} active workflows.`,
  ];

  if (ctx.recentInvoices && ctx.recentInvoices.length > 0) {
    const invSummary = ctx.recentInvoices
      .slice(0, 8)
      .map(
        (i) =>
          `${i.invoice_number || 'INV'} | ${i.vendor_name || 'Vendor'} | $${Number(i.total_amount || 0).toFixed(2)} | ${i.status || 'unknown'} | ${i.invoice_date || 'N/A'}`
      )
      .join('; ');
    lines.push(`Recent Invoices: ${invSummary}`);
  }

  if (ctx.recentClients && ctx.recentClients.length > 0) {
    const cliSummary = ctx.recentClients
      .slice(0, 8)
      .map((c) => `${c.name || 'Client'} (${c.status || 'active'}${c.industry ? `, ${c.industry}` : ''})`)
      .join('; ');
    lines.push(`Recent Clients: ${cliSummary}`);
  }

  if (ctx.recentWorkflows && ctx.recentWorkflows.length > 0) {
    const wfSummary = ctx.recentWorkflows
      .slice(0, 6)
      .map((w) => `${w.name || 'Workflow'} [${w.status || 'active'}]`)
      .join('; ');
    lines.push(`Workflows: ${wfSummary}`);
  }

  return lines.join('\n');
};

const formatRagSnippets = (snippets?: RetrievedDocumentSnippet[]): string | null => {
  if (!snippets || snippets.length === 0) return null;
  return snippets
    .slice(0, 6)
    .map((s, idx) => {
      const pageLabel = s.pageNumber ? `page ${s.pageNumber}` : 'page N/A';
      const sectionLabel = s.section ? `, section: ${s.section}` : '';
      return `[Source ${idx + 1}: ${s.documentName} (id=${s.documentId}, ${pageLabel}${sectionLabel})]\n${s.snippet}`;
    })
    .join('\n\n');
};

export const buildConversationContents = (
  currentPrompt: string,
  contextBlock: string,
  history?: ChatTurnInput[],
  ragBlock?: string | null
): ProviderMessage[] => {
  const contents: ProviderMessage[] = [];

  if (Array.isArray(history) && history.length > 0) {
    const recent = history
      .filter((t) => t && typeof t.content === 'string' && t.content.trim().length > 0)
      .slice(-8);

    for (const turn of recent) {
      const normalizedRole: 'user' | 'model' = turn.role === 'user' ? 'user' : 'model';
      if (contents.length === 0 && normalizedRole !== 'user') continue;
      const safeText = sanitizeUntrustedText(turn.content).slice(0, 2000);
      if (!safeText) continue;

      const lastMsg = contents[contents.length - 1];
      if (lastMsg && lastMsg.role === normalizedRole && lastMsg.parts[0]?.text) {
        lastMsg.parts[0].text += `\n\n${safeText}`;
      } else {
        contents.push({
          role: normalizedRole,
          parts: [{ text: safeText }],
        });
      }
    }

    if (contents.length > 0 && contents[contents.length - 1].role === 'user') {
      contents.pop();
    }
  }

  const sections = [wrapUntrustedBlock('workspace_context', contextBlock)];
  if (ragBlock) {
    sections.push(wrapUntrustedBlock('retrieved_documents', ragBlock));
  }
  sections.push(wrapUntrustedBlock('user_query', currentPrompt));

  contents.push({
    role: 'user',
    parts: [{ text: sections.join('\n\n') }],
  });

  return contents;
};

/**
 * Central AI Command Orchestrator:
 * RBAC check -> Input guardrails -> Intent & Prompt -> Context Assembly -> Model Router -> Provider -> Output Guardrails -> Redacted Audit Log.
 */
export const runAICommand = async (
  input: OrchestratorCommandInput
): Promise<OrchestratorCommandResult> => {
  const started = Date.now();
  const correlationId = input.correlationId || newCorrelationId();
  const orgId = input.user?.orgId || 'global';
  const provider = input.provider || defaultAiProvider;

  if (input.user && !hasPermission(input.user.role, 'ai.chat')) {
    logAiEvent('warn', 'ai.command.forbidden', {
      correlationId,
      orgId,
      role: input.user.role,
    });
    throw new AIProviderError('Insufficient permissions for AI assistant.', 'AUTH_ERROR', 403);
  }

  const validation = validateChatInput(input.prompt, input.user?.orgId);
  if (!validation.ok) {
    logAiEvent('warn', 'ai.command.guardrail_blocked', {
      correlationId,
      orgId,
      reason: validation.reason,
    });
    void recordAiAuditTrace({
      correlationId,
      orgId,
      userId: input.user?.id,
      intent: validation.reason || 'guardrail_blocked',
      promptVersion: 'guardrail',
      modelUsed: 'none',
      latencyMs: Date.now() - started,
      status: 'BLOCKED',
    });
    return {
      reply: validation.rejectionMessage!,
      correlationId,
      promptVersion: 'guardrail',
      templateId: 'general_finance',
      modelUsed: 'none',
      fallbackTriggered: false,
      latencyMs: Date.now() - started,
      blockedByGuardrail: true,
    };
  }

  const cleanPrompt = validation.cleanPrompt;

  if (GREETING_PATTERN.test(cleanPrompt)) {
    return {
      reply:
        'Greetings. I am Aegis AI, your institutional finance operating system co-pilot. How may I assist you today with your invoices, ledger reconciliation, cash flow, CRM pipeline, or financial analysis?',
      correlationId,
      promptVersion: 'greeting-local',
      templateId: 'general_finance',
      modelUsed: 'local',
      fallbackTriggered: false,
      latencyMs: Date.now() - started,
      blockedByGuardrail: false,
    };
  }

  const permit = await checkGeminiPermit({ orgId, containsSensitiveInvoiceData: true });
  if (!permit.allowed) {
    logAiEvent('warn', 'ai.command.quota_blocked', {
      correlationId,
      orgId,
      reason: permit.reason,
    });
    throw new AIProviderError(`AI request temporarily paused: ${permit.reason || 'rate/quota limit reached'}`, 'RATE_LIMIT', 429);
  }

  let effectiveRagSnippets = input.ragSnippets;
  let ragSources: RagRetrievalOutput['sources'] = (input.ragSnippets || []).map((s) => ({
    documentId: s.documentId,
    documentName: s.documentName,
    pageNumber: s.pageNumber ?? null,
    section: s.section ?? null,
    similarity: 1,
  }));

  if (!effectiveRagSnippets && isRagEnabled() && input.user && shouldRunRagRetrieval(cleanPrompt)) {
    const ragOut = await retrieveRelevantDocumentChunks({
      orgId,
      userRole: input.user.role,
      query: cleanPrompt,
      provider,
    });
    if (ragOut.snippets.length > 0) {
      effectiveRagSnippets = ragOut.snippets;
      ragSources = ragOut.sources;
    }
  }

  const hasRag = Boolean(effectiveRagSnippets && effectiveRagSnippets.length > 0);
  const { templateId, complexity } = classifyRequestIntent(cleanPrompt, hasRag);
  const template = getPromptTemplate(templateId);
  const cfg = getGeminiCostConfig();
  const modelsToTry = selectChatModels(complexity, cfg.modelFast, cfg.modelExtract);
  const breaker = input.circuitBreaker || defaultModelCircuitBreaker;
  const cache = input.cacheAdapter || defaultResponseCacheAdapter;

  // Scoped AI Response Cache: stateless single-turn non-tool queries only
  const canUseResponseCache =
    isAiResponseCacheEnabled() &&
    (!input.history || input.history.length === 0) &&
    templateId !== 'tool_assistant' &&
    !input.ragSnippets;

  let responseCacheKey: string | null = null;
  if (canUseResponseCache) {
    const { wsVersion, docVersion } = await cache.getVersions(orgId);
    responseCacheKey = buildAiResponseCacheKey({
      orgId,
      userId: input.user?.id,
      role: input.user?.role,
      wsVersion,
      docVersion,
      model: modelsToTry[0],
      promptVersion: template.version,
      templateId,
      activeModule: input.context?.activeModule,
      prompt: cleanPrompt,
    });

    const cachedReply = await cache.getJson<CachedAiReplyPayload>(responseCacheKey);
    if (cachedReply?.reply) {
      logAiEvent('info', 'ai.command.cache_hit', {
        correlationId,
        orgId,
        templateId,
        promptVersion: cachedReply.promptVersion || template.version,
        modelUsed: cachedReply.modelUsed || modelsToTry[0],
        latencyMs: Date.now() - started,
      });
      void recordAiAuditTrace({
        correlationId,
        orgId,
        userId: input.user?.id,
        intent: templateId,
        promptVersion: cachedReply.promptVersion || template.version,
        modelUsed: cachedReply.modelUsed || modelsToTry[0],
        ragUsed: Boolean(cachedReply.ragUsed),
        cacheHit: true,
        latencyMs: Date.now() - started,
        status: 'OK',
      });
      return {
        reply: validateAndSanitizeOutput(cachedReply.reply),
        correlationId,
        promptVersion: cachedReply.promptVersion || template.version,
        templateId,
        modelUsed: cachedReply.modelUsed || modelsToTry[0],
        fallbackTriggered: false,
        latencyMs: Date.now() - started,
        blockedByGuardrail: false,
        ragUsed: Boolean(cachedReply.ragUsed),
        cacheHit: true,
        sources: cachedReply.sources || [],
      };
    }
  }

  const contextBlock = formatWorkspaceContext(input.context);
  const ragBlock = formatRagSnippets(effectiveRagSnippets);
  const contents = buildConversationContents(cleanPrompt, contextBlock, input.history, ragBlock);

  logAiEvent('info', 'ai.command.dispatch', {
    correlationId,
    orgId,
    templateId,
    promptVersion: template.version,
    complexity,
    primaryModel: modelsToTry[0],
    hasRag,
  });

  const release = trackGeminiSlotStart();
  let lastError: AIProviderError | null = null;

  try {
    for (let i = 0; i < modelsToTry.length; i++) {
      const model = modelsToTry[i];
      if (!breaker.canExecute(model)) {
        logAiEvent('warn', 'ai.command.circuit_open_skip', {
          correlationId,
          orgId,
          model,
          state: breaker.getState(model),
        });
        continue;
      }

      try {
        const res = await provider.generateText({
          model,
          systemInstruction: template.systemInstruction,
          contents,
        });

        breaker.recordSuccess(model);
        await recordGeminiUsage(orgId, res.usage?.totalTokens ?? 800);
        const safeReply = validateAndSanitizeOutput(res.text);

        if (responseCacheKey) {
          await cache.setJson(
            responseCacheKey,
            {
              reply: safeReply,
              modelUsed: model,
              promptVersion: template.version,
              templateId,
              ragUsed: hasRag,
              sources: ragSources,
            } satisfies CachedAiReplyPayload,
            getAiResponseCacheTtlSeconds()
          );
        }

        logAiEvent('info', 'ai.command.completed', {
          correlationId,
          orgId,
          templateId,
          promptVersion: template.version,
          modelUsed: model,
          fallbackTriggered: i > 0,
          cacheHit: false,
          latencyMs: Date.now() - started,
          totalTokens: res.usage?.totalTokens ?? null,
        });
        void recordAiAuditTrace({
          correlationId,
          orgId,
          userId: input.user?.id,
          intent: templateId,
          promptVersion: template.version,
          modelUsed: model,
          ragUsed: hasRag,
          cacheHit: false,
          latencyMs: Date.now() - started,
          status: 'OK',
        });

        return {
          reply: safeReply,
          correlationId,
          promptVersion: template.version,
          templateId,
          modelUsed: model,
          fallbackTriggered: i > 0,
          latencyMs: Date.now() - started,
          blockedByGuardrail: false,
          ragUsed: hasRag,
          cacheHit: false,
          sources: ragSources,
        };
      } catch (err) {
        const categorized = err instanceof AIProviderError ? err : new AIProviderError(String(err), 'UNKNOWN');
        lastError = categorized;
        breaker.recordFailure(model, categorized.retryable);
        logAiEvent('warn', 'ai.command.model_error', {
          correlationId,
          orgId,
          model,
          category: categorized.category,
          retryable: categorized.retryable,
        });

        // Do not waste fallback calls on client validation or auth errors
        if (!categorized.retryable) {
          throw categorized;
        }
      }
    }

    throw (
      lastError ||
      new AIProviderError('All configured AI models are temporarily unavailable (circuit open).', 'TRANSIENT', 503)
    );
  } finally {
    release();
  }
};

export interface DocumentClassificationResult {
  documentType: string;
  confidence: number;
}

/**
 * Centralized document classification routed through the AI provider & cost controls.
 */
export const classifyDocumentWithAI = async (
  base64Data: string,
  mimeType: string,
  orgId = 'global',
  provider: AIProvider = defaultAiProvider
): Promise<DocumentClassificationResult> => {
  const permit = await checkGeminiPermit({ orgId, containsSensitiveInvoiceData: true });
  if (!permit.allowed) {
    logAiEvent('warn', 'ai.classify.skipped', { orgId, reason: permit.reason });
    return { documentType: 'Unknown', confidence: 0.25 };
  }

  const cfg = getGeminiCostConfig();
  const release = trackGeminiSlotStart();
  try {
    const prompt =
      'You are an accounting document classifier. Classify into Invoice, Receipt, Purchase Order, Quotation, Delivery Challan, Contract, Other, or Unknown. Respond ONLY with JSON: {"documentType": "Invoice", "confidence": 0.95}';

    const res = await provider.generateText({
      model: cfg.modelFast,
      contents: [
        {
          role: 'user',
          parts: [{ text: prompt }, { inlineData: { data: base64Data, mimeType } }],
        },
      ],
      responseMimeType: 'application/json',
    });

    await recordGeminiUsage(orgId, res.usage?.totalTokens ?? 600);
    let textResponse = res.text.trim();
    if (textResponse.startsWith('```json')) {
      textResponse = textResponse.replace(/```json/g, '').replace(/```/g, '').trim();
    } else if (textResponse.startsWith('```')) {
      textResponse = textResponse.replace(/```/g, '').trim();
    }
    const result = JSON.parse(textResponse);
    return {
      documentType: result.documentType || 'Unknown',
      confidence: typeof result.confidence === 'number' ? result.confidence : 0.75,
    };
  } catch (error) {
    logAiEvent('warn', 'ai.classify.fallback', {
      orgId,
      error: (error as Error).message,
    });
    return { documentType: 'Unknown', confidence: 0.25 };
  } finally {
    release();
  }
};
