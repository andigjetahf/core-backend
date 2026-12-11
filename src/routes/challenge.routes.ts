import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { requireNotInMaintenance } from '../lib/maintenance';
import {
  checkChallengeAuto,
  listChallenges,
  submitChallengeFlag,
  submitChallengeManualReview,
} from '../controllers/challenge.controller';

const router = Router();

router.use(authenticate, requireNotInMaintenance);

router.get('/', listChallenges);
router.post('/:id/submit-flag', submitChallengeFlag);
router.post('/:id/check', checkChallengeAuto);
router.post('/:id/manual-review', submitChallengeManualReview);

export default router;
