import { Router } from 'express';
import { handleCommand, getHistory } from '../controllers/commandCenterController';

const router = Router();

router.post('/', handleCommand);
router.get('/history', getHistory);

export default router;
