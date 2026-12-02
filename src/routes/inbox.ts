import { Router } from 'express';
import { getInbox, createEmail } from '../controllers/inboxController';
import { requireAuth } from '../middleware/auth';

const router = Router();
router.use(requireAuth);

router.get('/', getInbox);
router.post('/', createEmail);

export default router;
