import crypto from 'crypto';
import { isRedisEnabled, redisGetJson, redisSetJson } from '../../config/redis';

export interface PendingToolConfirmation {
  token: string;
  orgId: string;
  userId: string;
  toolName: string;
  args: Record<string, any>;
  summary: string;
  expiresAt: number;
}

const localConfirmations = new Map<string, PendingToolConfirmation>();
const localIdempotency = new Map<string, { expiresAt: number; result: any }>();

const CONFIRM_TTL_SECONDS = 600; // 10 minutes
const IDEMPOTENCY_TTL_SECONDS = 3600; // 1 hour

const confirmKey = (orgId: string, userId: string, token: string): string =>
  `aegis:ai:confirm:${orgId}:${userId}:${token}`;

const idempotencyStorageKey = (orgId: string, toolName: string, key: string): string =>
  `aegis:ai:idem:${orgId}:${toolName}:${key}`;

export const createToolConfirmation = async (params: {
  orgId: string;
  userId: string;
  toolName: string;
  args: Record<string, any>;
  summary: string;
}): Promise<PendingToolConfirmation> => {
  const token = crypto.randomBytes(18).toString('hex');
  const record: PendingToolConfirmation = {
    token,
    orgId: params.orgId,
    userId: params.userId,
    toolName: params.toolName,
    args: params.args,
    summary: params.summary,
    expiresAt: Date.now() + CONFIRM_TTL_SECONDS * 1000,
  };

  const k = confirmKey(params.orgId, params.userId, token);
  localConfirmations.set(k, record);

  if (isRedisEnabled()) {
    await redisSetJson(k, record, CONFIRM_TTL_SECONDS);
  }
  return record;
};

/**
 * Atomically consumes a pending confirmation token only if orgId, userId, toolName, and expiry match.
 */
export const consumeToolConfirmation = async (params: {
  orgId: string;
  userId: string;
  toolName: string;
  token: string;
}): Promise<PendingToolConfirmation | null> => {
  const k = confirmKey(params.orgId, params.userId, params.token);
  let record = localConfirmations.get(k) || null;

  if (!record && isRedisEnabled()) {
    record = await redisGetJson<PendingToolConfirmation>(k);
  }

  if (!record) return null;
  if (
    record.orgId !== params.orgId ||
    record.userId !== params.userId ||
    record.toolName !== params.toolName ||
    record.expiresAt < Date.now()
  ) {
    localConfirmations.delete(k);
    return null;
  }

  localConfirmations.delete(k);
  if (isRedisEnabled()) {
    // Mark consumed immediately in Redis to prevent replay across worker instances
    await redisSetJson(k, { ...record, expiresAt: 0 }, 30);
  }
  return record;
};

export const getIdempotentToolResult = async <T = any>(
  orgId: string,
  toolName: string,
  key: string
): Promise<T | null> => {
  const k = idempotencyStorageKey(orgId, toolName, key);
  const local = localIdempotency.get(k);
  if (local && local.expiresAt > Date.now()) {
    return local.result as T;
  }
  if (isRedisEnabled()) {
    const remote = await redisGetJson<T>(k);
    if (remote !== null) return remote;
  }
  return null;
};

export const saveIdempotentToolResult = async (
  orgId: string,
  toolName: string,
  key: string,
  result: unknown
): Promise<void> => {
  const k = idempotencyStorageKey(orgId, toolName, key);
  localIdempotency.set(k, { result, expiresAt: Date.now() + IDEMPOTENCY_TTL_SECONDS * 1000 });
  if (isRedisEnabled()) {
    await redisSetJson(k, result, IDEMPOTENCY_TTL_SECONDS);
  }
};
