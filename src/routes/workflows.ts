import { Router } from 'express';
import { getWorkflows, createWorkflow } from '../controllers/workflowsController';
import { requireAuth } from '../middleware/auth';

const router = Router();

router.use(requireAuth);

router.get('/', getWorkflows);
router.post('/', createWorkflow);

export default router;
