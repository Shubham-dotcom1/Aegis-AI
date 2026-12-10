# Frontend Preservation Boundary

During backend architecture phases (Phase 1 onward), the frontend repository (`AegisAI-Frontend-main`) is treated as **strictly read-only / off-limits**.

## Preserved Contracts

1. **`POST /api/v1/command-center`**
   - Accepts `{ prompt, active_module?, history? }`.
   - Returns `{ data: <ai_command_history row>, meta? }` (or `{ response, meta? }` if history insert degrades), matching the existing frontend contract (`res?.data?.response || res?.response`).
   - Returns `X-Correlation-Id` response header without breaking body parsing.

2. **`GET/DELETE /api/v1/command-center/history`**
   - Strictly `org_id`-scoped via `req.user!.orgId`.

3. **Authentication & RBAC Compatibility**
   - Regular workspace users (`role: 'USER'`) retain full access to `ai.chat`, `documents.*`, `invoices.*`, `financial_data.read`, and `reports.*` permissions so zero existing signed-up users are locked out.
   - `VIEWER` and `REVIEWER` roles remain read-only (`403 FORBIDDEN_PERMISSION` on write/upload/delete routes).
   - Admin portal (`/api/v1/sys-9x7k/*`) remains isolated under `requireAdmin`.

## Deferred UI Integration Notes (Not Implemented in Backend Phases)

When Phase 2 (RAG citations), Phase 4 (internal tool confirmations), and Phase 5 (observability dashboard) are surfaced later, the backend exposes additive fields and opt-in endpoints:
- `meta.sources[]`, `meta.rag_used`, `meta.cache_hit` on `POST /api/v1/command-center`
- `GET /api/v1/command-center/tools` and `POST /api/v1/command-center/tools/execute` (`confirmation.token` flow)
- `GET /api/v1/command-center/observability`

The existing frontend ignores unknown optional fields safely until UI integration is explicitly requested.
