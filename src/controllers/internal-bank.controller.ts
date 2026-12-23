import { Request, Response } from 'express';
import { prisma } from '../lib/prisma';
import { getAllUsersPointsMap, getUserPointsTotals } from '../lib/scoreboard';
import { auditLog } from '../lib/audit-log';

export const listBankUsersSnapshot = async (_req: Request, res: Response): Promise<void> => {
  try {
    const [users, pointsMap] = await Promise.all([
      prisma.user.findMany({
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          username: true,
          email: true,
          displayName: true,
          role: true,
          level: true,
          team: true,
          isTester: true,
          convertedPoints: true,
        },
      }),
      getAllUsersPointsMap(),
    ]);

    const list = users.map((u) => {
      const totals = pointsMap.get(u.id);
      return {
        id: u.id,
        username: u.username,
        email: u.email,
        displayName: u.displayName,
        role: u.role,
        level: u.level,
        team: u.team ?? null,
        isTester: u.isTester,
        submissionPoints: totals?.submissionPoints ?? 0,
        teamPoints: totals?.teamPoints ?? 0,
        adjustmentPoints: totals?.adjustmentPoints ?? 0,
        historicalPoints: totals?.historicalPoints ?? 0,
        convertedPoints: totals?.convertedPoints ?? u.convertedPoints ?? 0,
        activePoints: totals?.totalPoints ?? 0,
        solvedCount: totals?.solvedCount ?? 0,
        teamWinsCount: totals?.teamWinsCount ?? 0,
      };
    });

    res.status(200).json({ users: list });
  } catch (err) {
    console.error('[InternalBankController] listBankUsersSnapshot error:', err);
    res.status(500).json({ error: 'Failed to retrieve users snapshot' });
  }
};

export const settleDailyPoints = async (req: Request, res: Response): Promise<void> => {
  const settlementDate = String(req.body?.settlementDate || '').trim();
  const copperPerPoint = Math.max(0.01, Number(req.body?.copperPerPoint || 1) || 1);

  if (!settlementDate || settlementDate.length > 64) {
    res.status(400).json({ error: 'Invalid settlementDate' });
    return;
  }

  try {
    const [users, pointsMap, existingForDate] = await Promise.all([
      prisma.user.findMany({
        select: { id: true, username: true, displayName: true, convertedPoints: true },
      }),
      getAllUsersPointsMap(),
      prisma.pointConversion.findMany({
        where: { settlementDate },
        select: {
          userId: true,
          pointsConverted: true,
          copperAwarded: true,
          user: {
            select: {
              username: true,
              displayName: true,
            },
          },
        },
      }),
    ]);

    const alreadySettledUsers = new Set(existingForDate.map((e) => e.userId));
    const candidates = users
      .map((u) => {
        const totals = pointsMap.get(u.id);
        const activePoints = totals?.totalPoints ?? 0;
        return {
          userId: u.id,
          username: u.username,
          displayName: u.displayName,
          activePoints,
        };
      })
      .filter((c) => c.activePoints > 0 && !alreadySettledUsers.has(c.userId));

    const settled: Array<{
      userId: string;
      username: string;
      displayName: string;
      pointsConverted: number;
      copperAwarded: number;
    }> = [];

    if (candidates.length > 0) {
      await prisma.$transaction(async (tx) => {
        for (const c of candidates) {
          const copperAwarded = Math.round(c.activePoints * copperPerPoint * 100) / 100;
          await tx.pointConversion.create({
            data: {
              userId: c.userId,
              settlementDate,
              pointsConverted: c.activePoints,
              copperAwarded,
            },
          });

          await tx.user.update({
            where: { id: c.userId },
            data: {
              convertedPoints: { increment: c.activePoints },
            },
          });

          settled.push({
            userId: c.userId,
            username: c.username,
            displayName: c.displayName,
            pointsConverted: c.activePoints,
            copperAwarded,
          });
        }
      });
    }

    const allForDate = [
      ...existingForDate.map((e) => ({
        userId: e.userId,
        username: e.user.username,
        displayName: e.user.displayName,
        pointsConverted: e.pointsConverted,
        copperAwarded: e.copperAwarded,
      })),
      ...settled,
    ];

    const totalPointsConverted = settled.reduce((s, item) => s + item.pointsConverted, 0);

    auditLog('BANK_DAILY_POINTS_SETTLED', {
      settlementDate,
      usersCount: settled.length,
      totalPointsConverted,
      copperPerPoint,
    });

    res.status(200).json({
      settlementDate,
      settled,
      allForDate,
      totalPointsConverted,
    });
  } catch (err) {
    console.error('[InternalBankController] settleDailyPoints error:', err);
    res.status(500).json({ error: 'Failed to settle daily points' });
  }
};

export const getUserPointsHistoryForBank = async (req: Request, res: Response): Promise<void> => {
  const { userId } = req.params;
  try {
    const [user, totals, submissions, adjustments, conversions, teamAwards] = await Promise.all([
      prisma.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          username: true,
          email: true,
          displayName: true,
          role: true,
          level: true,
          team: true,
        },
      }),
      getUserPointsTotals(userId),
      prisma.submission.findMany({
        where: { userId },
        orderBy: { solvedAt: 'desc' },
        take: 100,
        include: {
          challenge: {
            select: { name: true, slug: true },
          },
        },
      }),
      prisma.pointAdjustment.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
      prisma.pointConversion.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
      prisma.teamPointAward.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        take: 100,
        include: {
          project: { select: { title: true } },
        },
      }),
    ]);

    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    res.status(200).json({
      user: {
        ...user,
        submissionPoints: totals.submissionPoints,
        teamPoints: totals.teamPoints,
        adjustmentPoints: totals.adjustmentPoints,
        historicalPoints: totals.historicalPoints,
        convertedPoints: totals.convertedPoints,
        activePoints: totals.totalPoints,
        solvedCount: totals.solvedCount,
        teamWinsCount: totals.teamWinsCount,
      },
      submissions: submissions.map((s) => ({
        id: s.id,
        challengeId: s.challengeId,
        challengeName: s.challenge?.name || s.challengeId,
        challengeSlug: s.challenge?.slug || '',
        verificationMethod: s.verificationMethod,
        points: s.points,
        notes: s.notes,
        solvedAt: s.solvedAt.toISOString(),
      })),
      teamAwards: teamAwards.map((t) => ({
        id: t.id,
        projectId: t.projectId,
        projectTitle: t.project?.title || 'Projekt Ekipi',
        team: t.team,
        points: t.points,
        note: t.note,
        createdAt: t.createdAt.toISOString(),
      })),
      adjustments: adjustments.map((a) => ({
        id: a.id,
        deltaPoints: a.deltaPoints,
        reason: a.reason,
        createdAt: a.createdAt.toISOString(),
      })),
      conversions: conversions.map((c) => ({
        id: c.id,
        settlementDate: c.settlementDate,
        pointsConverted: c.pointsConverted,
        copperAwarded: c.copperAwarded,
        createdAt: c.createdAt.toISOString(),
      })),
    });
  } catch (err) {
    console.error('[InternalBankController] getUserPointsHistoryForBank error:', err);
    res.status(500).json({ error: 'Failed to retrieve user point history' });
  }
};
