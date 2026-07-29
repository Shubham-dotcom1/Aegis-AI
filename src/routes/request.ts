import { Router } from 'express';
import { createRequest, getRequests } from '../controllers/requestController';
import { requireAuth, requireRole } from '../middleware/auth';

const router = Router();

router.post('/', requireAuth, requireRole('OWNER', 'ADMIN', 'ACCOUNTANT'), createRequest);
router.get('/', requireAuth, getRequests); // any authenticated org member can read

export default router;
