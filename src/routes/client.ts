import { Router } from 'express';
import { createClient, getClient, getClients } from '../controllers/clientController';

const router = Router();

router.post('/', createClient);
router.get('/', getClients);
router.get('/:id', getClient);

export default router;
