import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { requireNotInMaintenance } from '../lib/maintenance';
import {
  getPlacementRecommendation,
  getMyInstance,
  getMyInstanceHistory,
  startMyInstance,
  stopMyInstance,
  extendMyInstance,
} from '../controllers/instance.controller';

const router = Router();

router.use(authenticate, requireNotInMaintenance);

router.get('/placement', getPlacementRecommendation);
router.get('/me', getMyInstance);
router.get('/history', getMyInstanceHistory);
router.post('/start', startMyInstance);
router.post('/stop', stopMyInstance);
router.post('/extend', extendMyInstance);

export default router;
