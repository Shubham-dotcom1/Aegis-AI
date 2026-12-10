import { Router } from 'express';
import { getAnalytics } from '../controllers/analyticsController';
import { requireAuth } from '../middleware/auth';
import { requirePermission } from '../middleware/rbac';

const router = Router();
router.use(requireAuth, requirePermission('financial_data.read'));

router.get('/', getAnalytics);

export default router;
