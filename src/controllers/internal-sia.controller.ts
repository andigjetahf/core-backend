import { Request, Response } from 'express';
import { InstanceStatus } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { canUserAccessChallenge, getDifficultyRank } from '../lib/difficulty';

export const listSiaUsersSnapshot = async (_req: Request, res: Response): Promise<void> => {
  try {
    const users = await prisma.user.findMany({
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
      },
    });
    res.status(200).json({ users });
  } catch (err) {
    console.error('[InternalSiaController] listSiaUsersSnapshot error:', err);
    res.status(500).json({ error: 'Failed to retrieve users snapshot for Sia' });
  }
};

export const listPublicChallengesForSia = async (_req: Request, res: Response): Promise<void> => {
  try {
    const challenges = await prisma.challenge.findMany({
      where: { isEnabled: true },
      orderBy: [{ category: 'asc' }, { name: 'asc' }],
      select: {
        slug: true,
        name: true,
        category: true,
        difficulty: true,
        points: true,
        description: true,
        connectionType: true,
        verificationType: true,
      },
    });

    res.status(200).json({
      challenges: challenges.map((ch) => ({
        ...ch,
        isSolved: false,
      })),
    });
  } catch (err) {
    console.error('[InternalSiaController] listPublicChallengesForSia error:', err);
    res.status(500).json({ error: 'Failed to retrieve challenges for Sia' });
  }
};

export const getStudentContextForSia = async (req: Request, res: Response): Promise<void> => {
  const { userId } = req.params;
  try {
    const [user, activeInstance, allChallenges, submissions] = await Promise.all([
      prisma.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          username: true,
          displayName: true,
          role: true,
          level: true,
          team: true,
        },
      }),
      prisma.instance.findFirst({
        where: {
          userId,
          status: { in: [InstanceStatus.RUNNING, InstanceStatus.PROVISIONING] },
        },
        orderBy: { createdAt: 'desc' },
        select: {
          status: true,
          challenge: {
            select: {
              slug: true,
              name: true,
              category: true,
              difficulty: true,
              description: true,
              connectionType: true,
              verificationType: true,
            },
          },
        },
      }),
      prisma.challenge.findMany({
        where: { isEnabled: true },
        select: {
          id: true,
          slug: true,
          name: true,
          category: true,
          difficulty: true,
          points: true,
          description: true,
          targetTeam: true,
          connectionType: true,
          verificationType: true,
        },
      }),
      prisma.submission.findMany({
        where: { userId },
        select: { challengeId: true },
      }),
    ]);

    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    const solvedSet = new Set(submissions.map((s) => s.challengeId));
    const accessibleChallenges = allChallenges
      .filter((ch) => {
        if (!canUserAccessChallenge(user.role, user.level, ch.difficulty)) return false;
        if (ch.targetTeam && user.role !== 'ADMIN' && ch.targetTeam !== user.team) return false;
        return true;
      })
      .sort((a, b) => getDifficultyRank(a.difficulty) - getDifficultyRank(b.difficulty))
      .map((ch) => ({
        slug: ch.slug,
        name: ch.name,
        category: ch.category,
        difficulty: ch.difficulty,
        points: ch.points,
        description: ch.description,
        connectionType: ch.connectionType,
        verificationType: ch.verificationType,
        isSolved: solvedSet.has(ch.id),
      }));

    res.status(200).json({
      user: {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        level: user.level,
        team: user.team ?? null,
      },
      activeInstance: activeInstance?.challenge
        ? {
            status: activeInstance.status,
            challengeSlug: activeInstance.challenge.slug,
            challengeName: activeInstance.challenge.name,
            category: activeInstance.challenge.category,
            difficulty: activeInstance.challenge.difficulty,
            description: activeInstance.challenge.description,
            connectionType: activeInstance.challenge.connectionType,
            verificationType: activeInstance.challenge.verificationType,
          }
        : null,
      accessibleChallenges,
    });
  } catch (err) {
    console.error('[InternalSiaController] getStudentContextForSia error:', err);
    res.status(500).json({ error: 'Failed to retrieve student context for Sia' });
  }
};
