import { Router } from 'express';
import { handleCommand, getHistory } from '../controllers/commandCenterController';
import { requireAuth } from '../middleware/auth';

const router = Router();
router.use(requireAuth);

router.post('/', handleCommand);
router.get('/history', getHistory);

export default router;
