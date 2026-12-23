import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config';

export interface JwtPayload {
  id: string;
  username: string;
  email: string;
  displayName: string;
  role: 'ADMIN' | 'USER';
  isTester?: boolean;
  ldapDn: string;
  impersonatedBy?: {
    id: string;
    username: string;
    displayName: string;
  };
}

declare global {
  namespace Express {
    interface Request {
      user?: JwtPayload;
    }
  }
}

import { auditLog } from '../lib/audit-log';

export const authenticate = (req: Request, res: Response, next: NextFunction): void => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    auditLog('AUTH_MISSING_TOKEN', {
      path: req.originalUrl,
      method: req.method,
      ip: req.ip,
    });
    res.status(401).json({ error: 'Missing or malformed Authorization header' });
    return;
  }

  const token = authHeader.slice(7);

  try {
    const payload = jwt.verify(token, config.jwtSharedSecret, {
      issuer: 'ctf-auth-vm1',
      algorithms: ['HS256'],
    }) as JwtPayload & { action?: string };

    if (
      !payload ||
      Boolean(payload.action) ||
      typeof payload.id !== 'string' ||
      !payload.id.trim() ||
      typeof payload.username !== 'string' ||
      !payload.username.trim() ||
      (payload.role !== 'ADMIN' && payload.role !== 'USER')
    ) {
      auditLog('AUTH_INVALID_JWT_CLAIMS', {
        path: req.originalUrl,
        method: req.method,
        ip: req.ip,
      });
      res.status(401).json({ error: 'Invalid token claims' });
      return;
    }

    req.user = payload;
    next();
  } catch (err) {
    console.warn('[AuthMiddleware] JWT verification failed:', err instanceof Error ? err.message : err);
    if (err instanceof jwt.TokenExpiredError) {
      res.status(401).json({ error: 'Token expired' });
    } else if (err instanceof jwt.JsonWebTokenError) {
      res.status(401).json({ error: 'Invalid token' });
    } else {
      res.status(401).json({ error: 'Authentication failed' });
    }
  }
};
