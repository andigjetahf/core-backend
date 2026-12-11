import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { requireRole } from '../middleware/rbac';
import { requireNotInMaintenance } from '../lib/maintenance';
import {
  createAdminNotification,
  deleteAdminNotification,
  getMyNotifications,
  listAdminNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  updateAdminNotification,
} from '../controllers/notification.controller';

const router = Router();

router.use(authenticate);

// User notifications inbox
router.get('/me', requireNotInMaintenance, getMyNotifications);
router.post('/read-all', requireNotInMaintenance, markAllNotificationsRead);
router.post('/:id/read', requireNotInMaintenance, markNotificationRead);

// Admin notification management
router.get('/admin', requireRole(['ADMIN']), listAdminNotifications);
router.post('/admin', requireRole(['ADMIN']), createAdminNotification);
router.patch('/admin/:id', requireRole(['ADMIN']), updateAdminNotification);
router.delete('/admin/:id', requireRole(['ADMIN']), deleteAdminNotification);

export default router;
