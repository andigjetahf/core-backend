import { NextFunction, Request, Response } from 'express';
import { prisma } from './prisma';

export interface MaintenanceState {
  maintenanceEnabled: boolean;
  maintenanceMessage: string | null;
  maintenanceUpdatedBy: string | null;
  maintenanceUpdatedAt: string | null;
}

const DEFAULT_MAINTENANCE_MESSAGE =
  'Platforma është në Përditësim / Mirëmbajtje teknike. Vetëm Administratori dhe Testerët mund të hyjnë derisa rregullimet të përfundojnë.';

const CACHE_TTL_MS = 3_000;
let cachedState: { data: MaintenanceState; expiresAt: number } | null = null;

let lastKnownState: MaintenanceState | null = null;

export function invalidateMaintenanceCache(): void {
  cachedState = null;
}

export async function getMaintenanceState(forceFresh = false): Promise<MaintenanceState> {
  const now = Date.now();
  if (!forceFresh && cachedState && now < cachedState.expiresAt) {
    return cachedState.data;
  }

  try {
    const row = await prisma.systemSetting.findUnique({
      where: { id: 'default' },
    });
    const data: MaintenanceState = {
      maintenanceEnabled: Boolean(row?.maintenanceEnabled),
      maintenanceMessage: row?.maintenanceMessage?.trim() || DEFAULT_MAINTENANCE_MESSAGE,
      maintenanceUpdatedBy: row?.maintenanceUpdatedBy ?? null,
      maintenanceUpdatedAt: row?.maintenanceUpdatedAt
        ? row.maintenanceUpdatedAt.toISOString()
        : null,
    };
    cachedState = { data, expiresAt: now + CACHE_TTL_MS };
    lastKnownState = data;
    return data;
  } catch (err) {
    console.error('[Maintenance] Failed to read system settings:', (err as Error)?.message || err);
    if (lastKnownState) {
      return lastKnownState;
    }
    throw err;
  }
}

export const requireNotInMaintenance = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const state = await getMaintenanceState();
    if (!state.maintenanceEnabled) {
      next();
      return;
    }

    if (!req.user) {
      res.status(503).json({
        error: state.maintenanceMessage || DEFAULT_MAINTENANCE_MESSAGE,
        code: 'MAINTENANCE_MODE',
        maintenanceEnabled: true,
        maintenanceMessage: state.maintenanceMessage || DEFAULT_MAINTENANCE_MESSAGE,
      });
      return;
    }

    const dbUser = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { role: true, isTester: true },
    });

    const isAdmin = dbUser?.role === 'ADMIN';
    const isTester = Boolean(dbUser?.isTester);

    if (isAdmin || isTester) {
      next();
      return;
    }

    res.status(503).json({
      error: state.maintenanceMessage || DEFAULT_MAINTENANCE_MESSAGE,
      code: 'MAINTENANCE_MODE',
      maintenanceEnabled: true,
      maintenanceMessage: state.maintenanceMessage || DEFAULT_MAINTENANCE_MESSAGE,
    });
  } catch (err) {
    console.error('[Maintenance] Fail-closed check error:', (err as Error)?.message || err);
    res.status(503).json({
      error: DEFAULT_MAINTENANCE_MESSAGE,
      code: 'MAINTENANCE_CHECK_UNAVAILABLE',
    });
  }
};
