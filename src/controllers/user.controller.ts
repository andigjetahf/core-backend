import { Request, Response } from 'express';
import { ReviewStatus, Role } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { nodePlacementService } from '../services/node-placement.service';
import { getRankedScoreboard, getUserPointsTotals, getUserScoreboardRank } from '../lib/scoreboard';

interface UpsertUserBody {
  id: string;
  username: string;
  email: string;
  displayName: string;
  role?: string;
}

export const upsertUser = async (req: Request, res: Response): Promise<void> => {
  const body = req.body as UpsertUserBody;

  if (!body.id || !body.username || !body.email || !body.displayName) {
    res.status(400).json({ error: 'Missing required fields: id, username, email, displayName' });
    return;
  }

  const role: Role = body.role === 'ADMIN' ? Role.ADMIN : Role.USER;

  try {
    const user = await prisma.user.upsert({
      where: { id: body.id },
      create: {
        id: body.id,
        username: body.username,
        email: body.email,
        displayName: body.displayName,
        role,
      },
      update: {
        username: body.username,
        email: body.email,
        displayName: body.displayName,
        role,
      },
    });

    // Pre-determine the optimal Proxmox node (pms1, pms2, pms3) for this user on sync
    const placement = await nodePlacementService
      .evaluateAndAssignUserNode(user.id)
      .catch(() => null);

    res.status(200).json({
      user: {
        ...user,
        assignedNode: placement?.recommendedNode ?? user.assignedNode,
      },
      nodeRecommendation: placement,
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

    res.status(200).json({
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
        displayName: user.displayName,
        role: user.role,
        level: user.level,
        preferredNode: user.preferredNode,
        assignedNode: placement?.recommendedNode ?? user.assignedNode,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
        activeInstanceCount: user._count.instances,
        submissionCount: user._count.submissions,
        solvedCount: pointTotals.solvedCount,
        submissionPoints: pointTotals.submissionPoints,
        adjustmentPoints: pointTotals.adjustmentPoints,
        totalPoints: pointTotals.totalPoints,
        rank: rankInfo.rank,
        totalRanked: rankInfo.totalRanked,
        pendingReviewCount: pendingReviews,
      },
      nodeRecommendation: placement,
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
    const [submissions, requests, adjustments, pointTotals] = await Promise.all([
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
      getUserPointsTotals(req.user.id),
    ]);

    res.status(200).json({
      totalPoints: pointTotals.totalPoints,
      submissionPoints: pointTotals.submissionPoints,
      adjustmentPoints: pointTotals.adjustmentPoints,
      solvedCount: pointTotals.solvedCount,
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
