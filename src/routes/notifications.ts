import { Router } from 'express';
import { getNotifications, createNotification } from '../controllers/notificationsController';
import { requireAuth } from '../middleware/auth';

const router = Router();
router.use(requireAuth);

router.get('/', getNotifications);
router.post('/', createNotification);

export default router;
