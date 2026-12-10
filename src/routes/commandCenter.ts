import { Router } from 'express';
import {
  clearHistory,
  deleteHistoryItem,
  executeRegisteredTool,
  getHistory,
  getObservabilityMetrics,
  handleCommand,
  listRegisteredTools,
} from '../controllers/commandCenterController';
import { requireAuth } from '../middleware/auth';
import { requirePermission } from '../middleware/rbac';

const router = Router();
router.use(requireAuth, requirePermission('ai.chat'));

router.post('/', handleCommand);
router.get('/history', getHistory);
router.delete('/history', clearHistory);
router.delete('/history/:id', deleteHistoryItem);
router.get('/tools', listRegisteredTools);
router.post('/tools/execute', requirePermission('ai.tools.execute'), executeRegisteredTool);
router.get('/observability', requirePermission('reports.read'), getObservabilityMetrics);

export default router;
