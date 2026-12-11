import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { requireRole } from '../middleware/rbac';
import {
  getAdminMaintenance,
  getPublicSystemStatus,
  impersonateTesterUser,
  listTesterUsers,
  updateAdminMaintenance,
} from '../controllers/system.controller';

const router = Router();

// Public maintenance status check (used by login page, dashboard gate & auth-service)
router.get('/status', getPublicSystemStatus);

// Admin maintenance & CTFTester controls
router.get('/admin/maintenance', authenticate, requireRole(['ADMIN']), getAdminMaintenance);
router.put('/admin/maintenance', authenticate, requireRole(['ADMIN']), updateAdminMaintenance);
router.get('/admin/testers', authenticate, requireRole(['ADMIN']), listTesterUsers);
router.post('/admin/testers/:id/impersonate', authenticate, requireRole(['ADMIN']), impersonateTesterUser);

export default router;
