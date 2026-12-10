import {
  ChatTurnInput,
  classifyDocumentWithAI,
  DocumentClassificationResult,
  OrchestratorCommandResult,
  runAICommand,
  WorkspaceContextData,
} from '../ai/orchestrator';
import { AuthedUser } from '../middleware/auth';

export type ClassificationResult = DocumentClassificationResult;
export type WorkspaceContext = WorkspaceContextData;
export type ChatTurn = ChatTurnInput;

export const classifyDocument = async (
  base64Data: string,
  mimeType: string,
  orgId = 'global'
): Promise<ClassificationResult> => {
  return classifyDocumentWithAI(base64Data, mimeType, orgId);
};

/**
 * Centralized AI Command entry point delegating to `src/ai/orchestrator.ts`.
 * Preserves legacy `(prompt, context, history)` signature while allowing rich metadata return via `processCommandWithMeta`.
 */
export const processCommandWithMeta = async (
  prompt: string,
  context?: WorkspaceContext,
  history?: ChatTurn[],
  options?: { user?: Pick<AuthedUser, 'id' | 'orgId' | 'role'>; correlationId?: string }
): Promise<OrchestratorCommandResult> => {
  return runAICommand({
    prompt,
    context,
    history,
    user: options?.user,
    correlationId: options?.correlationId,
  });
};

export const processCommand = async (
  prompt: string,
  context?: WorkspaceContext,
  history?: ChatTurn[]
): Promise<string> => {
  const result = await processCommandWithMeta(prompt, context, history);
  return result.reply;
};
