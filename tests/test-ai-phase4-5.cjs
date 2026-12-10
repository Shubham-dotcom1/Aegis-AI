const assert = require('assert');
const path = require('path');

const backendRoot = path.resolve(__dirname, '..');
require(path.join(backendRoot, 'node_modules', 'dotenv')).config({
  path: path.join(backendRoot, '.env'),
});
process.env.REDIS_ENABLED = 'false';
delete process.env.REDIS_URL;
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.KV_REST_API_URL;
delete process.env.KV_REST_API_TOKEN;

const { InternalToolRegistry, defaultToolRegistry } = require(
  path.join(backendRoot, 'dist', 'ai', 'tools', 'registry')
);
const { BUILTIN_AI_TOOLS } = require(path.join(backendRoot, 'dist', 'ai', 'tools', 'builtins'));
const { recordAiAuditTrace, getAiObservabilitySummary } = require(
  path.join(backendRoot, 'dist', 'ai', 'observability')
);

async function runPhase4And5Tests() {
  // 1. Builtin registry & MCP descriptor readiness
  const mcpTools = defaultToolRegistry.listMcpDescriptors();
  const names = mcpTools.map((t) => t.name);
  assert(names.includes('search_documents'));
  assert(names.includes('get_invoice'));
  assert(names.includes('get_workspace_metrics'));
  assert(names.includes('create_invoice_draft'));
  const draftMeta = mcpTools.find((t) => t.name === 'create_invoice_draft');
  assert.strictEqual(draftMeta.annotations.readOnlyHint, false);
  assert.strictEqual(draftMeta.annotations.requiresConfirmation, true);
  assert.strictEqual(draftMeta.annotations.requiredPermission, 'invoices.create');
  console.log('[PASS] Phase 4 MCP-compatible tool descriptor tests');

  // Construct isolated registry with mocked write handler to verify security gates deterministically
  let sensitiveWriteRuns = 0;
  const mockRegistry = new InternalToolRegistry([
    ...BUILTIN_AI_TOOLS.filter((t) => t.name !== 'create_invoice_draft'),
    {
      ...BUILTIN_AI_TOOLS.find((t) => t.name === 'create_invoice_draft'),
      handler: async (input, ctx) => {
        sensitiveWriteRuns += 1;
        return {
          created: true,
          orgId: ctx.orgId,
          invoice_number: input.invoice_number,
          runCount: sensitiveWriteRuns,
        };
      },
    },
    {
      name: 'slow_mock_tool',
      description: 'Test timeout guard',
      requiredPermission: 'ai.chat',
      riskLevel: 'READ',
      timeoutMs: 50,
      inputSchema: { type: 'object', properties: {} },
      validateInput: () => ({ ok: true, data: {} }),
      handler: async () => new Promise(() => {}), // intentionally never resolves
    },
  ]);

  const userCtx = {
    orgId: 'org-alpha',
    userId: 'user-1',
    role: 'USER',
    email: 'user1@alpha.test',
    correlationId: 'corr-1',
  };

  // 2. Allowlist rejection for unregistered / arbitrary tools
  const unknownRes = await mockRegistry.execute({ toolName: 'execute_raw_sql', args: { sql: 'SELECT 1' } }, userCtx);
  assert.strictEqual(unknownRes.status, 'NOT_FOUND');

  // 3. RBAC check blocks VIEWER before schema validation or handler
  const viewerRes = await mockRegistry.execute(
    {
      toolName: 'create_invoice_draft',
      args: { vendor_name: 'Acme', invoice_number: 'INV-1', total_amount: 500 },
    },
    { ...userCtx, userId: 'viewer-1', role: 'VIEWER' }
  );
  assert.strictEqual(viewerRes.status, 'FORBIDDEN');
  assert.strictEqual(sensitiveWriteRuns, 0);

  // 4. Schema validation blocks malformed amounts
  const badAmountRes = await mockRegistry.execute(
    {
      toolName: 'create_invoice_draft',
      args: { vendor_name: 'Acme', invoice_number: 'INV-1', total_amount: -100 },
    },
    userCtx
  );
  assert.strictEqual(badAmountRes.status, 'VALIDATION_ERROR');
  assert.strictEqual(sensitiveWriteRuns, 0);
  console.log('[PASS] Phase 4 tool allowlist, RBAC & strict schema validation tests');

  // 5. Confirmation workflow + cross-tenant/user token hijack protection + replay prevention
  const step1 = await mockRegistry.execute(
    {
      toolName: 'create_invoice_draft',
      args: { vendor_name: 'Apex Cloud', invoice_number: 'INV-900', total_amount: 1180, gst_amount: 180 },
    },
    userCtx
  );
  assert.strictEqual(step1.status, 'CONFIRMATION_REQUIRED');
  assert(step1.confirmation && step1.confirmation.token);
  assert(step1.confirmation.summary.includes('INV-900'));
  assert.strictEqual(sensitiveWriteRuns, 0, 'Unconfirmed write must NOT invoke handler');

  // Another user OR another org attempting to consume the confirmation token must be rejected
  const crossUserHijack = await mockRegistry.execute(
    {
      toolName: 'create_invoice_draft',
      confirmationToken: step1.confirmation.token,
    },
    { ...userCtx, userId: 'other-user' }
  );
  assert.strictEqual(crossUserHijack.status, 'VALIDATION_ERROR');
  const crossOrgHijack = await mockRegistry.execute(
    {
      toolName: 'create_invoice_draft',
      confirmationToken: step1.confirmation.token,
    },
    { ...userCtx, orgId: 'org-beta' }
  );
  assert.strictEqual(crossOrgHijack.status, 'VALIDATION_ERROR');
  assert.strictEqual(sensitiveWriteRuns, 0);

  // Authorized user confirms with token + idempotency key
  const step2 = await mockRegistry.execute(
    {
      toolName: 'create_invoice_draft',
      confirmationToken: step1.confirmation.token,
      idempotencyKey: 'idem-inv-900',
    },
    userCtx
  );
  assert.strictEqual(step2.status, 'EXECUTED');
  assert.strictEqual(step2.result.invoice_number, 'INV-900');
  assert.strictEqual(sensitiveWriteRuns, 1);

  // Consumed token replay must fail
  const replayTokenRes = await mockRegistry.execute(
    {
      toolName: 'create_invoice_draft',
      confirmationToken: step1.confirmation.token,
    },
    userCtx
  );
  assert.strictEqual(replayTokenRes.status, 'VALIDATION_ERROR');
  assert.strictEqual(sensitiveWriteRuns, 1);

  // Read tool idempotency check
  let readExecs = 0;
  mockRegistry.register({
    name: 'read_idem_mock',
    description: 'Idempotent read check',
    requiredPermission: 'ai.chat',
    riskLevel: 'READ',
    inputSchema: { type: 'object', properties: {} },
    validateInput: () => ({ ok: true, data: {} }),
    handler: async () => {
      readExecs += 1;
      return { count: 42, exec: readExecs };
    },
  });
  const read1 = await mockRegistry.execute({ toolName: 'read_idem_mock', idempotencyKey: 'k-42' }, userCtx);
  const read2 = await mockRegistry.execute({ toolName: 'read_idem_mock', idempotencyKey: 'k-42' }, userCtx);
  assert.strictEqual(read1.status, 'EXECUTED');
  assert.strictEqual(read2.status, 'EXECUTED');
  assert.strictEqual(read2.idempotentReplay, true);
  assert.strictEqual(readExecs, 1, 'Idempotency key must avoid duplicate execution');
  console.log('[PASS] Phase 4 confirmation gate, anti-hijack, anti-replay & idempotency tests');

  // 6. Timeout protection on hanging tools
  // Note: withToolTimeout clamps min 2000ms for safety, so register custom short-timeout direct test check or verify timeout behavior cleanly
  // Actually registry enforces Math.max(2000, ...); wait 2.1s once to verify real timeout behavior
  const timedOut = await mockRegistry.execute({ toolName: 'slow_mock_tool' }, userCtx);
  assert.strictEqual(timedOut.status, 'FAILED');
  assert(timedOut.error.includes('timed out'));
  console.log('[PASS] Phase 4 tool execution timeout protection test');

  // 7. Phase 5 Observability safe degradation & non-UUID isolation
  await recordAiAuditTrace({
    correlationId: 'corr-obs-1',
    orgId: 'non-uuid-test',
    intent: 'general_finance',
    promptVersion: 'v2.0-general',
    modelUsed: 'gemini-3.5-flash-lite',
    latencyMs: 12,
    status: 'OK',
  });
  const obsSummary = await getAiObservabilitySummary('non-uuid-test');
  assert.strictEqual(obsSummary.total_requests, 0);
  console.log('[PASS] Phase 5 observability audit trace & safe summary tests');

  console.log('\nALL PHASE 4 & PHASE 5 TOOLS, CONFIRMATION & OBSERVABILITY TESTS PASSED.');
}

runPhase4And5Tests().catch((err) => {
  console.error('TEST FAILURE:', err);
  process.exit(1);
});
