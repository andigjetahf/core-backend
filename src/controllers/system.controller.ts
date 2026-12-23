import { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { Role } from '@prisma/client';
import { config } from '../config';
import { prisma } from '../lib/prisma';
import { auditLog } from '../lib/audit-log';
import { getMaintenanceState, invalidateMaintenanceCache } from '../lib/maintenance';
import { setLabSessionCookie } from '../lib/lab-session';
import { nodePlacementService } from '../services/node-placement.service';
import { getAllUsersPointsMap } from '../lib/scoreboard';

const TESTER_GROUP_DN =
  process.env.LDAP_TESTER_GROUP_DN?.trim() ||
  'CN=CTFTester,OU=Cyber,OU=Klube,OU=Viti,DC=harryfultz,DC=local';

interface AdTesterUser {
  id: string;
  username: string;
  email: string;
  displayName: string;
  role: 'ADMIN' | 'USER';
  isTester: boolean;
  ldapDn: string;
}

async function fetchAdTestersFromAuthService(): Promise<{
  adReachable: boolean;
  adError: string | null;
  testers: AdTesterUser[];
}> {
  try {
    const internalToken = jwt.sign(
      { scope: 'tester-discovery' },
      config.jwtSharedSecret,
      { issuer: 'ctf-internal', expiresIn: '60s' }
    );

    const res = await fetch(`${config.authServiceUrl}/api/auth/internal/testers`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${internalToken}`,
      },
      signal: AbortSignal.timeout(4500),
    });

    if (!res.ok) {
      const errBody = (await res.json().catch(() => null)) as { error?: string; details?: string } | null;
      return {
        adReachable: false,
        adError: errBody?.details || errBody?.error || `Auth service HTTP ${res.status}`,
        testers: [],
      };
    }

    const data = (await res.json()) as { testers?: AdTesterUser[] };
    return {
      adReachable: true,
      adError: null,
      testers: Array.isArray(data?.testers) ? data.testers : [],
    };
  } catch (err: any) {
    return {
      adReachable: false,
      adError: err?.message || 'Auth service unreachable',
      testers: [],
    };
  }
}

export const getPublicSystemStatus = async (_req: Request, res: Response): Promise<void> => {
  try {
    const state = await getMaintenanceState();
    res.status(200).json({
      maintenanceEnabled: state.maintenanceEnabled,
      maintenanceMessage: state.maintenanceMessage,
      updatedAt: state.maintenanceUpdatedAt,
    });
  } catch (err) {
    console.error('[SystemController] getPublicSystemStatus error:', err);
    res.status(503).json({
      error: 'Database unavailable',
      maintenanceEnabled: false,
      maintenanceMessage: null,
      updatedAt: null,
    });
  }
};

export const getAdminMaintenance = async (_req: Request, res: Response): Promise<void> => {
  try {
    const state = await getMaintenanceState(true);
    res.status(200).json(state);
  } catch (err) {
    console.error('[SystemController] getAdminMaintenance error:', err);
    res.status(503).json({ error: 'Failed to retrieve maintenance setting' });
  }
};

export const updateAdminMaintenance = async (req: Request, res: Response): Promise<void> => {
  try {
    const { enabled, message } = (req.body || {}) as {
      enabled?: boolean;
      message?: string;
    };

    if (typeof enabled !== 'boolean') {
      res.status(400).json({ error: 'enabled must be a boolean' });
      return;
    }

    const cleanMessage =
      typeof message === 'string' && message.trim()
        ? message.trim().slice(0, 600)
        : 'Platforma është në Përditësim / Mirëmbajtje teknike. Vetëm Administratori dhe Testerët mund të hyjnë derisa rregullimet të përfundojnë.';

    const actor = req.user?.displayName || req.user?.username || 'Admin';
    const updated = await prisma.systemSetting.upsert({
      where: { id: 'default' },
      create: {
        id: 'default',
        maintenanceEnabled: enabled,
        maintenanceMessage: cleanMessage,
        maintenanceUpdatedBy: actor,
        maintenanceUpdatedAt: new Date(),
      },
      update: {
        maintenanceEnabled: enabled,
        maintenanceMessage: cleanMessage,
        maintenanceUpdatedBy: actor,
        maintenanceUpdatedAt: new Date(),
      },
    });

    invalidateMaintenanceCache();
    auditLog('ADMIN_MAINTENANCE_TOGGLED', {
      adminId: req.user?.id,
      adminUsername: req.user?.username,
      maintenanceEnabled: updated.maintenanceEnabled,
      maintenanceMessage: updated.maintenanceMessage,
      ip: req.ip,
    });

    res.status(200).json({
      maintenanceEnabled: updated.maintenanceEnabled,
      maintenanceMessage: updated.maintenanceMessage,
      maintenanceUpdatedBy: updated.maintenanceUpdatedBy,
      maintenanceUpdatedAt: updated.maintenanceUpdatedAt?.toISOString() ?? null,
    });
  } catch (err) {
    console.error('[SystemController] updateAdminMaintenance error:', err);
    res.status(500).json({ error: 'Failed to update maintenance setting' });
  }
};

export const listTesterUsers = async (_req: Request, res: Response): Promise<void> => {
  try {
    const adResult = await fetchAdTestersFromAuthService();

    // Sync discovered AD CTFTester users into PostgreSQL cleanly
    for (const adUser of adResult.testers) {
      const existingById = await prisma.user.findUnique({ where: { id: adUser.id } });
      if (existingById) {
        await prisma.user.update({
          where: { id: existingById.id },
          data: {
            isTester: true,
            displayName: adUser.displayName || existingById.displayName,
            email: adUser.email || existingById.email,
          },
        });
      } else {
        const existingByUsername = await prisma.user.findFirst({
          where: { username: { equals: adUser.username, mode: 'insensitive' } },
        });
        if (existingByUsername) {
          await prisma.user.update({
            where: { id: existingByUsername.id },
            data: {
              isTester: true,
              displayName: adUser.displayName || existingByUsername.displayName,
            },
          });
        } else {
          await prisma.user.create({
            data: {
              id: adUser.id,
              username: adUser.username,
              email: adUser.email,
              displayName: adUser.displayName,
              role: adUser.role === 'ADMIN' ? Role.ADMIN : Role.USER,
              isTester: true,
            },
          });
        }
      }
    }

    const adUserSet = new Set(adResult.testers.map((t) => t.username.toLowerCase()));
    const adIdSet = new Set(adResult.testers.map((t) => t.id));
    if (adResult.adReachable) {
      const currentDbTesters = await prisma.user.findMany({
        where: { isTester: true },
        select: { id: true, username: true },
      });
      const revoked = currentDbTesters.filter(
        (u) => !adIdSet.has(u.id) && !adUserSet.has(u.username.toLowerCase())
      );
      if (revoked.length > 0) {
        await prisma.user.updateMany({
          where: { id: { in: revoked.map((u) => u.id) } },
          data: { isTester: false },
        });
        auditLog('AD_TESTER_REVOKED', {
          revokedCount: revoked.length,
          revokedUsernames: revoked.map((u) => u.username),
        });
      }
    }

    const [dbTesters, pointsMap] = await Promise.all([
      prisma.user.findMany({
        where: { isTester: true },
        orderBy: [{ role: 'asc' }, { username: 'asc' }],
        include: {
          _count: {
            select: {
              instances: true,
              submissions: true,
            },
          },
        },
      }),
      getAllUsersPointsMap(),
    ]);

    const enriched = dbTesters.map((u) => {
      const totals = pointsMap.get(u.id);
      return {
        id: u.id,
        username: u.username,
        email: u.email,
        displayName: u.displayName,
        role: u.role,
        isTester: u.isTester,
        inActiveDirectoryNow: adResult.adReachable ? adUserSet.has(u.username.toLowerCase()) : null,
        level: u.level,
        team: u.team ?? null,
        assignedNode: u.assignedNode,
        instancesCount: u._count.instances,
        solvedCount: u._count.submissions,
        totalPoints: totals?.totalPoints ?? 0,
        createdAt: u.createdAt,
      };
    });

    res.status(200).json({
      adReachable: adResult.adReachable,
      adError: adResult.adError,
      testerGroupDn: TESTER_GROUP_DN,
      testers: enriched,
    });
  } catch (err) {
    console.error('[SystemController] listTesterUsers error:', err);
    res.status(500).json({ error: 'Failed to load CTFTester users' });
  }
};

export const impersonateTesterUser = async (req: Request, res: Response): Promise<void> => {
  try {
    if (!req.user) {
      res.status(401).json({ error: 'Not authenticated' });
      return;
    }

    if (req.user.impersonatedBy) {
      res.status(403).json({
        error: 'Jeni tashmë në një sesion imitimi. Kthehuni te llogaria e Administratorit fillimisht.',
      });
      return;
    }

    const { id } = req.params;
    const target = await prisma.user.findFirst({
      where: {
        OR: [{ id }, { username: { equals: id, mode: 'insensitive' } }],
      },
    });

    if (!target) {
      res.status(404).json({ error: 'Përdoruesi Tester nuk u gjet.' });
      return;
    }

    if (!target.isTester) {
      res.status(403).json({
        error: 'Ky veprim lejohet vetëm për anëtarët e grupit CN=CTFTester.',
      });
      return;
    }

    if (target.role === Role.ADMIN) {
      res.status(403).json({
        error: 'Nuk mund të imitohet një llogari Administratori. Zgjidhni një TesterUser jo-admin.',
      });
      return;
    }

    await nodePlacementService.evaluateAndAssignUserNode(target.id).catch(() => null);

    const adminActor = {
      id: req.user.id,
      username: req.user.username,
      displayName: req.user.displayName,
    };

    const impersonationToken = jwt.sign(
      {
        id: target.id,
        username: target.username,
        email: target.email,
        displayName: target.displayName,
        role: 'USER',
        isTester: true,
        ldapDn: `CN=${target.username},OU=Cyber,OU=Klube,OU=Viti,DC=harryfultz,DC=local`,
        impersonatedBy: adminActor,
      },
      config.jwtSharedSecret,
      {
        issuer: 'ctf-auth-vm1',
        expiresIn: '2h',
      }
    );

    auditLog('ADMIN_IMPERSONATED_TESTER', {
      adminId: adminActor.id,
      adminUsername: adminActor.username,
      targetUserId: target.id,
      targetUsername: target.username,
      ip: req.ip,
    });

    setLabSessionCookie(req, res, impersonationToken);

    res.status(200).json({
      token: impersonationToken,
      user: {
        id: target.id,
        username: target.username,
        email: target.email,
        displayName: target.displayName,
        role: 'USER',
        isTester: true,
        impersonatedBy: adminActor,
      },
    });
  } catch (err) {
    console.error('[SystemController] impersonateTesterUser error:', err);
    res.status(500).json({ error: 'Failed to impersonate CTFTester user' });
  }
};
