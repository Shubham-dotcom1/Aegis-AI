const assert = require('assert');
const path = require('path');

const backendRoot = path.resolve(__dirname, '..');
require(path.join(backendRoot, 'node_modules', 'dotenv')).config({
  path: path.join(backendRoot, '.env'),
});

const { chunkDocumentPages, normalizeDocumentText } = require(
  path.join(backendRoot, 'dist', 'ai', 'rag', 'chunker')
);
const { embedTextsWithCache } = require(path.join(backendRoot, 'dist', 'ai', 'rag', 'embeddings'));
const { retrieveRelevantDocumentChunks, shouldRunRagRetrieval } = require(
  path.join(backendRoot, 'dist', 'ai', 'rag', 'retriever')
);
const { indexDocumentForRag } = require(path.join(backendRoot, 'dist', 'ai', 'rag', 'indexer'));
const { runAICommand } = require(path.join(backendRoot, 'dist', 'ai', 'orchestrator'));

async function runPhase2Tests() {
  // 1. Text normalization & structure-aware page chunking
  const dirtyText = '  PAYMENT TERMS\r\n\r\nNet 30 days from invoice receipt.\u0000\n\n\nLate fees apply at 1.5% monthly. ';
  const clean = normalizeDocumentText(dirtyText);
  assert(!clean.includes('\u0000'), 'Control chars must be stripped during normalization');

  const samplePages = [
    {
      page_number: 1,
      full_text: [
        'PAYMENT TERMS',
        '',
        'All vendor invoices under the Master Services Agreement are payable Net 30 days.',
        '',
        'Section 2: Termination Clause',
        '',
        'Either party may terminate upon 45 days written notice without penalty.',
      ].join('\n'),
    },
    {
      page_number: 2,
      full_text: 'CONFIDENTIALITY SCHEDULE\n\n'.concat('Confidential data handling rules. '.repeat(45)),
    },
  ];

  const chunks = chunkDocumentPages(samplePages, { targetChars: 350, overlapChars: 60 });
  assert(chunks.length >= 3, 'Multi-page text should split cleanly into multiple chunks');
  assert.strictEqual(chunks[0].pageNumber, 1);
  assert.strictEqual(chunks[0].sectionTitle, 'PAYMENT TERMS');
  assert(chunks.every((c) => /^[a-f0-9]{64}$/.test(c.contentHash)), 'Each chunk must carry a SHA-256 contentHash');
  console.log('[PASS] Phase 2 structure-aware chunker & provenance tests');

  // 2. RAG trigger intent & feature flag off by default
  assert.strictEqual(shouldRunRagRetrieval('Find our vendor agreement and explain payment terms'), true);
  assert.strictEqual(shouldRunRagRetrieval('What is our total revenue this month?'), false);

  const prevRagFlag = process.env.RAG_ENABLED;
  process.env.RAG_ENABLED = 'false';
  const disabledIndex = await indexDocumentForRag({ orgId: 'org-1', documentId: 'doc-1' });
  assert.strictEqual(disabledIndex.status, 'SKIPPED_DISABLED');
  const disabledRet = await retrieveRelevantDocumentChunks({
    orgId: 'org-1',
    userRole: 'USER',
    query: 'Explain vendor contract payment terms',
  });
  assert.strictEqual(disabledRet.ragAttempted, false);
  assert.strictEqual(disabledRet.snippets.length, 0);
  if (prevRagFlag === undefined) delete process.env.RAG_ENABLED;
  else process.env.RAG_ENABLED = prevRagFlag;
  console.log('[PASS] Phase 2 feature flag guard tests');

  // 3. Embedding deduplication (identical strings share single provider vector slot)
  let providerCalls = 0;
  let embeddedBatchCount = 0;
  const mockEmbedProvider = {
    name: 'mock-embed',
    async generateText() {
      return { text: 'OK', model: 'mock', latencyMs: 1 };
    },
    async embedTexts(req) {
      providerCalls += 1;
      embeddedBatchCount += req.texts.length;
      return req.texts.map(() => new Array(768).fill(0.05));
    },
  };

  const embOut = await embedTextsWithCache({
    texts: ['Net 30 payment clause', 'Net 30 payment clause', 'Termination notice 45 days'],
    orgId: 'org-test',
    provider: mockEmbedProvider,
  });
  assert.strictEqual(embOut.vectors.length, 3);
  assert.strictEqual(embOut.vectors[0].length, 768);
  assert.strictEqual(providerCalls, 1, 'Unique uncached strings should batch into one call');
  assert.strictEqual(embeddedBatchCount, 2, 'Duplicate text within batch must be deduplicated before embedding');
  console.log('[PASS] Phase 2 batch embedding deduplication tests');

  // 4. Tenant isolation & RBAC enforcement BEFORE vector search
  let searchInvoked = false;
  const forbiddenOut = await retrieveRelevantDocumentChunks({
    orgId: 'org-alpha',
    userRole: 'UNKNOWN_ROLE',
    query: 'Find vendor contract terms',
    provider: mockEmbedProvider,
    forceEnabledForTest: true,
    searchFn: async () => {
      searchInvoked = true;
      return [];
    },
  });
  assert.strictEqual(searchInvoked, false, 'Unauthorized role must be blocked BEFORE vector search');
  assert.strictEqual(forbiddenOut.snippets.length, 0);

  let searchedOrgId = null;
  const matchedOut = await retrieveRelevantDocumentChunks({
    orgId: 'org-alpha',
    userRole: 'VIEWER',
    query: 'What are the vendor agreement payment terms?',
    provider: mockEmbedProvider,
    forceEnabledForTest: true,
    searchFn: async (args) => {
      searchedOrgId = args.orgId;
      return [
        {
          chunk_id: 'chunk-1',
          document_id: 'doc-uuid-1234',
          document_type: 'Contract',
          storage_key: 'org-alpha/vendor-msa.pdf',
          page_number: 3,
          section_title: 'Payment Terms',
          content: 'Invoices are payable Net 30 days.\u0000',
          metadata: { document_name: 'Vendor_MSA_2026.pdf' },
          similarity: 0.91,
        },
      ];
    },
  });
  assert.strictEqual(searchedOrgId, 'org-alpha', 'Vector RPC must receive verified orgId strictly');
  assert.strictEqual(matchedOut.sources.length, 1);
  assert.strictEqual(matchedOut.sources[0].documentName, 'Vendor_MSA_2026.pdf');
  assert.strictEqual(matchedOut.sources[0].pageNumber, 3);
  assert(!matchedOut.snippets[0].snippet.includes('\u0000'));
  console.log('[PASS] Phase 2 tenant-isolated vector search & permission gate tests');

  // 5. Orchestrator integration with RAG snippets & verified sources
  let seenSystemPrompt = '';
  let seenUserText = '';
  const ragCmdResult = await runAICommand({
    prompt: 'Explain the payment terms in our vendor agreement',
    user: { id: 'u1', orgId: 'org-alpha', role: 'USER' },
    ragSnippets: matchedOut.snippets,
    provider: {
      name: 'mock-llm',
      async generateText(req) {
        seenSystemPrompt = req.systemInstruction || '';
        seenUserText = req.contents[req.contents.length - 1].parts[0].text || '';
        return {
          text: 'According to **Vendor_MSA_2026.pdf** (page 3, Payment Terms), invoices are payable Net 30 days.',
          model: req.model,
          latencyMs: 10,
          usage: { totalTokens: 140 },
        };
      },
    },
  });
  assert.strictEqual(ragCmdResult.templateId, 'document_rag');
  assert.strictEqual(ragCmdResult.ragUsed, true);
  assert.strictEqual(ragCmdResult.sources.length, 1);
  assert(seenSystemPrompt.includes('retrieved_documents'), 'Document RAG prompt template must be selected');
  assert(seenUserText.includes('<retrieved_documents>'), 'Retrieved passages must be wrapped as untrusted block');
  console.log('[PASS] Phase 2 orchestrator RAG context assembly & citation tests');

  console.log('\nALL PHASE 2 RAG & TENANT ISOLATION TESTS PASSED.');
}

runPhase2Tests().catch((err) => {
  console.error('TEST FAILURE:', err);
  process.exit(1);
});
