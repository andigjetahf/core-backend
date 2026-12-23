import { Request, Response } from 'express';
import { NotificationSeverity, NotificationTargetType, TeamType } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { getDifficultyRank, normalizeDifficulty } from '../lib/difficulty';
import { canUserAccessTeamChallenge, isValidTeamInput, normalizeTeamType } from '../lib/teams';
import { auditLog } from '../lib/audit-log';

const VALID_TARGET_TYPES = new Set<NotificationTargetType>([
  NotificationTargetType.ALL,
  NotificationTargetType.LEVEL,
  NotificationTargetType.CHALLENGE,
  NotificationTargetType.TEAM,
]);

const VALID_SEVERITIES = new Set<NotificationSeverity>([
  NotificationSeverity.INFO,
  NotificationSeverity.SUCCESS,
  NotificationSeverity.WARNING,
  NotificationSeverity.URGENT,
]);

function doesNotificationMatchUser(
  notif: {
    targetType: NotificationTargetType;
    targetLevel: string | null;
    targetTeam: TeamType | null;
    targetChallenge: {
      id: string;
      difficulty: string;
      targetTeam: TeamType | null;
      isEnabled: boolean;
    } | null;
  },
  user: {
    role: string;
    level: string;
    team: TeamType | null;
  }
): boolean {
  if (user.role === 'ADMIN') return true;

  switch (notif.targetType) {
    case NotificationTargetType.ALL:
      return true;
    case NotificationTargetType.LEVEL: {
      if (!notif.targetLevel) return false;
      const targetNorm = normalizeDifficulty(notif.targetLevel);
      const userNorm = normalizeDifficulty(user.level) || 'Easy';
      return Boolean(targetNorm && targetNorm === userNorm);
    }
    case NotificationTargetType.TEAM:
      return Boolean(user.team && notif.targetTeam && notif.targetTeam === user.team);
    case NotificationTargetType.CHALLENGE: {
      const ch = notif.targetChallenge;
      if (!ch || !ch.isEnabled) return false;
      if (!canUserAccessTeamChallenge(user.role, user.team, ch.targetTeam)) return false;
      return getDifficultyRank(user.level) >= getDifficultyRank(ch.difficulty);
    }
    default:
      return false;
  }
}

export const getMyNotifications = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  try {
    const dbUser = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { id: true, role: true, level: true, team: true },
    });

    if (!dbUser) {
      res.status(200).json({ notifications: [], unreadCount: 0 });
      return;
    }

    const now = new Date();
    const rawList = await prisma.notification.findMany({
      where: {
        isActive: true,
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: {
        targetChallenge: {
          select: {
            id: true,
            name: true,
            slug: true,
            difficulty: true,
            targetTeam: true,
            isEnabled: true,
          },
        },
        reads: {
          where: { userId: dbUser.id },
          select: { readAt: true },
        },
      },
    });

    const matched = rawList
      .filter((n) => doesNotificationMatchUser(n, dbUser))
      .map((n) => ({
        id: n.id,
        title: n.title,
        message: n.message,
        severity: n.severity,
        targetType: n.targetType,
        targetLevel: n.targetLevel,
        targetTeam: n.targetTeam,
        targetChallengeId: n.targetChallengeId,
        targetChallenge: n.targetChallenge
          ? {
              id: n.targetChallenge.id,
              name: n.targetChallenge.name,
              slug: n.targetChallenge.slug,
              difficulty: n.targetChallenge.difficulty,
            }
          : null,
        expiresAt: n.expiresAt,
        createdByName: n.createdByName,
        createdAt: n.createdAt,
        isRead: n.reads.length > 0,
        readAt: n.reads[0]?.readAt ?? null,
      }));

    const unreadCount = matched.filter((n) => !n.isRead).length;
    res.status(200).json({ notifications: matched, unreadCount });
  } catch (err) {
    console.error('[NotificationController] getMyNotifications error:', err);
    res.status(500).json({ error: 'Failed to load notifications' });
  }
};

export const markNotificationRead = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  try {
    const { id } = req.params;
    const notif = await prisma.notification.findUnique({ where: { id }, select: { id: true } });
    if (!notif) {
      res.status(404).json({ error: 'Njoftimi nuk u gjet.' });
      return;
    }

    await prisma.notificationRead.upsert({
      where: {
        notificationId_userId: { notificationId: id, userId: req.user.id },
      },
      create: { notificationId: id, userId: req.user.id },
      update: { readAt: new Date() },
    });

    res.status(200).json({ success: true });
  } catch (err) {
    console.error('[NotificationController] markNotificationRead error:', err);
    res.status(500).json({ error: 'Failed to mark notification as read' });
  }
};

export const markAllNotificationsRead = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  try {
    const dbUser = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { id: true, role: true, level: true, team: true },
    });
    if (!dbUser) {
      res.status(200).json({ success: true, marked: 0 });
      return;
    }

    const now = new Date();
    const active = await prisma.notification.findMany({
      where: {
        isActive: true,
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      include: {
        targetChallenge: {
          select: { id: true, difficulty: true, targetTeam: true, isEnabled: true },
        },
        reads: { where: { userId: dbUser.id }, select: { id: true } },
      },
    });

    const unreadIds = active
      .filter((n) => n.reads.length === 0 && doesNotificationMatchUser(n, dbUser))
      .map((n) => n.id);

    if (unreadIds.length > 0) {
      await prisma.notificationRead.createMany({
        data: unreadIds.map((notificationId) => ({
          notificationId,
          userId: dbUser.id,
        })),
        skipDuplicates: true,
      });
    }

    res.status(200).json({ success: true, marked: unreadIds.length });
  } catch (err) {
    console.error('[NotificationController] markAllNotificationsRead error:', err);
    res.status(500).json({ error: 'Failed to mark notifications as read' });
  }
};

export const listAdminNotifications = async (_req: Request, res: Response): Promise<void> => {
  try {
    const list = await prisma.notification.findMany({
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: {
        targetChallenge: {
          select: { id: true, name: true, slug: true, difficulty: true, targetTeam: true },
        },
        _count: {
          select: { reads: true },
        },
      },
    });

    const items = list.map((n) => ({
      id: n.id,
      title: n.title,
      message: n.message,
      severity: n.severity,
      targetType: n.targetType,
      targetLevel: n.targetLevel,
      targetChallengeId: n.targetChallengeId,
      targetChallenge: n.targetChallenge,
      targetTeam: n.targetTeam,
      isActive: n.isActive,
      expiresAt: n.expiresAt,
      createdById: n.createdById,
      createdByName: n.createdByName,
      readsCount: n._count.reads,
      createdAt: n.createdAt,
      updatedAt: n.updatedAt,
    }));

    res.status(200).json(items);
  } catch (err) {
    console.error('[NotificationController] listAdminNotifications error:', err);
    res.status(500).json({ error: 'Failed to list notifications' });
  }
};

export const createAdminNotification = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      title,
      message,
      severity,
      targetType,
      targetLevel,
      targetChallengeId,
      targetTeam,
      expiresAt,
    } = (req.body || {}) as {
      title?: string;
      message?: string;
      severity?: string;
      targetType?: string;
      targetLevel?: string | null;
      targetChallengeId?: string | null;
      targetTeam?: string | null;
      expiresAt?: string | null;
    };

    const cleanTitle = String(title || '').trim();
    const cleanMessage = String(message || '').trim();
    if (cleanTitle.length < 2 || cleanTitle.length > 200) {
      res.status(400).json({ error: 'Titulli duhet të ketë 2 deri 200 karaktere.' });
      return;
    }
    if (cleanMessage.length < 3 || cleanMessage.length > 4000) {
      res.status(400).json({ error: 'Mesazhi duhet të ketë 3 deri 4000 karaktere.' });
      return;
    }

    const resolvedSeverity = String(severity || 'INFO').toUpperCase() as NotificationSeverity;
    if (!VALID_SEVERITIES.has(resolvedSeverity)) {
      res.status(400).json({ error: 'severity must be INFO, SUCCESS, WARNING, or URGENT' });
      return;
    }

    const resolvedTargetType = String(targetType || 'ALL').toUpperCase() as NotificationTargetType;
    if (!VALID_TARGET_TYPES.has(resolvedTargetType)) {
      res.status(400).json({ error: 'targetType must be ALL, LEVEL, CHALLENGE, or TEAM' });
      return;
    }

    let resolvedLevel: string | null = null;
    let resolvedChallengeId: string | null = null;
    let resolvedTeam: TeamType | null = null;

    if (resolvedTargetType === NotificationTargetType.LEVEL) {
      const normalized = normalizeDifficulty(targetLevel);
      if (!normalized) {
        res.status(400).json({ error: 'Zgjidhni një nivel të vlefshëm (Easy..Legendary).' });
        return;
      }
      resolvedLevel = normalized;
    } else if (resolvedTargetType === NotificationTargetType.CHALLENGE) {
      const chId = String(targetChallengeId || '').trim();
      const challenge = chId ? await prisma.challenge.findUnique({ where: { id: chId } }) : null;
      if (!challenge) {
        res.status(400).json({ error: 'Zgjidhni një sfidë ekzistuese.' });
        return;
      }
      resolvedChallengeId = challenge.id;
    } else if (resolvedTargetType === NotificationTargetType.TEAM) {
      if (!targetTeam || !isValidTeamInput(targetTeam) || !normalizeTeamType(targetTeam)) {
        res.status(400).json({ error: 'Zgjidhni ekipin (RED, PURPLE, ose BLUE).' });
        return;
      }
      resolvedTeam = normalizeTeamType(targetTeam);
    }

    let parsedExpiresAt: Date | null = null;
    if (expiresAt) {
      const d = new Date(expiresAt);
      if (Number.isNaN(d.getTime())) {
        res.status(400).json({ error: 'Data e skadimit është e pavlefshme.' });
        return;
      }
      parsedExpiresAt = d;
    }

    const created = await prisma.notification.create({
      data: {
        title: cleanTitle,
        message: cleanMessage,
        severity: resolvedSeverity,
        targetType: resolvedTargetType,
        targetLevel: resolvedLevel,
        targetChallengeId: resolvedChallengeId,
        targetTeam: resolvedTeam,
        isActive: true,
        expiresAt: parsedExpiresAt,
        createdById: req.user?.id || 'admin',
        createdByName: req.user?.displayName || req.user?.username || 'Admin',
      },
      include: {
        targetChallenge: {
          select: { id: true, name: true, slug: true, difficulty: true, targetTeam: true },
        },
        _count: { select: { reads: true } },
      },
    });

    auditLog('ADMIN_NOTIFICATION_CREATED', {
      adminId: req.user?.id,
      notificationId: created.id,
      targetType: created.targetType,
      targetLevel: created.targetLevel,
      targetChallengeId: created.targetChallengeId,
      targetTeam: created.targetTeam,
    });

    res.status(201).json({
      ...created,
      readsCount: created._count.reads,
    });
  } catch (err) {
    console.error('[NotificationController] createAdminNotification error:', err);
    res.status(500).json({ error: 'Failed to create notification' });
  }
};

export const updateAdminNotification = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { isActive, title, message } = (req.body || {}) as {
      isActive?: boolean;
      title?: string;
      message?: string;
    };

    const existing = await prisma.notification.findUnique({ where: { id } });
    if (!existing) {
      res.status(404).json({ error: 'Njoftimi nuk u gjet.' });
      return;
    }

    const updated = await prisma.notification.update({
      where: { id },
      data: {
        ...(typeof isActive === 'boolean' ? { isActive } : {}),
        ...(typeof title === 'string' && title.trim() ? { title: title.trim().slice(0, 200) } : {}),
        ...(typeof message === 'string' && message.trim()
          ? { message: message.trim().slice(0, 4000) }
          : {}),
      },
    });

    res.status(200).json(updated);
  } catch (err) {
    console.error('[NotificationController] updateAdminNotification error:', err);
    res.status(500).json({ error: 'Failed to update notification' });
  }
};

export const deleteAdminNotification = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const existing = await prisma.notification.findUnique({ where: { id } });
    if (!existing) {
      res.status(404).json({ error: 'Njoftimi nuk u gjet.' });
      return;
    }

    await prisma.notification.delete({ where: { id } });
    res.status(200).json({ success: true, message: 'Njoftimi u fshi.' });
  } catch (err) {
    console.error('[NotificationController] deleteAdminNotification error:', err);
    res.status(500).json({ error: 'Failed to delete notification' });
  }
};
