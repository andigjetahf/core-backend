import { Request, Response, Router } from 'express';
import { handleWebhookCallback } from '../services/verification.service';

const router = Router();

/**
 * Lab-to-Backend Webhook Verification Endpoint
 * Authenticated per-instance via cryptographic `verifyToken` (header, body, or query).
 */
router.post('/webhook', async (req: Request, res: Response): Promise<void> => {
  try {
    const bearerHeader = req.headers.authorization;
    const bearerToken =
      typeof bearerHeader === 'string' && bearerHeader.startsWith('Bearer ')
        ? bearerHeader.slice(7).trim()
        : undefined;
    const headerToken =
      typeof req.headers['x-verify-token'] === 'string'
        ? req.headers['x-verify-token'].trim()
        : undefined;

    const { token, instanceId, flag, notes } = (req.body || {}) as {
      token?: string;
      instanceId?: string;
      flag?: string;
      notes?: string;
    };

    const resolvedToken =
      token ||
      headerToken ||
      bearerToken ||
      (typeof req.query.token === 'string' ? req.query.token : undefined);

    const result = await handleWebhookCallback({
      token: resolvedToken,
      instanceId,
      flag,
      notes,
    });

    res.status(result.statusCode).json(result);
  } catch (err) {
    console.error('[VerifyWebhook] Webhook error:', err);
    res.status(500).json({ ok: false, solved: false, message: 'Internal webhook verification error' });
  }
});

export default router;
