import { Router } from 'express';
import organizationRoutes from './organization';
import clientRoutes from './client';
import requestRoutes from './request';
import webhookRoutes from './webhook';
import publicRoutes from './public';
import invoicesRoutes from './invoices';
import inboxRoutes from './inbox';
import notificationsRoutes from './notifications';
import settingsRoutes from './settings';
import commandCenterRoutes from './commandCenter';
import analyticsRoutes from './analytics';
import documentsRoutes from './documents';
import workflowsRoutes from './workflows';
import ledgersRoutes from './ledgers';
import complianceRoutes from './compliance';

const router = Router();

router.use('/organizations', organizationRoutes);
router.use('/clients', clientRoutes);
router.use('/requests', requestRoutes);
router.use('/webhooks', webhookRoutes);
router.use('/public', publicRoutes);
router.use('/invoices', invoicesRoutes);
router.use('/inbox', inboxRoutes);
router.use('/notifications', notificationsRoutes);
router.use('/settings', settingsRoutes);
router.use('/command-center', commandCenterRoutes);
router.use('/analytics', analyticsRoutes);
router.use('/documents', documentsRoutes);
router.use('/workflows', workflowsRoutes);
router.use('/ledgers', ledgersRoutes);
router.use('/compliance', complianceRoutes);

export default router;
