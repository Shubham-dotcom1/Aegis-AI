import { Router } from 'express';
import { getWorkflows, createWorkflow, updateWorkflow } from '../controllers/workflowsController';
import { requireAuth } from '../middleware/auth';

const router = Router();
router.use(requireAuth);

router.get('/', getWorkflows);
router.post('/', createWorkflow);
router.put('/:id', updateWorkflow);

export default router;
