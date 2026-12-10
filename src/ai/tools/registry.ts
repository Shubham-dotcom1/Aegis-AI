import { hasPermission } from '../../middleware/rbac';
import { logAiEvent } from '../logger';
import { BUILTIN_AI_TOOLS } from './builtins';
import {
  consumeToolConfirmation,
  createToolConfirmation,
  getIdempotentToolResult,
  saveIdempotentToolResult,
} from './confirmationStore';
import { McpToolDescriptor, toMcpToolDescriptor, ToolDefinition, ToolExecutionContext } from './types';

export interface ToolExecutionRequest {
  toolName: string;
  args?: Record<string, any>;
  confirmationToken?: string;
  idempotencyKey?: string;
}

export interface ToolExecutionResponse {
  status: 'EXECUTED' | 'CONFIRMATION_REQUIRED' | 'FORBIDDEN' | 'VALIDATION_ERROR' | 'NOT_FOUND' | 'FAILED';
  toolName: string;
  correlationId: string;
  result?: any;
  confirmation?: {
    token: string;
    summary: string;
    expiresAt: number;
  };
  error?: string;
  idempotentReplay?: boolean;
}

const withToolTimeout = async <T>(promise: Promise<T>, timeoutMs: number): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Tool execution timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

export class InternalToolRegistry {
  private readonly tools = new Map<string, ToolDefinition<any, any>>();

  constructor(initialTools: ToolDefinition<any, any>[] = []) {
    for (const t of initialTools) {
      this.register(t);
    }
  }

  public register(tool: ToolDefinition<any, any>): void {
    this.tools.set(tool.name, tool);
  }

  public get(name: string): ToolDefinition<any, any> | undefined {
    return this.tools.get(name);
  }

  public listMcpDescriptors(): McpToolDescriptor[] {
    return Array.from(this.tools.values()).map(toMcpToolDescriptor);
  }

  /**
   * Executes a backend-allowlisted tool through strict RBAC, schema validation,
   * risk-based confirmation checks, idempotency, timeout protection, and audit logging.
   */
  public async execute(
    req: ToolExecutionRequest,
    ctx: ToolExecutionContext
  ): Promise<ToolExecutionResponse> {
    const started = Date.now();

    // 1. Allowlist check
    const tool = this.tools.get(req.toolName);
    if (!tool) {
      logAiEvent('warn', 'ai.tool.unknown', {
        correlationId: ctx.correlationId,
        orgId: ctx.orgId,
        toolName: req.toolName,
      });
      return {
        status: 'NOT_FOUND',
        toolName: req.toolName,
        correlationId: ctx.correlationId,
        error: `Tool "${req.toolName}" is not registered.`,
      };
    }

    // 2. Unified RBAC checks (must have ai.tools.execute + specific resource permission)
    if (!hasPermission(ctx.role, 'ai.tools.execute') || !hasPermission(ctx.role, tool.requiredPermission)) {
      logAiEvent('warn', 'ai.tool.forbidden', {
        correlationId: ctx.correlationId,
        orgId: ctx.orgId,
        role: ctx.role,
        toolName: tool.name,
        requiredPermission: tool.requiredPermission,
      });
      return {
        status: 'FORBIDDEN',
        toolName: tool.name,
        correlationId: ctx.correlationId,
        error: `Role "${ctx.role}" lacks required permission (${tool.requiredPermission}).`,
      };
    }

    // 3. Resolve input args (if confirming a previous token, reuse verified pending args safely)
    let effectiveArgs = req.args || {};
    if (tool.riskLevel === 'WRITE_SENSITIVE' && req.confirmationToken) {
      const confirmed = await consumeToolConfirmation({
        orgId: ctx.orgId,
        userId: ctx.userId,
        toolName: tool.name,
        token: req.confirmationToken,
      });
      if (!confirmed) {
        return {
          status: 'VALIDATION_ERROR',
          toolName: tool.name,
          correlationId: ctx.correlationId,
          error: 'Invalid or expired confirmation token.',
        };
      }
      effectiveArgs = confirmed.args;
    }

    // 4. Schema validation
    const validated = tool.validateInput(effectiveArgs);
    if (!validated.ok) {
      return {
        status: 'VALIDATION_ERROR',
        toolName: tool.name,
        correlationId: ctx.correlationId,
        error: validated.error || 'Invalid tool input.',
      };
    }

    // 5. Risk classification & human confirmation gate for WRITE_SENSITIVE tools
    if (tool.riskLevel === 'WRITE_SENSITIVE' && !req.confirmationToken) {
      const summary = tool.buildConfirmationSummary
        ? tool.buildConfirmationSummary(validated.data)
        : `Execute sensitive operation "${tool.name}"`;
      const pending = await createToolConfirmation({
        orgId: ctx.orgId,
        userId: ctx.userId,
        toolName: tool.name,
        args: validated.data,
        summary,
      });

      logAiEvent('info', 'ai.tool.confirmation_required', {
        correlationId: ctx.correlationId,
        orgId: ctx.orgId,
        toolName: tool.name,
      });

      return {
        status: 'CONFIRMATION_REQUIRED',
        toolName: tool.name,
        correlationId: ctx.correlationId,
        confirmation: {
          token: pending.token,
          summary: pending.summary,
          expiresAt: pending.expiresAt,
        },
      };
    }

    // 6. Idempotency check
    if (req.idempotencyKey) {
      const existing = await getIdempotentToolResult(ctx.orgId, tool.name, req.idempotencyKey);
      if (existing !== null) {
        return {
          status: 'EXECUTED',
          toolName: tool.name,
          correlationId: ctx.correlationId,
          result: existing,
          idempotentReplay: true,
        };
      }
    }

    // 7. Execute inside bounded timeout
    try {
      const timeoutMs = Math.max(2000, tool.timeoutMs ?? 15000);
      const result = await withToolTimeout(tool.handler(validated.data, ctx), timeoutMs);

      if (req.idempotencyKey) {
        await saveIdempotentToolResult(ctx.orgId, tool.name, req.idempotencyKey, result);
      }

      logAiEvent('info', 'ai.tool.executed', {
        correlationId: ctx.correlationId,
        orgId: ctx.orgId,
        toolName: tool.name,
        riskLevel: tool.riskLevel,
        latencyMs: Date.now() - started,
      });

      return {
        status: 'EXECUTED',
        toolName: tool.name,
        correlationId: ctx.correlationId,
        result,
      };
    } catch (err: any) {
      logAiEvent('error', 'ai.tool.failed', {
        correlationId: ctx.correlationId,
        orgId: ctx.orgId,
        toolName: tool.name,
        error: err?.message || 'Tool execution error',
      });
      return {
        status: 'FAILED',
        toolName: tool.name,
        correlationId: ctx.correlationId,
        error: err?.message || 'Tool execution failed.',
      };
    }
  }
}

export const defaultToolRegistry = new InternalToolRegistry(BUILTIN_AI_TOOLS);
