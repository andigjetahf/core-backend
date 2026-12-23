import { NextFunction, Request, Response, Router } from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import { config } from '../config';
import {
  awardLessonCompletionPoints,
  awardWikiApprovalPoints,
  listChallengesForLessons,
  listLessonsUsersSnapshot,
} from '../controllers/internal-lessons.controller';

const router = Router();

// Krahasim në kohë konstante (SHA-256 + timingSafeEqual) për sekretin e brendshëm me CT 106.
function matchSecret(provided: string, expected: string): boolean {
  const hashA = createHash('sha256').update(provided, 'utf8').digest();
  const hashB = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(hashA, hashB);
}

router.use((req: Request, res: Response, next: NextFunction) => {
  if (!config.lessonsInternalSecret) {
    res.status(503).json({ error: 'LESSONS_INTERNAL_SECRET is not configured' });
    return;
  }
  const provided =
    typeof req.headers['x-internal-secret'] === 'string'
      ? req.headers['x-internal-secret'].trim()
      : '';
  if (!provided || !matchSecret(provided, config.lessonsInternalSecret)) {
    res.status(403).json({ error: 'Invalid internal authentication secret' });
    return;
  }
  next();
});

router.get('/users', listLessonsUsersSnapshot);
router.get('/challenges', listChallengesForLessons);
router.post('/award-points', awardLessonCompletionPoints);
router.post('/award-wiki-points', awardWikiApprovalPoints);

export default router;
