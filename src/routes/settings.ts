import { Router } from 'express';
import { getSettings, updateSettings } from '../controllers/settingsController';
import { requireAuth, requireAdmin } from '../middleware/auth';

const router = Router();
router.use(requireAuth);

router.get('/', getSettings);
router.put('/', requireAdmin, updateSettings);
router.get('/:org_id', getSettings);
router.put('/:org_id', requireAdmin, updateSettings);

export default router;
