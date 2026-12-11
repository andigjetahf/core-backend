import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { requireRole } from '../middleware/rbac';
import {
  getOverview,
  listAllInstances,
  listInstanceHistory,
  killInstance,
  getScoreboard,
  listUsers,
  updateUser,
  rebalanceUserNodes,
  deleteUser,
  listAdminChallenges,
  createChallenge,
  updateChallenge,
  deleteChallenge,
  backupChallengesCsv,
  listChallengeBackupSnapshots,
  downloadChallengeBackupSnapshot,
  restoreChallengesCsv,
  getProxmoxNodes,
  getProxmoxStatus,
  getProxmoxTemplates,
  getProxmoxStorages,
  listVerificationRequests,
  approveVerificationRequest,
  rejectVerificationRequest,
  awardSubmissionManually,
  listAdminSubmissions,
  updateSubmissionPoints,
  deleteSubmission,
  listPointAdjustments,
  adjustUserTotalPoints,
  deletePointAdjustment,
  listChallengeBlocks,
  unblockChallengeForUser,
} from '../controllers/admin.controller';
import {
  backupPlatformTotal,
  downloadPlatformBackupSnapshot,
  listPlatformBackupSnapshots,
  restorePlatformTotal,
} from '../controllers/platform-backup.controller';

const router = Router();

router.use(authenticate, requireRole(['ADMIN']));

router.get('/overview', getOverview);
router.get('/instances', listAllInstances);
router.get('/instances/history', listInstanceHistory);
router.post('/instances/:id/stop', killInstance);
router.delete('/instances/:id', killInstance);
router.get('/scoreboard', getScoreboard);

// User Management (LDAP/AD synced users) & Per-User Node Placement
router.get('/users', listUsers);
router.post('/users/rebalance', rebalanceUserNodes);
router.put('/users/:id', updateUser);
router.delete('/users/:id', deleteUser);

// Challenge Management CRUD & CSV Backup / Restore
router.get('/challenges/backup', backupChallengesCsv);
router.get('/challenges/backups', listChallengeBackupSnapshots);
router.get('/challenges/backups/:filename', downloadChallengeBackupSnapshot);
router.post('/challenges/restore', restoreChallengesCsv);
router.get('/challenges', listAdminChallenges);
router.post('/challenges', createChallenge);
router.put('/challenges/:id', updateChallenge);
router.delete('/challenges/:id', deleteChallenge);
router.get('/proxmox/nodes', getProxmoxNodes);
router.get('/proxmox/status', getProxmoxStatus);
router.get('/proxmox/templates', getProxmoxTemplates);
router.get('/proxmox/storages', getProxmoxStorages);

// Verification Requests & Manual Scoring
router.get('/verification-requests', listVerificationRequests);
router.post('/verification-requests/:id/approve', approveVerificationRequest);
router.post('/verification-requests/:id/reject', rejectVerificationRequest);
router.get('/submissions', listAdminSubmissions);
router.post('/submissions/award', awardSubmissionManually);
router.patch('/submissions/:id/points', updateSubmissionPoints);
router.delete('/submissions/:id', deleteSubmission);
router.get('/point-adjustments', listPointAdjustments);
router.post('/users/:id/adjust-points', adjustUserTotalPoints);
router.delete('/point-adjustments/:id', deletePointAdjustment);
router.get('/challenge-blocks', listChallengeBlocks);
router.post('/challenge-blocks/:id/unblock', unblockChallengeForUser);

// Full Platform Backup / Restore (Core-Backend + Bank)
router.get('/backup', backupPlatformTotal);
router.get('/backups', listPlatformBackupSnapshots);
router.get('/backups/:filename', downloadPlatformBackupSnapshot);
router.post('/restore', restorePlatformTotal);

export default router;
