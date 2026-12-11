import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { requireRole } from '../middleware/rbac';
import { requireNotInMaintenance } from '../lib/maintenance';
import {
  createReport,
  deleteAdminReport,
  downloadReportPdf,
  getMyReports,
  listAdminReports,
  updateAdminReport,
} from '../controllers/report.controller';

const router = Router();

router.use(authenticate);

// User / Student direct report submission & tracking
router.get('/me', requireNotInMaintenance, getMyReports);
router.post('/', requireNotInMaintenance, createReport);
router.get('/:id/pdf', requireNotInMaintenance, downloadReportPdf);

// Admin triage & response
router.get('/admin', requireRole(['ADMIN']), listAdminReports);
router.patch('/admin/:id', requireRole(['ADMIN']), updateAdminReport);
router.delete('/admin/:id', requireRole(['ADMIN']), deleteAdminReport);

export default router;
