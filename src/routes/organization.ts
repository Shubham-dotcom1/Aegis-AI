import { Router } from 'express';
import { createOrganization, getOrganizations, deleteOrganization, updateOrganization } from '../controllers/organizationController';

const router = Router();

router.post('/', createOrganization);
router.get('/', getOrganizations);
router.put('/:id', updateOrganization);
router.delete('/:id', deleteOrganization);

export default router;
