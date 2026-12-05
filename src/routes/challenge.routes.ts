import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import {
  checkChallengeAuto,
  listChallenges,
  submitChallengeFlag,
  submitChallengeManualReview,
} from '../controllers/challenge.controller';

const router = Router();

router.get('/', authenticate, listChallenges);
router.post('/:id/submit-flag', authenticate, submitChallengeFlag);
router.post('/:id/check', authenticate, checkChallengeAuto);
router.post('/:id/manual-review', authenticate, submitChallengeManualReview);

export default router;
