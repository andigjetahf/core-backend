import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { requireRole } from '../middleware/rbac';
import { requireNotInMaintenance } from '../lib/maintenance';
import {
  addUsersToTeam,
  assignUserToTeam,
  createChallengeFromTeamProject,
  deleteTeamProject,
  downloadTeamProjectPdf,
  getAdminTeamsOverview,
  getMyTeamState,
  getPublicTeamStandings,
  linkChallengeToTeamProject,
  removeUserFromTeam,
  sealTeamProjectVerdict,
  uploadTeamProjectPdf,
} from '../controllers/team.controller';

const router = Router();

router.use(authenticate);

// Authenticated Student / User routes
router.get('/me', requireNotInMaintenance, getMyTeamState);
router.get('/scoreboard', requireNotInMaintenance, getPublicTeamStandings);
router.post('/projects', requireNotInMaintenance, uploadTeamProjectPdf);
router.get('/projects/:id/pdf', requireNotInMaintenance, downloadTeamProjectPdf);
router.delete('/projects/:id', requireNotInMaintenance, deleteTeamProject);

// Admin routes
router.get('/admin/overview', requireRole(['ADMIN']), getAdminTeamsOverview);
router.put('/admin/members/:userId', requireRole(['ADMIN']), assignUserToTeam);
router.post('/admin/teams/:team/members', requireRole(['ADMIN']), addUsersToTeam);
router.delete('/admin/teams/:team/members/:userId', requireRole(['ADMIN']), removeUserFromTeam);
router.post('/admin/projects/:id/create-challenge', requireRole(['ADMIN']), createChallengeFromTeamProject);
router.patch('/admin/projects/:id/link-challenge', requireRole(['ADMIN']), linkChallengeToTeamProject);
router.post('/admin/projects/:id/verdict', requireRole(['ADMIN']), sealTeamProjectVerdict);

export default router;
