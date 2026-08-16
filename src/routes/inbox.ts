import { Router } from 'express';
import { getInbox, createEmail } from '../controllers/inboxController';

const router = Router();

router.get('/', getInbox);
router.post('/', createEmail);

export default router;
