import { Request, Response } from 'express';
import { prisma } from '../lib/prisma';
import { canUserAccessChallenge, getDifficultyRank } from '../lib/difficulty';
import { canUserAccessTeamChallenge } from '../lib/teams';
import { normalizeChallengeLinksFromDb } from '../lib/challenge-links';
import {
  getUserLessonUnlockStatus,
  resolveChallengeLessonGate,
} from '../services/lessons-unlock.service';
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
            select: { level: true, role: true, team: true, isTester: true },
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

    const effectiveRole = dbUser?.role === 'ADMIN' ? 'ADMIN' : 'USER';
    const effectiveLevel = dbUser?.level ?? 'Easy';
    const effectiveTeam = dbUser?.team ?? null;
    const effectiveIsTester = Boolean(dbUser?.isTester || req.user?.isTester);
    const bypassLessonLock = effectiveRole === 'ADMIN' || effectiveIsTester;

    // Kontrollon progresin e mësimeve te CT 106 (fail-open nëse CT 106 nuk përgjigjet).
    const unlockItems = userId
      ? await getUserLessonUnlockStatus({
          userId,
          level: effectiveLevel,
          team: effectiveTeam,
          isAdmin: effectiveRole === 'ADMIN',
          isTester: effectiveIsTester,
        })
      : null;

    const visibleChallenges = challenges
      .filter((ch) => {
        if (!canUserAccessChallenge(effectiveRole, effectiveLevel, ch.difficulty, effectiveIsTester)) return false;
        if (!canUserAccessTeamChallenge(effectiveRole, effectiveTeam, ch.targetTeam)) {
          return false;
        }
        return true;
      })
      .map((ch) => {
        const sub = submissionByChallenge.get(ch.id);
        const rev = latestReviewByChallenge.get(ch.id);
        const acc = accessByChallenge.get(ch.id);
        const isBlocked = acc?.status === 'BLOCKED';
        const isSolved = Boolean(sub);
        const penaltyPoints = Math.max(0, acc?.penaltyPoints ?? 0);
        const effectiveBasePoints = Math.max(0, ch.points - penaltyPoints);
        const isAdmin = effectiveRole === 'ADMIN';
        const lessonGate = resolveChallengeLessonGate({
          challengeSlug: ch.slug,
          challengeCategory: ch.category,
          unlockItems,
          bypassLock: bypassLessonLock || isSolved,
        });
        const safeChallenge = { ...ch } as Record<string, unknown>;
        if (!isAdmin) {
          delete safeChallenge.proxmoxNode;
          delete safeChallenge.templateNode;
          delete safeChallenge.templateId;
          delete safeChallenge.storagePool;
          delete safeChallenge.dockerImage;
        }
        return {
          category: ch.category,
          difficulty: ch.difficulty,
          name: ch.name,
          isSolved,
          isBlocked,
          isLockedByLesson: lessonGate.isLockedByLesson,
          payload: {
            ...safeChallenge,
            links: normalizeChallengeLinksFromDb(ch.links),
            isSolved,
            isBlocked,
            isLockedByLesson: lessonGate.isLockedByLesson,
            requiredLessonId: lessonGate.requiredLessonId,
            requiredLessonTitle: lessonGate.requiredLessonTitle,
            lessonProgressPercent: lessonGate.lessonProgressPercent,
            lessonRewardAwarded: lessonGate.lessonRewardAwarded,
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
          },
        };
      })
      // Renditje me 3 grupe:
      // 0 = Të pazgjidhurat & të hapura në fillim
      // 1 = Të mbyllurat nga mësimi ose të bllokuarat në mes
      // 2 = Të zgjidhurat në fund
      .sort((a, b) => {
        const groupOf = (item: { isSolved: boolean; isBlocked: boolean; isLockedByLesson: boolean }) => {
          if (item.isSolved) return 2;
          if (item.isBlocked || item.isLockedByLesson) return 1;
          return 0;
        };
        const groupDiff = groupOf(a) - groupOf(b);
        if (groupDiff !== 0) return groupDiff;
        const catCmp = a.category.localeCompare(b.category);
        if (catCmp !== 0) return catCmp;
        const rankDiff = getDifficultyRank(a.difficulty) - getDifficultyRank(b.difficulty);
        if (rankDiff !== 0) return rankDiff;
        return a.name.localeCompare(b.name, undefined, {
          numeric: true,
          sensitivity: 'base',
        });
      })
      .map((entry) => entry.payload);

    res.status(200).json(visibleChallenges);
  } catch (err) {
    console.error('[ChallengeController] listChallenges error:', err);
    res.status(500).json({ error: 'Failed to list challenges' });
  }
};

// Helper i përbashkët KISS: zbaton gate-in e mësimeve (>75%) edhe te dorëzimet (submit-flag, check, manual-review).
// Ruan fail-open nëse CT 106 bie dhe bypass për ADMIN, CTFTester dhe sfidat tashmë të zgjidhura.
async function checkLessonGateForSubmission(
  userId: string,
  jwtIsTester: boolean | undefined,
  challengeId: string
): Promise<{ locked: false } | { locked: true; message: string; requiredLessonId: string | null }> {
  const [challenge, dbUser, existingSubmission] = await Promise.all([
    prisma.challenge.findUnique({
      where: { id: challengeId },
      select: { id: true, slug: true, category: true },
    }),
    prisma.user.findUnique({
      where: { id: userId },
      select: { role: true, level: true, team: true, isTester: true },
    }),
    prisma.submission.findUnique({
      where: { userId_challengeId: { userId, challengeId } },
      select: { id: true },
    }),
  ]);

  if (!challenge || existingSubmission) {
    return { locked: false };
  }

  const effectiveRole = dbUser?.role === 'ADMIN' ? 'ADMIN' : 'USER';
  const effectiveIsTester = Boolean(dbUser?.isTester || jwtIsTester);
  if (effectiveRole === 'ADMIN' || effectiveIsTester) {
    return { locked: false };
  }

  const unlockItems = await getUserLessonUnlockStatus({
    userId,
    level: dbUser?.level ?? 'Easy',
    team: dbUser?.team ?? null,
    isAdmin: false,
    isTester: false,
  });

  const gate = resolveChallengeLessonGate({
    challengeSlug: challenge.slug,
    challengeCategory: challenge.category,
    unlockItems,
    bypassLock: false,
  });

  if (!gate.isLockedByLesson) {
    return { locked: false };
  }

  return {
    locked: true,
    requiredLessonId: gate.requiredLessonId,
    message: gate.requiredLessonTitle
      ? `Përfundoni mësimin "${gate.requiredLessonTitle}" (>75%) para se të dorëzoni këtë sfidë.`
      : 'Përfundoni mësimin përkatës (>75%) para se të dorëzoni këtë sfidë.',
  };
}

export const submitChallengeFlag = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  const { id } = req.params;
  const { flag } = req.body as { flag?: string };

  try {
    const lessonLock = await checkLessonGateForSubmission(req.user.id, req.user.isTester, id);
    if (lessonLock.locked) {
      res.status(403).json({
        ok: false,
        solved: false,
        code: 'LESSON_LOCKED',
        requiredLessonId: lessonLock.requiredLessonId,
        message: lessonLock.message,
      });
      return;
    }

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
    const lessonLock = await checkLessonGateForSubmission(req.user.id, req.user.isTester, id);
    if (lessonLock.locked) {
      res.status(403).json({
        ok: false,
        solved: false,
        code: 'LESSON_LOCKED',
        requiredLessonId: lessonLock.requiredLessonId,
        message: lessonLock.message,
      });
      return;
    }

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
    const lessonLock = await checkLessonGateForSubmission(req.user.id, req.user.isTester, id);
    if (lessonLock.locked) {
      res.status(403).json({
        ok: false,
        solved: false,
        code: 'LESSON_LOCKED',
        requiredLessonId: lessonLock.requiredLessonId,
        message: lessonLock.message,
      });
      return;
    }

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
