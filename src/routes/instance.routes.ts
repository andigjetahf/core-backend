import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import {
  getPlacementRecommendation,
  getMyInstance,
  getMyInstanceHistory,
  startMyInstance,
  stopMyInstance,
  extendMyInstance,
} from '../controllers/instance.controller';

const router = Router();

router.get('/placement', authenticate, getPlacementRecommendation);
router.get('/me', authenticate, getMyInstance);
router.get('/history', authenticate, getMyInstanceHistory);
router.post('/start', authenticate, startMyInstance);
router.post('/stop', authenticate, stopMyInstance);
router.post('/extend', authenticate, extendMyInstance);

export default router;
