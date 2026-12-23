import { Request, Response } from 'express';
import { ReviewStatus, Role } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { nodePlacementService } from '../services/node-placement.service';
import { getRankedScoreboard, getUserPointsTotals, getUserScoreboardRank } from '../lib/scoreboard';
import { auditLog } from '../lib/audit-log';
import { clearLabSessionCookie, setLabSessionCookie } from '../lib/lab-session';

export const upsertUser = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  const body = (req.body || {}) as Partial<{ id: string; role: string }>;
  if ((body.id && body.id !== req.user.id) || (body.role && body.role !== req.user.role)) {
    auditLog('USER_SYNC_TAMPER_ATTEMPT', {
      authenticatedUserId: req.user.id,
      authenticatedUsername: req.user.username,
      authenticatedRole: req.user.role,
      attemptedBodyId: body.id ?? null,
      attemptedBodyRole: body.role ?? null,
      ip: req.ip,
    });
  }

  const role: Role = req.user.role === 'ADMIN' ? Role.ADMIN : Role.USER;
  const isTester = Boolean(req.user.isTester);
  const username = req.user.username.trim();
  const email = (req.user.email || `${username}@harryfultz.local`).trim();
  const displayName = (req.user.displayName || username).trim();

  try {
    let user = await prisma.user.findUnique({
      where: { id: req.user.id },
    });

    if (user) {
      user = await prisma.user.update({
        where: { id: user.id },
        data: {
          username,
          email,
          displayName,
          role,
          ...(req.user.isTester !== undefined ? { isTester } : {}),
        },
      });
    } else {
      const existingLegacy =
        (await prisma.user.findFirst({
          where: { username: { equals: username, mode: 'insensitive' } },
        })) ??
        (await prisma.user.findFirst({
          where: { email: { equals: email, mode: 'insensitive' } },
        }));

      if (existingLegacy) {
        const tempTag = `__migrating_${existingLegacy.id}`;
        user = await prisma.$transaction(async (tx) => {
          await tx.user.update({
            where: { id: existingLegacy.id },
            data: {
              username: tempTag,
              email: `${tempTag}@migrating.local`,
            },
          });

          const migrated = await tx.user.create({
            data: {
              id: req.user!.id,
              username,
              email,
              displayName,
              role,
              isTester,
              level: existingLegacy.level,
              preferredNode: existingLegacy.preferredNode,
              assignedNode: existingLegacy.assignedNode,
              team: existingLegacy.team,
              convertedPoints: existingLegacy.convertedPoints,
              createdAt: existingLegacy.createdAt,
            },
          });

          await Promise.all([
            tx.session.updateMany({
              where: { userId: existingLegacy.id },
              data: { userId: migrated.id },
            }),
            tx.instance.updateMany({
              where: { userId: existingLegacy.id },
              data: { userId: migrated.id },
            }),
            tx.submission.updateMany({
              where: { userId: existingLegacy.id },
              data: { userId: migrated.id },
            }),
            tx.verificationRequest.updateMany({
              where: { userId: existingLegacy.id },
              data: { userId: migrated.id },
            }),
            tx.pointAdjustment.updateMany({
              where: { userId: existingLegacy.id },
              data: { userId: migrated.id },
            }),
            tx.pointConversion.updateMany({
              where: { userId: existingLegacy.id },
              data: { userId: migrated.id },
            }),
            tx.challengeUserAccess.updateMany({
              where: { userId: existingLegacy.id },
              data: { userId: migrated.id },
            }),
            tx.teamChallengeProject.updateMany({
              where: { uploadedById: existingLegacy.id },
              data: { uploadedById: migrated.id },
            }),
            tx.teamPointAward.updateMany({
              where: { userId: existingLegacy.id },
              data: { userId: migrated.id },
            }),
            tx.notificationRead.updateMany({
              where: { userId: existingLegacy.id },
              data: { userId: migrated.id },
            }),
            tx.bugReport.updateMany({
              where: { userId: existingLegacy.id },
              data: { userId: migrated.id },
            }),
          ]);

          await tx.user.delete({
            where: { id: existingLegacy.id },
          });

          return migrated;
        });

        auditLog('LDAP_LEGACY_USER_MIGRATED', {
          previousUserId: existingLegacy.id,
          newUserId: user.id,
          username: user.username,
          role: user.role,
          ip: req.ip,
        });
      } else {
        user = await prisma.user.create({
          data: {
            id: req.user.id,
            username,
            email,
            displayName,
            role,
            isTester,
          },
        });
      }
    }

    // Pre-determine the optimal placement node for this user on sync
    const placement = await nodePlacementService
      .evaluateAndAssignUserNode(user.id)
      .catch(() => null);

    setLabSessionCookie(req, res);

    const isAdmin = user.role === Role.ADMIN;
    res.status(200).json({
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
        displayName: user.displayName,
        role: user.role,
        level: user.level,
        team: user.team ?? null,
        isTester: Boolean(user.isTester || req.user.isTester),
        impersonatedBy: req.user.impersonatedBy ?? null,
        ...(isAdmin
          ? {
              preferredNode: user.preferredNode,
              assignedNode: placement?.recommendedNode ?? user.assignedNode,
            }
          : {}),
      },
      ...(isAdmin ? { nodeRecommendation: placement } : {}),
    });
  } catch (err) {
    console.error('[UserController] upsertUser error:', err);
    res.status(500).json({ error: 'Failed to sync user' });
  }
};

export const getMe = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      include: {
        _count: {
          select: {
            instances: {
              where: {
                status: { in: ['PROVISIONING', 'RUNNING'] },
              },
            },
            submissions: true,
          },
        },
      },
    });

    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    const [placement, pointTotals, rankInfo, pendingReviews] = await Promise.all([
      nodePlacementService.evaluateAndAssignUserNode(user.id).catch(() => null),
      getUserPointsTotals(user.id),
      getUserScoreboardRank(user.id),
      prisma.verificationRequest.count({
        where: { userId: user.id, status: ReviewStatus.PENDING },
      }),
    ]);

    setLabSessionCookie(req, res);

    const isAdmin = user.role === Role.ADMIN;
    res.status(200).json({
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
        displayName: user.displayName,
        role: user.role,
        level: user.level,
        team: user.team ?? null,
        isTester: Boolean(user.isTester || req.user.isTester),
        impersonatedBy: req.user.impersonatedBy ?? null,
        ...(isAdmin
          ? {
              preferredNode: user.preferredNode,
              assignedNode: placement?.recommendedNode ?? user.assignedNode,
            }
          : {}),
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
        activeInstanceCount: user._count.instances,
        submissionCount: user._count.submissions,
        solvedCount: pointTotals.solvedCount,
        teamWinsCount: pointTotals.teamWinsCount,
        submissionPoints: pointTotals.submissionPoints,
        teamPoints: pointTotals.teamPoints,
        adjustmentPoints: pointTotals.adjustmentPoints,
        historicalPoints: pointTotals.historicalPoints,
        convertedPoints: pointTotals.convertedPoints,
        totalPoints: pointTotals.totalPoints,
        rank: rankInfo.rank,
        totalRanked: rankInfo.totalRanked,
        pendingReviewCount: pendingReviews,
      },
      ...(isAdmin ? { nodeRecommendation: placement } : {}),
    });
  } catch (err) {
    console.error('[UserController] getMe error:', err);
    res.status(500).json({ error: 'Failed to retrieve user' });
  }
};

export const getMySubmissions = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  try {
    const [submissions, requests, adjustments, conversions, teamAwards, pointTotals] = await Promise.all([
      prisma.submission.findMany({
        where: { userId: req.user.id },
        orderBy: { solvedAt: 'desc' },
        include: {
          challenge: {
            select: {
              id: true,
              slug: true,
              name: true,
              category: true,
              difficulty: true,
              points: true,
            },
          },
        },
      }),
      prisma.verificationRequest.findMany({
        where: { userId: req.user.id },
        orderBy: { createdAt: 'desc' },
        include: {
          challenge: {
            select: { id: true, slug: true, name: true, points: true },
          },
        },
      }),
      prisma.pointAdjustment.findMany({
        where: { userId: req.user.id },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.pointConversion.findMany({
        where: { userId: req.user.id },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.teamPointAward.findMany({
        where: { userId: req.user.id },
        orderBy: { createdAt: 'desc' },
        include: {
          project: {
            select: { id: true, title: true, team: true, totalPointsAwarded: true, memberCountAtVerdict: true },
          },
        },
      }),
      getUserPointsTotals(req.user.id),
    ]);

    res.status(200).json({
      totalPoints: pointTotals.totalPoints,
      historicalPoints: pointTotals.historicalPoints,
      convertedPoints: pointTotals.convertedPoints,
      submissionPoints: pointTotals.submissionPoints,
      teamPoints: pointTotals.teamPoints,
      adjustmentPoints: pointTotals.adjustmentPoints,
      solvedCount: pointTotals.solvedCount,
      teamWinsCount: pointTotals.teamWinsCount,
      teamAwards,
      submissions: submissions.map((s) => ({
        id: s.id,
        challengeId: s.challengeId,
        challenge: s.challenge,
        verificationMethod: s.verificationMethod,
        points: s.points,
        scoreBreakdown: s.scoreBreakdown,
        notes: s.notes,
        solvedAt: s.solvedAt,
      })),
      requests,
      adjustments,
      conversions,
    });
  } catch (err) {
    console.error('[UserController] getMySubmissions error:', err);
    res.status(500).json({ error: 'Failed to retrieve submissions' });
  }
};

export const getPublicScoreboard = async (_req: Request, res: Response): Promise<void> => {
  try {
    const ranked = await getRankedScoreboard(100);
    res.status(200).json(ranked);
  } catch (err) {
    console.error('[UserController] getPublicScoreboard error:', err);
    res.status(500).json({ error: 'Failed to retrieve scoreboard' });
  }
};

export const logoutSession = (req: Request, res: Response): void => {
  clearLabSessionCookie(req, res);
  res.status(200).json({ ok: true });
};
