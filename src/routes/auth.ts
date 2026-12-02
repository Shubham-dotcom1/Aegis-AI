import { Router } from 'express';
import {
  signup,
  login,
  startOAuth,
  completeOAuthSession,
  refreshSession,
  getMe
} from '../controllers/authController';
import { requireAuth } from '../middleware/auth';

const router = Router();

// Public Normal User routes only (no Admin endpoints exposed here)
router.post('/signup', signup);
router.post('/login', login);
router.get('/oauth/:provider', startOAuth);
router.post('/oauth-session', completeOAuthSession);
router.post('/refresh', refreshSession);
router.get('/me', requireAuth, getMe);

export default router;
