import { NextFunction, Request, Response, Router } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { config } from '../config';
import {
  getUserPointsHistoryForBank,
  listBankUsersSnapshot,
  settleDailyPoints,
} from '../controllers/internal-bank.controller';

const router = Router();

function matchSecret(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

router.use((req: Request, res: Response, next: NextFunction) => {
  if (!config.bankInternalSecret) {
    res.status(503).json({ error: 'BANK_INTERNAL_SECRET is not configured' });
    return;
  }
  const provided =
    typeof req.headers['x-internal-secret'] === 'string'
      ? req.headers['x-internal-secret'].trim()
      : '';
  if (!provided || !matchSecret(provided, config.bankInternalSecret)) {
    res.status(403).json({ error: 'Invalid internal authentication secret' });
    return;
  }
  next();
});

router.get('/users', listBankUsersSnapshot);
router.post('/settle', settleDailyPoints);
router.get('/users/:userId/history', getUserPointsHistoryForBank);

export default router;
