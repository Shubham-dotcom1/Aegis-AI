import { Router } from 'express';
import { getSettings, updateSettings } from '../controllers/settingsController';

const router = Router();

router.get('/:org_id', getSettings);
router.put('/:org_id', updateSettings);

export default router;
