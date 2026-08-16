import { Router } from 'express';
import { getIntegrations, createIntegration } from '../controllers/ledgersController';
import { requireAuth } from '../middleware/auth';

const router = Router();

router.use(requireAuth);

router.get('/integrations', getIntegrations);
router.post('/integrations', createIntegration);

export default router;
