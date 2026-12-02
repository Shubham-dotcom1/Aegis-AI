import { Router } from 'express';
import { createOrganization, getOrganizations, deleteOrganization, updateOrganization } from '../controllers/organizationController';
import { requireAuth, requireAdmin } from '../middleware/auth';

const router = Router();

router.post('/', requireAuth, requireAdmin, createOrganization);
router.get('/', requireAuth, getOrganizations);
router.put('/:id', requireAuth, requireAdmin, updateOrganization);
router.delete('/:id', requireAuth, requireAdmin, deleteOrganization);

export default router;
