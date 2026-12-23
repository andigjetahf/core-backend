import { NextFunction, Request, Response, Router } from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import { config } from '../config';
import {
  getStudentContextForSia,
  listPublicChallengesForSia,
  listSiaUsersSnapshot,
} from '../controllers/internal-sia.controller';

const router = Router();

// Hash me SHA-256 para timingSafeEqual që të mos ketë side-channel nga gjatësia e sekretit.
function matchSecret(provided: string, expected: string): boolean {
  const hashA = createHash('sha256').update(provided, 'utf8').digest();
  const hashB = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(hashA, hashB);
}

router.use((req: Request, res: Response, next: NextFunction) => {
  if (!config.siaInternalSecret) {
    res.status(503).json({ error: 'SIA_INTERNAL_SECRET is not configured' });
    return;
  }
  const provided =
    typeof req.headers['x-internal-secret'] === 'string'
      ? req.headers['x-internal-secret'].trim()
      : '';
  if (!provided || !matchSecret(provided, config.siaInternalSecret)) {
    res.status(403).json({ error: 'Invalid internal authentication secret' });
    return;
  }
  next();
});

router.get('/users', listSiaUsersSnapshot);
router.get('/challenges', listPublicChallengesForSia);
router.get('/context/:userId', getStudentContextForSia);

export default router;
