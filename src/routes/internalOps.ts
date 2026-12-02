import { Router } from 'express';
import {
  adminPortalLogin,
  listTeamMembers,
  createTeamMember,
  updateTeamMemberRole,
  removeTeamMember
} from '../controllers/authController';
import { requireAuth, requireAdmin } from '../middleware/auth';

const router = Router();

// Hidden Admin authentication and member controls
router.post('/session', adminPortalLogin);
router.get('/members', requireAuth, requireAdmin, listTeamMembers);
router.post('/members', requireAuth, requireAdmin, createTeamMember);
router.patch('/members/:userId/role', requireAuth, requireAdmin, updateTeamMemberRole);
router.delete('/members/:userId', requireAuth, requireAdmin, removeTeamMember);

export default router;
