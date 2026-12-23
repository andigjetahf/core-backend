import { Request, Response, NextFunction } from 'express';

import { prisma } from '../lib/prisma';
import { auditLog } from '../lib/audit-log';

export const requireRole = (roles: string[]) => {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (!req.user) {
      res.status(401).json({ error: 'Not authenticated' });
      return;
    }

    try {
      const dbUser = await prisma.user.findUnique({
        where: { id: req.user.id },
        select: { id: true, username: true, role: true },
      });

      const effectiveRole = dbUser?.role;
      if (!effectiveRole || !roles.includes(effectiveRole)) {
        auditLog('RBAC_DENIED', {
          userId: req.user.id,
          username: req.user.username,
          jwtRole: req.user.role,
          dbRole: effectiveRole ?? 'NOT_FOUND',
          requiredRoles: roles,
          path: req.originalUrl,
          method: req.method,
          ip: req.ip,
        });
        res.status(403).json({
          error: 'Forbidden: insufficient privileges',
        });
        return;
      }

      req.user.role = effectiveRole;
      next();
    } catch (err) {
      console.error('[rbac] Database role check failed:', (err as Error).message);
      res.status(503).json({ error: 'Authorization check unavailable' });
    }
  };
};
