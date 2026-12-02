import { Router } from 'express';
import { getAuditLogs } from '../controllers/complianceController';
import { requireAuth, requireAdmin } from '../middleware/auth';

const router = Router();

router.use(requireAuth);
router.use(requireAdmin);

router.get('/audit', getAuditLogs);

export default router;
