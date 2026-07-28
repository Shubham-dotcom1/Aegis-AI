import { Router } from 'express';
import organizationRoutes from './organization';
import clientRoutes from './client';
import requestRoutes from './request';
import webhookRoutes from './webhook';

const router = Router();

router.use('/organizations', organizationRoutes);
router.use('/clients', clientRoutes);
router.use('/requests', requestRoutes);
router.use('/webhooks', webhookRoutes);

export default router;
