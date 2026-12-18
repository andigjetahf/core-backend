import { Request, Response } from 'express';
import { prisma } from '../lib/prisma';
import { canUserAccessChallenge, getDifficultyRank } from '../lib/difficulty';
import { normalizeChallengeLinksFromDb } from '../lib/challenge-links';
import {
  checkAutoVerificationForUser,
  submitManualVerificationForUser,
  verifyFlagForUser,
} from '../services/verification.service';

export const listChallenges = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user?.id;
    const [challenges, dbUser, mySubmissions, myReviewRequests, myAccessRecords] = await Promise.all([
      prisma.challenge.findMany({
        where: { isEnabled: true },
        orderBy: [{ category: 'asc' }, { name: 'asc' }],
        select: {
          id: true,
          slug: true,
          name: true,
          description: true,
          category: true,
          difficulty: true,
          points: true,
          isEnabled: true,
          targetTeam: true,
          runtimeType: true,
          proxmoxNode: true,
          templateNode: true,
          templateId: true,
          cpuCores: true,
          ramMB: true,
          diskGB: true,
          storagePool: true,
          connectionType: true,
          dockerImage: true,
          internalPort: true,
          links: true,
          verificationType: true,
          dynamicFlag: true,
          autoCheckType: true,
          manualInstructions: true,
          createdAt: true,
        },
      }),
      userId
        ? prisma.user.findUnique({
            where: { id: userId },
            select: { level: true, role: true, team: true },
          })
        : Promise.resolve(null),
      userId
        ? prisma.submission.findMany({
            where: { userId },
            select: {
              challengeId: true,
              points: true,
              scoreBreakdown: true,
              solvedAt: true,
              verificationMethod: true,
            },
          })
        : Promise.resolve([]),
      userId
        ? prisma.verificationRequest.findMany({
            where: { userId },
            orderBy: { createdAt: 'desc' },
          })
        : Promise.resolve([]),
      userId
        ? prisma.challengeUserAccess.findMany({
            where: { userId },
          })
        : Promise.resolve([]),
    ]);

    const submissionByChallenge = new Map(mySubmissions.map((s) => [s.challengeId, s]));
    const accessByChallenge = new Map(myAccessRecords.map((a) => [a.challengeId, a]));
    const latestReviewByChallenge = new Map<string, (typeof myReviewRequests)[number]>();
    for (const r of myReviewRequests) {
      if (!latestReviewByChallenge.has(r.challengeId)) {
        latestReviewByChallenge.set(r.challengeId, r);
      }
    }

    const effectiveRole = dbUser?.role ?? req.user?.role;
    const effectiveLevel = dbUser?.level ?? 'Easy';
    const effectiveTeam = dbUser?.team ?? null;

    const visibleChallenges = challenges
      .filter((ch) => {
        if (!canUserAccessChallenge(effectiveRole, effectiveLevel, ch.difficulty)) return false;
        if (ch.targetTeam && effectiveRole !== 'ADMIN' && ch.targetTeam !== effectiveTeam) {
          return false;
        }
        return true;
      })
      .sort((a, b) => {
        const catCmp = a.category.localeCompare(b.category);
        if (catCmp !== 0) return catCmp;
        const rankDiff = getDifficultyRank(a.difficulty) - getDifficultyRank(b.difficulty);
        if (rankDiff !== 0) return rankDiff;
        return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
      })
      .map((ch) => {
        const sub = submissionByChallenge.get(ch.id);
        const rev = latestReviewByChallenge.get(ch.id);
        const acc = accessByChallenge.get(ch.id);
        const isBlocked = acc?.status === 'BLOCKED';
        const penaltyPoints = Math.max(0, acc?.penaltyPoints ?? 0);
        const effectiveBasePoints = Math.max(0, ch.points - penaltyPoints);
        const isAdmin = effectiveRole === 'ADMIN';
        const safeChallenge = { ...ch } as Record<string, unknown>;
        if (!isAdmin) {
          delete safeChallenge.proxmoxNode;
          delete safeChallenge.templateNode;
          delete safeChallenge.templateId;
          delete safeChallenge.storagePool;
          delete safeChallenge.dockerImage;
        }
        return {
          ...safeChallenge,
          links: normalizeChallengeLinksFromDb(ch.links),
          isSolved: Boolean(sub),
          isBlocked,
          accessStatus: acc?.status ?? 'NORMAL',
          penaltyPoints,
          effectiveBasePoints,
          blockReason: acc?.reason ?? null,
          blockedAt: acc?.blockedAt ?? null,
          isSealed: Boolean(sub || rev?.status === 'PENDING' || isBlocked),
          solvedAt: sub?.solvedAt ?? null,
          earnedPoints: sub?.points ?? null,
          scoreBreakdown: sub?.scoreBreakdown ?? null,
          verificationMethod: sub?.verificationMethod ?? null,
          reviewRequest: rev
            ? {
                id: rev.id,
                status: rev.status,
                submissionUrl: rev.submissionUrl ?? null,
                notes: rev.notes,
                reviewerNotes: rev.reviewerNotes ?? null,
                reviewedAt: rev.reviewedAt ?? null,
                createdAt: rev.createdAt,
              }
            : null,
        };
      });

    res.status(200).json(visibleChallenges);
  } catch (err) {
    console.error('[ChallengeController] listChallenges error:', err);
    res.status(500).json({ error: 'Failed to list challenges' });
  }
};

export const submitChallengeFlag = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  const { id } = req.params;
  const { flag } = req.body as { flag?: string };

  try {
    const result = await verifyFlagForUser({
      userId: req.user.id,
      userRole: req.user.role,
      challengeId: id,
      flag: flag ?? '',
    });
    res.status(result.statusCode).json(result);
  } catch (err) {
    console.error('[ChallengeController] submitChallengeFlag error:', err);
    res.status(500).json({ ok: false, solved: false, message: 'Gabim gjatë verifikimit të flag-ut.' });
  }
};

export const checkChallengeAuto = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  const { id } = req.params;

  try {
    const result = await checkAutoVerificationForUser({
      userId: req.user.id,
      challengeId: id,
    });
    res.status(result.statusCode).json(result);
  } catch (err) {
    console.error('[ChallengeController] checkChallengeAuto error:', err);
    res.status(500).json({ ok: false, solved: false, message: 'Gabim gjatë kontrollit automatik.' });
  }
};

export const submitChallengeManualReview = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  const { id } = req.params;
  const { submissionUrl, notes } = req.body as { submissionUrl?: string; notes?: string };

  try {
    const result = await submitManualVerificationForUser({
      userId: req.user.id,
      userRole: req.user.role,
      challengeId: id,
      submissionUrl,
      notes: notes ?? '',
    });
    res.status(result.statusCode).json(result);
  } catch (err) {
    console.error('[ChallengeController] submitChallengeManualReview error:', err);
    res.status(500).json({ ok: false, message: 'Gabim gjatë dërgimit të provës për vlerësim.' });
  }
};
