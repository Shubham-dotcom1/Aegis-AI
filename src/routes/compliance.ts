import { Router } from 'express';
import { getAuditLogs } from '../controllers/complianceController';
import { requireAuth } from '../middleware/auth';

const router = Router();

router.use(requireAuth);

router.get('/audit', getAuditLogs);

export default router;
