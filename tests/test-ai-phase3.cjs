const assert = require('assert');
const path = require('path');

const backendRoot = path.resolve(__dirname, '..');
require(path.join(backendRoot, 'node_modules', 'dotenv')).config({
  path: path.join(backendRoot, '.env'),
});
// Keep Phase 3 mock tests fast & deterministic inside offline environments (Redis offline fallback is verified in run-all-tests.cjs)
process.env.REDIS_ENABLED = 'false';
delete process.env.REDIS_URL;
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.KV_REST_API_URL;
delete process.env.KV_REST_API_TOKEN;

const {
  buildAiResponseCacheKey,
  buildRagRetrievalCacheKey,
  bumpOrgDataVersion,
  getOrgDataVersion,
} = require(path.join(backendRoot, 'dist', 'ai', 'cache'));
const { ModelCircuitBreaker } = require(path.join(backendRoot, 'dist', 'ai', 'circuitBreaker'));
const { retrieveRelevantDocumentChunks } = require(
  path.join(backendRoot, 'dist', 'ai', 'rag', 'retriever')
);
const { runAICommand } = require(path.join(backendRoot, 'dist', 'ai', 'orchestrator'));

async function runPhase3Tests() {
  // 1. Permission- & Tenant-Scoped Cache Key Separation
  const kOrgA = buildAiResponseCacheKey({
    orgId: 'org-a',
    role: 'USER',
    wsVersion: 1,
    docVersion: 1,
    model: 'gemini-3.5-flash-lite',
    promptVersion: 'v2.0-general',
    templateId: 'general_finance',
    prompt: 'Summarize monthly revenue',
  });
  const kOrgB = buildAiResponseCacheKey({
    orgId: 'org-b',
    role: 'USER',
    wsVersion: 1,
    docVersion: 1,
    model: 'gemini-3.5-flash-lite',
    promptVersion: 'v2.0-general',
    templateId: 'general_finance',
    prompt: 'Summarize monthly revenue',
  });
  const kViewer = buildAiResponseCacheKey({
    orgId: 'org-a',
    role: 'VIEWER',
    wsVersion: 1,
    docVersion: 1,
    model: 'gemini-3.5-flash-lite',
    promptVersion: 'v2.0-general',
    templateId: 'general_finance',
    prompt: 'Summarize monthly revenue',
  });
  const kEpoch2 = buildAiResponseCacheKey({
    orgId: 'org-a',
    role: 'USER',
    wsVersion: 2,
    docVersion: 1,
    model: 'gemini-3.5-flash-lite',
    promptVersion: 'v2.0-general',
    templateId: 'general_finance',
    prompt: 'Summarize monthly revenue',
  });

  assert.notStrictEqual(kOrgA, kOrgB, 'Cache keys must separate organizations');
  assert.notStrictEqual(kOrgA, kViewer, 'Cache keys must separate permission scopes');
  assert.notStrictEqual(kOrgA, kEpoch2, 'Cache keys must advance with workspace data epoch');

  const ragK1 = buildRagRetrievalCacheKey({
    orgId: 'org-a',
    role: 'USER',
    docVersion: 1,
    ragVersion: 'rag-v1',
    topK: 5,
    minSimilarity: 0.35,
    query: 'Vendor payment terms',
  });
  const ragK2 = buildRagRetrievalCacheKey({
    orgId: 'org-a',
    role: 'VIEWER',
    docVersion: 1,
    ragVersion: 'rag-v1',
    topK: 5,
    minSimilarity: 0.35,
    query: 'Vendor payment terms',
  });
  assert.notStrictEqual(ragK1, ragK2, 'RAG retrieval cache must isolate permission scopes');
  console.log('[PASS] Phase 3 cache key tenant & permission separation tests');

  // 2. Scoped AI Response Cache Hit, Multi-turn Bypass & Epoch Invalidation
  const memStore = new Map();
  let wsEpoch = 1;
  let docEpoch = 1;
  const mockCacheAdapter = {
    async getJson(k) {
      return memStore.has(k) ? memStore.get(k) : null;
    },
    async setJson(k, v) {
      memStore.set(k, v);
    },
    async getVersions() {
      return { wsVersion: wsEpoch, docVersion: docEpoch };
    },
  };

  let llmCalls = 0;
  const countingProvider = {
    name: 'mock-count',
    async generateText(req) {
      llmCalls += 1;
      return {
        text: `Revenue summary call #${llmCalls}`,
        model: req.model,
        latencyMs: 5,
        usage: { totalTokens: 80 },
      };
    },
  };

  const prevFlag = process.env.AI_RESPONSE_CACHE_ENABLED;
  process.env.AI_RESPONSE_CACHE_ENABLED = 'true';

  const r1 = await runAICommand({
    prompt: 'Summarize our monthly billed revenue',
    user: { id: 'u1', orgId: 'org-a', role: 'USER' },
    provider: countingProvider,
    cacheAdapter: mockCacheAdapter,
  });
  assert.strictEqual(r1.cacheHit, false);
  assert.strictEqual(llmCalls, 1);

  const r2 = await runAICommand({
    prompt: 'Summarize our monthly billed revenue',
    user: { id: 'u1', orgId: 'org-a', role: 'USER' },
    provider: countingProvider,
    cacheAdapter: mockCacheAdapter,
  });
  assert.strictEqual(r2.cacheHit, true, 'Identical stateless query must hit cache');
  assert.strictEqual(r2.reply, 'Revenue summary call #1');
  assert.strictEqual(llmCalls, 1, 'Cached hit must not call provider');

  // Role isolation: VIEWER must not get USER cached entry
  const rViewer = await runAICommand({
    prompt: 'Summarize our monthly billed revenue',
    user: { id: 'u2', orgId: 'org-a', role: 'VIEWER' },
    provider: countingProvider,
    cacheAdapter: mockCacheAdapter,
  });
  assert.strictEqual(rViewer.cacheHit, false);
  assert.strictEqual(llmCalls, 2);

  // Multi-turn history must bypass stateless response cache
  const rHistory = await runAICommand({
    prompt: 'Summarize our monthly billed revenue',
    history: [{ role: 'user', content: 'Focus only on Q4' }],
    user: { id: 'u1', orgId: 'org-a', role: 'USER' },
    provider: countingProvider,
    cacheAdapter: mockCacheAdapter,
  });
  assert.strictEqual(rHistory.cacheHit, false);
  assert.strictEqual(llmCalls, 3);

  // Epoch invalidation when invoice data changes
  wsEpoch = 2;
  const rAfterMutation = await runAICommand({
    prompt: 'Summarize our monthly billed revenue',
    user: { id: 'u1', orgId: 'org-a', role: 'USER' },
    provider: countingProvider,
    cacheAdapter: mockCacheAdapter,
  });
  assert.strictEqual(rAfterMutation.cacheHit, false, 'Mutation epoch bump must invalidate stale reply');
  assert.strictEqual(llmCalls, 4);

  if (prevFlag === undefined) delete process.env.AI_RESPONSE_CACHE_ENABLED;
  else process.env.AI_RESPONSE_CACHE_ENABLED = prevFlag;
  console.log('[PASS] Phase 3 AI response cache hit, permission isolation & invalidation tests');

  // 3. RAG Retrieval Cache Hit & Doc Epoch Invalidation
  let ragSearchCalls = 0;
  const ragCacheStore = new Map();
  let mockDocVer = 1;
  const ragCacheAdapter = {
    async getJson(k) {
      return ragCacheStore.has(k) ? ragCacheStore.get(k) : null;
    },
    async setJson(k, v) {
      ragCacheStore.set(k, v);
    },
    async getDocVersion() {
      return mockDocVer;
    },
  };
  const mockEmbed = {
    name: 'mock-embed',
    async generateText() {
      return { text: 'OK', model: 'mock', latencyMs: 1 };
    },
    async embedTexts(req) {
      return req.texts.map(() => new Array(768).fill(0.02));
    },
  };
  const mockSearchFn = async () => {
    ragSearchCalls += 1;
    return [
      {
        chunk_id: 'c1',
        document_id: 'd1',
        document_type: 'Contract',
        storage_key: 'org-a/msa.pdf',
        page_number: 2,
        section_title: 'SLA',
        content: 'Uptime SLA is 99.9%.',
        metadata: { document_name: 'MSA.pdf' },
        similarity: 0.88,
      },
    ];
  };

  const rag1 = await retrieveRelevantDocumentChunks({
    orgId: 'org-a',
    userRole: 'USER',
    query: 'What is our vendor SLA?',
    provider: mockEmbed,
    searchFn: mockSearchFn,
    cacheAdapter: ragCacheAdapter,
    forceEnabledForTest: true,
  });
  assert.strictEqual(rag1.cacheHit, false);
  assert.strictEqual(ragSearchCalls, 1);

  const rag2 = await retrieveRelevantDocumentChunks({
    orgId: 'org-a',
    userRole: 'USER',
    query: 'What is our vendor SLA?',
    provider: mockEmbed,
    searchFn: mockSearchFn,
    cacheAdapter: ragCacheAdapter,
    forceEnabledForTest: true,
  });
  assert.strictEqual(rag2.cacheHit, true, 'Repeat RAG query must hit retrieval cache');
  assert.strictEqual(ragSearchCalls, 1, 'Cached RAG retrieval must skip DB RPC');

  mockDocVer = 2;
  const rag3 = await retrieveRelevantDocumentChunks({
    orgId: 'org-a',
    userRole: 'USER',
    query: 'What is our vendor SLA?',
    provider: mockEmbed,
    searchFn: mockSearchFn,
    cacheAdapter: ragCacheAdapter,
    forceEnabledForTest: true,
  });
  assert.strictEqual(rag3.cacheHit, false, 'Doc epoch bump must miss stale RAG retrieval cache');
  assert.strictEqual(ragSearchCalls, 2);

  // Also test local version counter bump helper works offline
  const vBefore = await getOrgDataVersion('org-offline', 'ws');
  const vAfter = await bumpOrgDataVersion('org-offline', 'ws');
  assert(vAfter > vBefore, 'bumpOrgDataVersion must monotonically increment');
  console.log('[PASS] Phase 3 RAG retrieval cache & O(1) epoch invalidation tests');

  // 4. Per-Model Circuit Breaker & Fast Fallback
  const breaker = new ModelCircuitBreaker({ failureThreshold: 2, cooldownMs: 60000 });
  breaker.recordFailure('gemini-3.5-flash-lite', false); // non-retryable 400 must not trip
  breaker.recordFailure('gemini-3.5-flash-lite', false);
  assert.strictEqual(breaker.getState('gemini-3.5-flash-lite'), 'CLOSED');

  breaker.recordFailure('gemini-3.5-flash-lite', true);
  breaker.recordFailure('gemini-3.5-flash-lite', true);
  assert.strictEqual(breaker.getState('gemini-3.5-flash-lite'), 'OPEN', 'Two transient failures must open circuit');

  const modelsAttempted = [];
  const cbResult = await runAICommand({
    prompt: 'Analyze monthly cash balance',
    user: { id: 'u1', orgId: 'org-cb', role: 'USER' },
    circuitBreaker: breaker,
    cacheAdapter: {
      async getJson() { return null; },
      async setJson() {},
      async getVersions() { return { wsVersion: 1, docVersion: 1 }; },
    },
    provider: {
      name: 'mock-cb',
      async generateText(req) {
        modelsAttempted.push(req.model);
        return {
          text: 'Healthy fallback response.',
          model: req.model,
          latencyMs: 5,
        };
      },
    },
  });
  assert.deepStrictEqual(
    modelsAttempted,
    ['gemini-3.5-flash'],
    'Open circuit on primary must skip directly to secondary model'
  );
  assert.strictEqual(cbResult.fallbackTriggered, true);
  assert.strictEqual(cbResult.modelUsed, 'gemini-3.5-flash');

  // Verify HALF_OPEN -> CLOSED recovery after cooldown
  const futureTime = Date.now() + 65000;
  assert.strictEqual(breaker.getState('gemini-3.5-flash-lite', futureTime), 'HALF_OPEN');
  assert.strictEqual(breaker.canExecute('gemini-3.5-flash-lite', futureTime), true);
  breaker.recordSuccess('gemini-3.5-flash-lite');
  assert.strictEqual(breaker.getState('gemini-3.5-flash-lite'), 'CLOSED');
  console.log('[PASS] Phase 3 per-model circuit breaker & recovery tests');

  console.log('\nALL PHASE 3 REDIS CACHE & ROUTING TESTS PASSED.');
}

runPhase3Tests().catch((err) => {
  console.error('TEST FAILURE:', err);
  process.exit(1);
});
