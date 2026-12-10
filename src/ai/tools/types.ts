import { Permission } from '../../middleware/rbac';

export type ToolRiskLevel = 'READ' | 'WRITE_SENSITIVE';

export interface ToolExecutionContext {
  orgId: string;
  userId: string;
  role: string;
  email: string;
  correlationId: string;
}

export interface ToolJsonSchema {
  type: 'object';
  properties: Record<string, { type: string; description: string; required?: boolean }>;
  required?: string[];
}

export interface ToolValidationResult<TInput> {
  ok: boolean;
  data?: TInput;
  error?: string;
}

export interface ToolDefinition<TInput = Record<string, any>, TOutput = any> {
  name: string;
  description: string;
  requiredPermission: Permission;
  riskLevel: ToolRiskLevel;
  timeoutMs?: number;
  inputSchema: ToolJsonSchema;
  validateInput: (raw: unknown) => ToolValidationResult<TInput>;
  buildConfirmationSummary?: (input: TInput) => string;
  handler: (input: TInput, ctx: ToolExecutionContext) => Promise<TOutput>;
}

export interface McpToolDescriptor {
  name: string;
  description: string;
  inputSchema: ToolJsonSchema;
  annotations: {
    readOnlyHint: boolean;
    requiresConfirmation: boolean;
    requiredPermission: Permission;
  };
}

export const toMcpToolDescriptor = (tool: ToolDefinition<any, any>): McpToolDescriptor => ({
  name: tool.name,
  description: tool.description,
  inputSchema: tool.inputSchema,
  annotations: {
    readOnlyHint: tool.riskLevel === 'READ',
    requiresConfirmation: tool.riskLevel === 'WRITE_SENSITIVE',
    requiredPermission: tool.requiredPermission,
  },
});
