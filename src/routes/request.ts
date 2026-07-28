import { Router } from 'express';
import { createRequest, getRequests } from '../controllers/requestController';

const router = Router();

router.post('/', createRequest);
router.get('/', getRequests);

export default router;
