import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import {
  getMe,
  getMySubmissions,
  getPublicScoreboard,
  logoutSession,
  upsertUser,
} from '../controllers/user.controller';

const router = Router();

router.post('/me/sync', authenticate, upsertUser);
router.post('/me/logout', logoutSession);
router.get('/me', authenticate, getMe);
router.get('/me/submissions', authenticate, getMySubmissions);
router.get('/scoreboard', authenticate, getPublicScoreboard);

export default router;
