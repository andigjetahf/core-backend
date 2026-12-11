import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { requireNotInMaintenance } from '../lib/maintenance';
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
router.get('/me', authenticate, requireNotInMaintenance, getMe);
router.get('/me/submissions', authenticate, requireNotInMaintenance, getMySubmissions);
router.get('/scoreboard', authenticate, requireNotInMaintenance, getPublicScoreboard);

export default router;
