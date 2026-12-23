import net from 'node:net';
import {
  ChallengeAccessStatus,
  InstanceStatus,
  Prisma,
  ReportCategory,
  ReportStatus,
  ReviewStatus,
} from '@prisma/client';
import { auditLog } from '../lib/audit-log';
import { prisma } from '../lib/prisma';
import { challengeHostService } from './challenge-host.service';
import { labProxyService } from './lab-proxy.service';
import { provisionTracker } from './provision-tracker.service';
import { canUserAccessChallenge } from '../lib/difficulty';
import { canUserAccessTeamChallenge, TEAM_LABELS_SQ } from '../lib/teams';
import {
  evaluateFlagAntiCheatPolicy,
  evaluateHttpCheckResult,
  normalizeAutoCheckConfigFromDb,
  safeCompareStrings,
} from '../lib/challenge-verification';
import {
  calculateGameTheoryScoreForUser,
  GameTheoryScoreBreakdown,
} from '../lib/game-theory-scoring';
import {
  acquireDistributedLock,
  consumeSlidingRateLimit,
  recordSlidingEvent,
  tryAcquireCooldown,
} from '../lib/redis';

const RATE_WINDOW_MS = 60_000;
const MAX_FLAG_ATTEMPTS_PER_MINUTE = 15;
const AUTO_CHECK_SILENT_COOLDOWN_MS = 15_000;
const WRONG_FLAG_TRACK_WINDOW_MS = 30 * 60 * 1000;
const MAX_WRONG_FLAG_GUESSES_BEFORE_COOLDOWN = 12;
const COLLUSION_LEAK_WINDOW_MS = 24 * 60 * 60 * 1000;

const PASSIVE_CHECK_BATCH_SIZE = 25;
let passiveAutoChecksRunning = false;

export interface VerificationResultPayload {
  ok: boolean;
  statusCode: number;
  solved: boolean;
  blocked?: boolean;
  alreadySolved?: boolean;
  pointsEarned?: number;
  scoreBreakdown?: GameTheoryScoreBreakdown | null;
  message: string;
  submission?: any;
  details?: string;
}

/**
 * Checks whether the user has at least one opened/started lab instance for this challenge
 * (optionally after an admin unblock timestamp).
 */
export async function hasUserOpenedChallenge(
  userId: string,
  challengeId: string,
  afterDate?: Date | null
): Promise<boolean> {
  const opened = await prisma.instance.findFirst({
    where: {
      userId,
      challengeId,
      OR: [{ startedAt: { not: null } }, { status: InstanceStatus.RUNNING }],
      ...(afterDate ? { createdAt: { gte: afterDate } } : {}),
    },
    select: { id: true },
  });
  return Boolean(opened);
}

/**
 * Computes the user's effective base points for a challenge after subtracting any admin unblock penalty.
 */
export async function getChallengeAccessAndEffectivePoints(
  userId: string,
  challengeId: string,
  originalPoints: number
): Promise<{
  access: Awaited<ReturnType<typeof prisma.challengeUserAccess.findUnique>>;
  isBlocked: boolean;
  penaltyPoints: number;
  effectiveBasePoints: number;
}> {
  const access = await prisma.challengeUserAccess.findUnique({
    where: { userId_challengeId: { userId, challengeId } },
  });
  const penaltyPoints = Math.max(0, access?.penaltyPoints ?? 0);
  const effectiveBasePoints = Math.max(0, originalPoints - penaltyPoints);
  return {
    access,
    isBlocked: access?.status === ChallengeAccessStatus.BLOCKED,
    penaltyPoints,
    effectiveBasePoints,
  };
}

/**
 * Persists or updates a VIOLATION report for the Admin notification queue
 * so Admin can inspect cheat attempts at any time and decide how/when to act.
 */
async function notifyAdminAboutAntiCheat(params: {
  userId: string;
  challengeId: string;
  challengeName?: string | null;
  username?: string | null;
  cheatCode: string;
  title?: string;
  description: string;
}): Promise<void> {
  if (typeof prisma.bugReport?.findFirst !== 'function') {
    return;
  }
  const pageContext = `ANTICHEAT:${params.cheatCode}`.slice(0, 240);
  const whoLabel = params.username ? `@${params.username}` : `user:${params.userId.slice(0, 8)}`;
  const challengeLabel = params.challengeName || 'Sfidë CTF';
  const title = (params.title || `🚫 Mashtrim Anti-Cheat: ${challengeLabel} (${whoLabel})`).slice(0, 200);
  const description = params.description.slice(0, 4000);

  try {
    const existingOpen = await prisma.bugReport.findFirst({
      where: {
        userId: params.userId,
        challengeId: params.challengeId,
        category: ReportCategory.VIOLATION,
        pageContext,
        status: { in: [ReportStatus.OPEN, ReportStatus.REVIEWING] },
      },
      select: { id: true },
    });

    if (existingOpen && typeof prisma.bugReport?.update === 'function') {
      await prisma.bugReport.update({
        where: { id: existingOpen.id },
        data: { title, description },
      });
    } else if (typeof prisma.bugReport?.create === 'function') {
      await prisma.bugReport.create({
        data: {
          userId: params.userId,
          category: ReportCategory.VIOLATION,
          title,
          description,
          challengeId: params.challengeId,
          pageContext,
          status: ReportStatus.OPEN,
        },
      });
    }
  } catch (err: any) {
    console.warn('[VerificationService] Failed to create admin anti-cheat notification:', err?.message);
  }
}

/**
 * Seals a challenge as BLOCKED (0 points) when anti-cheat detects submission without an active lab,
 * stolen/shared dynamic flags, brute-force guessing, or Game-Theory CRITICAL fraud, and notifies Admin.
 */
async function blockChallengeForCheating(params: {
  userId: string;
  challengeId: string;
  challengeName?: string | null;
  username?: string | null;
  cheatCode?: string;
  reason: string;
  auditEvent?: string;
  auditExtra?: Record<string, unknown>;
  notifyAdmin?: boolean;
}): Promise<void> {
  const now = new Date();
  await prisma.challengeUserAccess.upsert({
    where: {
      userId_challengeId: {
        userId: params.userId,
        challengeId: params.challengeId,
      },
    },
    create: {
      userId: params.userId,
      challengeId: params.challengeId,
      status: ChallengeAccessStatus.BLOCKED,
      penaltyPoints: 0,
      reason: params.reason.slice(0, 500),
      blockedAt: now,
    },
    update: {
      status: ChallengeAccessStatus.BLOCKED,
      reason: params.reason.slice(0, 500),
      blockedAt: now,
    },
  });
  auditLog(params.auditEvent || 'ANTICHEAT_CHALLENGE_BLOCKED', {
    userId: params.userId,
    challengeId: params.challengeId,
    reason: params.reason.slice(0, 200),
    ...(params.auditExtra || {}),
  });
  if (params.notifyAdmin !== false) {
    await notifyAdminAboutAntiCheat({
      userId: params.userId,
      challengeId: params.challengeId,
      challengeName: params.challengeName,
      username: params.username,
      cheatCode: params.cheatCode || params.auditEvent || 'CHALLENGE_BLOCKED',
      description: `${params.reason}\n\nStatusi aktual: Sfida është VULOSUR e BLLOKUAR (0 pikë). Mund të vendosni ta zhbllokoni ose ta lini të bllokuar, me ose pa zbritje pikësh.`,
    });
  }
  await closeActiveInstancesOnChallengeCompletion(
    params.userId,
    params.challengeId,
    'ANTICHEAT_BLOCKED'
  );
}

function normalizeScoreBreakdown(raw: unknown): GameTheoryScoreBreakdown | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if ((raw as any).model !== 'GAME_THEORY_DYNAMIC') return null;
  return raw as GameTheoryScoreBreakdown;
}

/**
 * Enriches STOLEN_DYNAMIC_FLAG blocks with the source student's identity and detects
 * multi-student collusion rings when >= 2 distinct peers submit one student's dynamic flag.
 */
async function handleStolenDynamicFlagCollusion(params: {
  thiefUserId: string;
  thiefUsername?: string;
  ownerUserId: string;
  challengeId: string;
  challengeName: string;
}): Promise<{
  ownerUsername: string | null;
  ownerDisplayName: string | null;
  thiefCount: number;
}> {
  const ownerUser =
    typeof prisma.user?.findUnique === 'function'
      ? await prisma.user
          .findUnique({
            where: { id: params.ownerUserId },
            select: { id: true, username: true, displayName: true, role: true, isTester: true },
          })
          .catch(() => null)
      : null;

  const thiefCount = await recordSlidingEvent(
    `leak:${params.challengeId}:${params.ownerUserId}`,
    COLLUSION_LEAK_WINDOW_MS,
    params.thiefUserId
  ).catch(() => 1);

  if (thiefCount >= 2 && params.ownerUserId !== params.thiefUserId) {
    auditLog('ANTICHEAT_COLLUSION_RING_DETECTED', {
      ownerUserId: params.ownerUserId,
      ownerUsername: ownerUser?.username ?? null,
      challengeId: params.challengeId,
      challengeName: params.challengeName,
      distinctThievesCount: thiefCount,
      latestThiefUserId: params.thiefUserId,
      latestThiefUsername: params.thiefUsername ?? null,
    });

    const ownerExistingSubmission =
      typeof prisma.submission?.findUnique === 'function'
        ? await prisma.submission
            .findUnique({
              where: {
                userId_challengeId: {
                  userId: params.ownerUserId,
                  challengeId: params.challengeId,
                },
              },
            })
            .catch(() => null)
        : null;

    const signalText = `Flag-u dinamik i @${ownerUser?.username || params.ownerUserId} u dorëzua nga ${thiefCount} studentë të tjerë (dyshim shpërndarjeje)`;

    if (ownerExistingSubmission && typeof prisma.submission?.update === 'function') {
      const existingBd = normalizeScoreBreakdown(ownerExistingSubmission.scoreBreakdown);
      const updatedBd: Record<string, unknown> = existingBd
        ? {
            ...existingBd,
            cheatRisk: {
              score: 100,
              level: 'CRITICAL',
              signals: Array.from(
                new Set([...(existingBd.cheatRisk?.signals || []), signalText])
              ),
            },
          }
        : {
            model: 'GAME_THEORY_DYNAMIC',
            basePoints: ownerExistingSubmission.points,
            minPoints: ownerExistingSubmission.points,
            attemptsCount: 1,
            extraAttempts: 0,
            extensionsCount: 0,
            extraMinutes: 0,
            priorSolversCount: 0,
            isFirstSolver: true,
            competitionFactor: 1,
            attemptFactor: 1,
            timeFactor: 1,
            combinedMultiplier: 1,
            awardedPoints: ownerExistingSubmission.points,
            cheatRisk: {
              score: 100,
              level: 'CRITICAL',
              signals: [signalText],
            },
            summary: `⚠ Risk Anti-Cheat 100/100: ${signalText}`,
          };

      await prisma.submission
        .update({
          where: { id: ownerExistingSubmission.id },
          data: {
            scoreBreakdown: updatedBd as unknown as Prisma.InputJsonValue,
            notes: ownerExistingSubmission.notes
              ? `${ownerExistingSubmission.notes} | ⚠ ${signalText}`.slice(0, 1000)
              : `⚠ ${signalText}`.slice(0, 1000),
          },
        })
        .catch(() => null);

      await notifyAdminAboutAntiCheat({
        userId: params.ownerUserId,
        challengeId: params.challengeId,
        challengeName: params.challengeName,
        username: ownerUser?.username ?? null,
        cheatCode: 'COLLUSION_RING',
        title: `🚨 Shpërndarje Flag-u Dinamik: ${params.challengeName} (@${ownerUser?.username || params.ownerUserId.slice(0, 8)})`,
        description: `${signalText}.\nStudenti i kishte marrë pikët tashmë; mund të rishikoni ose hiqni pikët nga regjistri i zgjidhjeve ose pikët totale.`,
      });
    } else if (ownerUser?.role !== 'ADMIN' && !ownerUser?.isTester) {
      const existingOwnerAccess = await prisma.challengeUserAccess
        .findUnique({
          where: {
            userId_challengeId: {
              userId: params.ownerUserId,
              challengeId: params.challengeId,
            },
          },
        })
        .catch(() => null);

      if (existingOwnerAccess?.status !== ChallengeAccessStatus.BLOCKED) {
        await blockChallengeForCheating({
          userId: params.ownerUserId,
          challengeId: params.challengeId,
          challengeName: params.challengeName,
          username: ownerUser?.username ?? null,
          cheatCode: 'COLLUSION_RING',
          reason: `Tentativë mashtrimi (Bashkëpunim / Shpërndarje Flag-u): ${signalText} për "${params.challengeName}".`,
          auditEvent: 'ANTICHEAT_COLLUSION_LEAKER_BLOCKED',
          auditExtra: { distinctThievesCount: thiefCount },
        }).catch(() => null);
      }
    }
  }

  return {
    ownerUsername: ownerUser?.username ?? null,
    ownerDisplayName: ownerUser?.displayName ?? null,
    thiefCount,
  };
}

async function checkFlagRateLimit(userId: string): Promise<boolean> {
  const res = await consumeSlidingRateLimit(`flag:${userId}`, RATE_WINDOW_MS, MAX_FLAG_ATTEMPTS_PER_MINUTE);
  return res.allowed;
}

function matchesOutputExpectation(stdout: string, expectedOutput: string): boolean {
  const expected = expectedOutput.trim();
  if (!expected) return true;
  if (stdout.includes(expected)) return true;
  try {
    const decoded = Buffer.from(stdout.trim(), 'base64').toString('utf8');
    if (decoded.includes(expected)) return true;
  } catch {
    // ignore non-base64 stdout
  }
  return false;
}

/**
 * Seals and stops any active lab instances for this user & challenge once submitted/completed,
 * preserving attempt history and launching Proxmox/Docker cleanup asynchronously.
 */
async function closeActiveInstancesOnChallengeCompletion(
  userId: string,
  challengeId: string,
  reason: 'CHALLENGE_COMPLETED' | 'SUBMITTED_FOR_REVIEW' | 'ANTICHEAT_BLOCKED'
): Promise<void> {
  try {
    const activeInstances = await prisma.instance.findMany({
      where: {
        userId,
        challengeId,
        status: { in: [InstanceStatus.PROVISIONING, InstanceStatus.RUNNING, InstanceStatus.STOPPING] },
      },
      include: {
        challenge: { select: { runtimeType: true } },
      },
    });

    if (activeInstances.length === 0) return;
    const stoppedAt = new Date();

    for (const inst of activeInstances) {
      provisionTracker.stopTracking(inst.id);
      if (inst.hostUrl && inst.hostUrl.startsWith('provisioning://')) {
        const jobId = inst.hostUrl.slice('provisioning://'.length);
        challengeHostService.cancelProvisionJob(jobId).catch(() => null);
      }

      await prisma.instance
        .update({
          where: { id: inst.id },
          data: {
            status: InstanceStatus.STOPPED,
            stoppedAt,
            stopReason: reason,
            lastVmid: inst.vmid ?? inst.lastVmid ?? null,
            vmid: null,
            containerId: null,
          },
        })
        .catch(() => null);

      challengeHostService
        .deprovision({
          vmid: inst.vmid,
          proxmoxNode: inst.proxmoxNode,
          runtimeType: inst.challenge?.runtimeType,
          containerId: inst.containerId,
          containerName: inst.containerName,
        })
        .catch((err) =>
          console.warn(`[VerificationService] Background deprovision warning for ${inst.id}:`, err?.message)
        );
    }

    labProxyService.invalidateCache();
  } catch (err: any) {
    console.warn('[VerificationService] closeActiveInstancesOnChallengeCompletion warning:', err?.message);
  }
}

export async function awardSubmissionAtomic(params: {
  userId: string;
  challengeId: string;
  instanceId?: string | null;
  flagLabel: string;
  verificationMethod: string;
  points: number;
  originalChallengePoints?: number;
  adminPenaltyPoints?: number;
  useGameTheory?: boolean;
  precomputedBreakdown?: GameTheoryScoreBreakdown | null;
  notes?: string | null;
  reviewedById?: string | null;
}): Promise<{
  created: boolean;
  submission: any;
  pointsEarned: number;
  scoreBreakdown: GameTheoryScoreBreakdown | null;
}> {
  const existingPre = await prisma.submission.findUnique({
    where: {
      userId_challengeId: {
        userId: params.userId,
        challengeId: params.challengeId,
      },
    },
  });

  if (existingPre) {
    return {
      created: false,
      submission: existingPre,
      pointsEarned: existingPre.points,
      scoreBreakdown: normalizeScoreBreakdown(existingPre.scoreBreakdown),
    };
  }

  let breakdown: GameTheoryScoreBreakdown | null = null;
  let resolvedPoints = Math.max(0, Math.floor(params.points));

  if (params.useGameTheory) {
    breakdown =
      params.precomputedBreakdown ??
      (await calculateGameTheoryScoreForUser({
        userId: params.userId,
        challengeId: params.challengeId,
        basePoints: params.points,
        originalBasePoints: params.originalChallengePoints,
        adminPenaltyPoints: params.adminPenaltyPoints,
      }));
    resolvedPoints = breakdown.awardedPoints;
  } else if (params.precomputedBreakdown) {
    breakdown = {
      ...params.precomputedBreakdown,
      adminOverridePoints: resolvedPoints,
      summary: `${params.precomputedBreakdown.summary} · Override nga Admini: ${resolvedPoints} pikë`,
    };
  }

  const combinedNote = breakdown
    ? params.notes
      ? `${params.notes} | ${breakdown.summary}`
      : breakdown.summary
    : params.notes || null;

  try {
    const result = await prisma.$transaction(async (tx) => {
      const existing = await tx.submission.findUnique({
        where: {
          userId_challengeId: {
            userId: params.userId,
            challengeId: params.challengeId,
          },
        },
      });

      if (existing) {
        return {
          created: false,
          submission: existing,
          pointsEarned: existing.points,
          scoreBreakdown: normalizeScoreBreakdown(existing.scoreBreakdown),
        };
      }

      const created = await tx.submission.create({
        data: {
          userId: params.userId,
          challengeId: params.challengeId,
          instanceId: params.instanceId ?? null,
          flag: params.flagLabel.slice(0, 250),
          verificationMethod: params.verificationMethod,
          points: resolvedPoints,
          scoreBreakdown: (breakdown || {}) as unknown as Prisma.InputJsonValue,
          notes: combinedNote ? combinedNote.slice(0, 1000) : null,
          reviewedById: params.reviewedById ?? null,
        },
      });

      await tx.verificationRequest.updateMany({
        where: {
          userId: params.userId,
          challengeId: params.challengeId,
          status: ReviewStatus.PENDING,
        },
        data: {
          status: ReviewStatus.APPROVED,
          reviewedById: params.reviewedById ?? null,
          reviewedAt: new Date(),
          reviewerNotes:
            combinedNote || 'U konfirmua dhe u pikëzua automatikisht.',
        },
      });

      return {
        created: true,
        submission: created,
        pointsEarned: created.points,
        scoreBreakdown: breakdown,
      };
    });

    if (result.created && breakdown?.cheatRisk && breakdown.cheatRisk.score >= 70) {
      auditLog('ANTICHEAT_HIGH_RISK_SUBMISSION', {
        userId: params.userId,
        challengeId: params.challengeId,
        verificationMethod: params.verificationMethod,
        riskScore: breakdown.cheatRisk.score,
        level: breakdown.cheatRisk.level,
        signals: breakdown.cheatRisk.signals,
        awardedPoints: result.pointsEarned,
      });
    }

    await closeActiveInstancesOnChallengeCompletion(
      params.userId,
      params.challengeId,
      'CHALLENGE_COMPLETED'
    );

    return result;
  } catch (err: any) {
    // Handle race condition P2002 gracefully
    if (err?.code === 'P2002') {
      const existing = await prisma.submission.findUnique({
        where: {
          userId_challengeId: {
            userId: params.userId,
            challengeId: params.challengeId,
          },
        },
      });
      if (existing) {
        return {
          created: false,
          submission: existing,
          pointsEarned: existing.points,
          scoreBreakdown: normalizeScoreBreakdown(existing.scoreBreakdown),
        };
      }
    }
    throw err;
  }
}

export async function verifyFlagForUser(params: {
  userId: string;
  userRole?: string;
  challengeId: string;
  flag: string;
}): Promise<VerificationResultPayload> {
  if (!(await checkFlagRateLimit(params.userId))) {
    return {
      ok: false,
      statusCode: 429,
      solved: false,
      message: 'Shumë tentativa brenda 1 minute. Prisni pak dhe provoni përsëri.',
    };
  }

  const submittedFlag = String(params.flag || '').trim();
  if (!submittedFlag) {
    return {
      ok: false,
      statusCode: 400,
      solved: false,
      message: 'Ju lutem shkruani Flag-un përpara se ta dorëzoni.',
    };
  }

  const [challenge, dbUser, existingSubmission, accessInfo] = await Promise.all([
    prisma.challenge.findUnique({
      where: { id: params.challengeId },
      select: {
        id: true,
        name: true,
        points: true,
        isEnabled: true,
        difficulty: true,
        targetTeam: true,
        verificationType: true,
        flag: true,
        dynamicFlag: true,
        flagCaseSensitive: true,
      },
    }),
    prisma.user.findUnique({
      where: { id: params.userId },
      select: { username: true, role: true, level: true, team: true, isTester: true },
    }),
    prisma.submission.findUnique({
      where: {
        userId_challengeId: { userId: params.userId, challengeId: params.challengeId },
      },
    }),
    prisma.challengeUserAccess.findUnique({
      where: {
        userId_challengeId: { userId: params.userId, challengeId: params.challengeId },
      },
    }),
  ]);

  if (!challenge) {
    return { ok: false, statusCode: 404, solved: false, message: 'Sfida nuk u gjet.' };
  }

  if (accessInfo?.status === ChallengeAccessStatus.BLOCKED) {
    return {
      ok: false,
      statusCode: 403,
      solved: false,
      blocked: true,
      pointsEarned: 0,
      message:
        'Kjo sfidë është e BLLOKUAR për tentativë mashtrimi (0 pikë). Vetëm administratori mund ta shqyrtojë dhe vendosë nëse do ta zhbllokojë (me ose pa penalizim).',
    };
  }

  if (existingSubmission) {
    return {
      ok: true,
      statusCode: 200,
      solved: true,
      alreadySolved: true,
      pointsEarned: existingSubmission.points,
      scoreBreakdown: normalizeScoreBreakdown(existingSubmission.scoreBreakdown),
      submission: existingSubmission,
      message: `Këtë sfidë e keni zgjidhur tashmë (+${existingSubmission.points} pikë).`,
    };
  }

  const effectiveRole = dbUser?.role === 'ADMIN' ? 'ADMIN' : 'USER';
  const effectiveLevel = dbUser?.level ?? 'Easy';
  if (!challenge.isEnabled && effectiveRole !== 'ADMIN') {
    return { ok: false, statusCode: 403, solved: false, message: 'Kjo sfidë është e çaktivizuar.' };
  }
  if (!canUserAccessChallenge(effectiveRole, effectiveLevel, challenge.difficulty, Boolean(dbUser?.isTester))) {
    return {
      ok: false,
      statusCode: 403,
      solved: false,
      message: `Kjo sfidë kërkon kategorinë "${challenge.difficulty}".`,
    };
  }
  if (!canUserAccessTeamChallenge(effectiveRole, dbUser?.team, challenge.targetTeam)) {
    return {
      ok: false,
      statusCode: 403,
      solved: false,
      message: `Kjo sfidë është e dedikuar vetëm për ${TEAM_LABELS_SQ[challenge.targetTeam!]} (ose Purple Team).`,
    };
  }

  if (challenge.verificationType !== 'FLAG') {
    return {
      ok: false,
      statusCode: 400,
      solved: false,
      message:
        challenge.verificationType === 'AUTO_CHECK'
          ? 'Kjo sfidë përdor Kontroll Automatik — përdorni butonin "Kontrollo & Verifiko Tani".'
          : 'Kjo sfidë përdor Vlerësim Manual — dërgoni provën/shënimet për vlerësim te Admini.',
    };
  }

  let matchedInstanceId: string | null = null;
  let matchedMethod: 'FLAG' | 'DYNAMIC_FLAG' = challenge.dynamicFlag ? 'DYNAMIC_FLAG' : 'FLAG';

  if (effectiveRole === 'ADMIN') {
    if (challenge.dynamicFlag) {
      const adminInstances = await prisma.instance.findMany({
        where: {
          userId: params.userId,
          challengeId: challenge.id,
          dynamicFlag: { not: null },
        },
        orderBy: { createdAt: 'desc' },
        take: 5,
        select: { id: true, dynamicFlag: true },
      });
      const hit = adminInstances.find(
        (inst) =>
          inst.dynamicFlag &&
          safeCompareStrings(submittedFlag, inst.dynamicFlag, challenge.flagCaseSensitive)
      );
      if (!hit) {
        return {
          ok: false,
          statusCode: 400,
          solved: false,
          message: 'Flag i pasaktë. Kontrolloni dhe provoni përsëri.',
        };
      }
      matchedInstanceId = hit.id;
      matchedMethod = 'DYNAMIC_FLAG';
    } else if (challenge.flag) {
      if (!safeCompareStrings(submittedFlag, challenge.flag, challenge.flagCaseSensitive)) {
        return {
          ok: false,
          statusCode: 400,
          solved: false,
          message: 'Flag i pasaktë. Kontrolloni dhe provoni përsëri.',
        };
      }
      const latestAdminInst = await prisma.instance.findFirst({
        where: { userId: params.userId, challengeId: challenge.id },
        orderBy: { createdAt: 'desc' },
        select: { id: true },
      });
      matchedInstanceId = latestAdminInst?.id ?? null;
      matchedMethod = 'FLAG';
    } else {
      return {
        ok: false,
        statusCode: 400,
        solved: false,
        message: 'Administratori nuk ka konfiguruar ende një Flag për këtë sfidë.',
      };
    }
  } else {
    const unblockCutoff = accessInfo?.unblockedAt ?? null;
    const [userInstances, otherUsersDynamicHits] = await Promise.all([
      prisma.instance.findMany({
        where: {
          userId: params.userId,
          challengeId: challenge.id,
        },
        orderBy: { createdAt: 'desc' },
        take: 25,
        select: {
          id: true,
          status: true,
          createdAt: true,
          startedAt: true,
          dynamicFlag: true,
        },
      }),
      challenge.dynamicFlag
        ? prisma.instance.findMany({
            where: {
              userId: { not: params.userId },
              dynamicFlag: challenge.flagCaseSensitive
                ? { equals: submittedFlag }
                : { equals: submittedFlag, mode: 'insensitive' },
            },
            orderBy: { createdAt: 'desc' },
            take: 5,
            select: { id: true, userId: true, challengeId: true, dynamicFlag: true },
          })
        : Promise.resolve<
            Array<{
              id: string;
              userId: string;
              challengeId: string;
              dynamicFlag: string | null;
            }>
          >([]),
    ]);

    const isEligibleActiveRunning = (inst: (typeof userInstances)[number]): boolean => {
      if (inst.status !== InstanceStatus.RUNNING) return false;
      if (!unblockCutoff) return true;
      return (
        inst.createdAt.getTime() >= unblockCutoff.getTime() ||
        (inst.startedAt !== null && inst.startedAt.getTime() >= unblockCutoff.getTime())
      );
    };

    const activeRunningInstances = userInstances.filter(isEligibleActiveRunning);
    const hasActiveRunningInstance = activeRunningInstances.length > 0;
    const hasProvisioningInstance = userInstances.some(
      (inst) =>
        inst.status === InstanceStatus.PROVISIONING &&
        (!unblockCutoff || inst.createdAt.getTime() >= unblockCutoff.getTime())
    );

    const activeRunningDynamicFlags = activeRunningInstances.flatMap((inst) =>
      inst.dynamicFlag ? [{ id: inst.id, dynamicFlag: inst.dynamicFlag }] : []
    );

    const activeRunningIdSet = new Set(activeRunningInstances.map((i) => i.id));
    const closedOrPreUnblockDynamicFlags = userInstances.flatMap((inst) =>
      !activeRunningIdSet.has(inst.id) && inst.dynamicFlag
        ? [{ id: inst.id, dynamicFlag: inst.dynamicFlag }]
        : []
    );

    const otherUsersDynamicFlags = otherUsersDynamicHits.flatMap((hit) =>
      hit.dynamicFlag
        ? [
            {
              id: hit.id,
              userId: hit.userId,
              challengeId: hit.challengeId,
              dynamicFlag: hit.dynamicFlag,
            },
          ]
        : []
    );

    const policyResult = evaluateFlagAntiCheatPolicy({
      submittedFlag,
      dynamicFlagEnabled: Boolean(challenge.dynamicFlag),
      caseSensitive: challenge.flagCaseSensitive,
      staticFlag: challenge.flag,
      hasActiveRunningInstance,
      hasProvisioningInstance,
      activeRunningInstanceId: activeRunningInstances[0]?.id ?? null,
      activeRunningDynamicFlags,
      closedOrPreUnblockDynamicFlags,
      otherUsersDynamicFlags,
    });

    if (policyResult.action === 'MISSING_CONFIG') {
      return {
        ok: false,
        statusCode: 400,
        solved: false,
        message: 'Administratori nuk ka konfiguruar ende një Flag për këtë sfidë.',
      };
    }

    if (policyResult.action === 'BLOCK_CHEAT') {
      let ownerContext: {
        ownerUsername: string | null;
        ownerDisplayName: string | null;
        thiefCount: number;
      } | null = null;

      if (policyResult.code === 'STOLEN_DYNAMIC_FLAG' && policyResult.matchedOwnerUserId) {
        ownerContext = await handleStolenDynamicFlagCollusion({
          thiefUserId: params.userId,
          thiefUsername: dbUser?.username,
          ownerUserId: policyResult.matchedOwnerUserId,
          challengeId: challenge.id,
          challengeName: challenge.name,
        });
      }

      const ownerTag = ownerContext?.ownerUsername ? ` (@${ownerContext.ownerUsername})` : '';
      const cheatMessages: Record<typeof policyResult.code, { reason: string; userMsg: string }> = {
        STOLEN_DYNAMIC_FLAG: {
          reason: `Tentativë mashtrimi: dorëzoi Flag-un dinamik të studentit tjetër${ownerTag} për "${challenge.name}".`,
          userMsg:
            'Tentativë mashtrimi e zbuluar! Ky Flag dinamik i përket instancës së një studenti tjetër. Sfida u vulos si e BLLOKUAR me 0 pikë; administratori është njoftuar dhe vendos nëse do ta zhbllokojë ose të heqë pikë.',
        },
        UNOPENED_OR_CLOSED_DYNAMIC_FLAG: {
          reason: `Tentativë mashtrimi: dorëzoi Flag dinamik për "${challenge.name}" pa pasur laboratorin aktiv të hapur (RUNNING).`,
          userMsg:
            'Tentativë mashtrimi e zbuluar! Ju dorëzuat Flag-un pa pasur sfidën e hapur (RUNNING). Sfida u vulos si e BLLOKUAR me 0 pikë; administratori është njoftuar dhe vendos nëse do ta zhbllokojë ose të heqë pikë.',
        },
        TEMPLATE_FLAG_WITHOUT_LAB: {
          reason: `Tentativë mashtrimi: dorëzoi prefiksin/shabllonin e Flag-ut për "${challenge.name}" pa hapur laboratorin.`,
          userMsg:
            'Tentativë mashtrimi e zbuluar! Ju dorëzuat Flag-un pa hapur sfidën. Sfida u vulos si e BLLOKUAR me 0 pikë; administratori është njoftuar dhe vendos nëse do ta zhbllokojë ose të heqë pikë.',
        },
        STATIC_FLAG_WITHOUT_ACTIVE_LAB: {
          reason: `Tentativë mashtrimi: dorëzoi Flag-un e saktë për "${challenge.name}" pa pasur laboratorin e hapur (RUNNING).`,
          userMsg:
            'Tentativë mashtrimi e zbuluar! Ju dorëzuat Flag-un e saktë pa e hapur sfidën (RUNNING). Sfida u vulos si e BLLOKUAR me 0 pikë; administratori është njoftuar dhe vendos nëse do ta zhbllokojë ose të heqë pikë.',
        },
      };

      const chosen = cheatMessages[policyResult.code];
      await blockChallengeForCheating({
        userId: params.userId,
        challengeId: challenge.id,
        challengeName: challenge.name,
        username: dbUser?.username ?? null,
        cheatCode: policyResult.code,
        reason: chosen.reason,
        auditEvent:
          policyResult.code === 'STOLEN_DYNAMIC_FLAG'
            ? 'ANTICHEAT_STOLEN_DYNAMIC_FLAG'
            : 'ANTICHEAT_CHALLENGE_BLOCKED',
        auditExtra: {
          cheatCode: policyResult.code,
          ...(policyResult.matchedOwnerUserId
            ? { matchedOwnerUserId: policyResult.matchedOwnerUserId }
            : {}),
          ...(ownerContext?.ownerUsername
            ? { matchedOwnerUsername: ownerContext.ownerUsername, distinctThievesCount: ownerContext.thiefCount }
            : {}),
          ...(policyResult.matchedChallengeId
            ? { matchedChallengeId: policyResult.matchedChallengeId }
            : {}),
        },
      });

      return {
        ok: false,
        statusCode: 403,
        solved: false,
        blocked: true,
        pointsEarned: 0,
        message: chosen.userMsg,
      };
    }

    if (policyResult.action === 'REQUIRE_ACTIVE_LAB') {
      // Allow an in-flight PROVISIONING guest to finish booting without penalizing impatient clicks;
      // otherwise seal immediately so unopened/closed-lab flag submissions cannot bypass lab isolation.
      if (policyResult.provisioning) {
        return {
          ok: false,
          statusCode: 400,
          solved: false,
          message:
            'Laboratori juaj është ende duke u nisur (PROVISIONING). Prisni derisa statusi të bëhet RUNNING përpara se të dorëzoni Flag-un.',
        };
      }

      const hasOpened = await hasUserOpenedChallenge(
        params.userId,
        challenge.id,
        accessInfo?.unblockedAt
      );
      const cheatCode = hasOpened ? 'CLOSED_LAB_FLAG_ATTEMPT' : 'UNOPENED_CHALLENGE_FLAG_ATTEMPT';
      const cheatReason = hasOpened
        ? `Tentativë mashtrimi: dorëzoi Flag për "${challenge.name}" pa pasur laboratorin aktiv (RUNNING).`
        : `Tentativë mashtrimi: dorëzoi Flag për "${challenge.name}" pa e hapur laboratorin asnjëherë.`;

      await blockChallengeForCheating({
        userId: params.userId,
        challengeId: challenge.id,
        challengeName: challenge.name,
        username: dbUser?.username ?? null,
        cheatCode,
        reason: cheatReason,
        auditEvent: 'ANTICHEAT_FLAG_WITHOUT_ACTIVE_LAB',
        auditExtra: {
          hasOpenedBefore: hasOpened,
        },
      });

      return {
        ok: false,
        statusCode: 403,
        solved: false,
        blocked: true,
        pointsEarned: 0,
        message: hasOpened
          ? 'Tentativë mashtrimi e zbuluar! Ju dorëzuat Flag-un pa pasur laboratorin aktiv (RUNNING). Sfida u vulos si e BLLOKUAR me 0 pikë dhe administratori u njoftua.'
          : 'Tentativë mashtrimi e zbuluar! Ju dorëzuat Flag-un pa e hapur sfidën asnjëherë. Sfida u vulos si e BLLOKUAR me 0 pikë dhe administratori u njoftua.',
      };
    }

    if (policyResult.action === 'REJECT_WRONG_FLAG') {
      if (!policyResult.staleClosedSessionMatch) {
        const wrongAttempts = await recordSlidingEvent(
          `wrongflag:${params.userId}:${challenge.id}`,
          WRONG_FLAG_TRACK_WINDOW_MS
        ).catch(() => 0);

        if (wrongAttempts >= MAX_WRONG_FLAG_GUESSES_BEFORE_COOLDOWN) {
          await blockChallengeForCheating({
            userId: params.userId,
            challengeId: challenge.id,
            challengeName: challenge.name,
            username: dbUser?.username ?? null,
            cheatCode: 'FLAG_BRUTEFORCE',
            reason: `Tentativë mashtrimi (Brute-Force): ${wrongAttempts} dorëzime të pasakta radhazi për Flag-un e "${challenge.name}".`,
            auditEvent: 'ANTICHEAT_FLAG_BRUTEFORCE_BLOCKED',
            auditExtra: {
              username: dbUser?.username ?? null,
              wrongAttempts,
            },
          });
          return {
            ok: false,
            statusCode: 403,
            solved: false,
            blocked: true,
            pointsEarned: 0,
            message: `Tentativë brute-force e zbuluar (${wrongAttempts} gabime)! Sfida u vulos si e BLLOKUAR me 0 pikë dhe administratori u njoftua.`,
          };
        }

        if (wrongAttempts >= 4) {
          return {
            ok: false,
            statusCode: 400,
            solved: false,
            message: `Flag i pasaktë. Kujdes: tentativat e shumta të pasakta (${wrongAttempts}) ulin pikët në Teorinë e Lojërave.`,
          };
        }
      }

      return {
        ok: false,
        statusCode: 400,
        solved: false,
        message: policyResult.staleClosedSessionMatch
          ? 'Ky Flag i përket një sesioni të mëparshëm të mbyllur. Përdorni Flag-un e laboratorit tuaj aktual aktiv.'
          : 'Flag i pasaktë. Kontrolloni dhe provoni përsëri.',
      };
    }

    matchedInstanceId = policyResult.matchedInstanceId;
    matchedMethod = policyResult.method;
  }

  const penaltyPoints = Math.max(0, accessInfo?.penaltyPoints ?? 0);
  const effectiveBasePoints = Math.max(0, challenge.points - penaltyPoints);

  let precomputedGt: GameTheoryScoreBreakdown | null = null;
  if (effectiveRole !== 'ADMIN') {
    precomputedGt = await calculateGameTheoryScoreForUser({
      userId: params.userId,
      challengeId: challenge.id,
      basePoints: effectiveBasePoints,
      originalBasePoints: challenge.points,
      adminPenaltyPoints: penaltyPoints,
      unblockedAt: accessInfo?.unblockedAt ?? null,
    });

    if (!accessInfo?.unblockedAt && precomputedGt.cheatRisk && precomputedGt.cheatRisk.score >= 70) {
      const signalsText = precomputedGt.cheatRisk.signals.join('; ');
      await blockChallengeForCheating({
        userId: params.userId,
        challengeId: challenge.id,
        challengeName: challenge.name,
        username: dbUser?.username ?? null,
        cheatCode: 'GAME_THEORY_CRITICAL',
        reason: `Risk Kritik Anti-Cheat nga Teoria e Lojërave (${precomputedGt.cheatRisk.score}/100) për "${challenge.name}": ${signalsText}.`,
        auditEvent: 'ANTICHEAT_GAME_THEORY_CRITICAL_BLOCKED',
        auditExtra: {
          riskScore: precomputedGt.cheatRisk.score,
          signals: precomputedGt.cheatRisk.signals,
        },
      });

      return {
        ok: false,
        statusCode: 403,
        solved: false,
        blocked: true,
        pointsEarned: 0,
        scoreBreakdown: precomputedGt,
        message:
          `Sistemi Anti-Cheat (Teoria e Lojërave · Risk ${precomputedGt.cheatRisk.score}/100) e vulosi sfidën si të BLLOKUAR me 0 pikë (${signalsText}). Administratori u njoftua dhe vendos për hapat e mëtejshëm.`,
      };
    }

    if (precomputedGt.cheatRisk && precomputedGt.cheatRisk.score >= 45) {
      const signalsText = precomputedGt.cheatRisk.signals.join('; ');
      await notifyAdminAboutAntiCheat({
        userId: params.userId,
        challengeId: challenge.id,
        challengeName: challenge.name,
        username: dbUser?.username ?? null,
        cheatCode: 'GAME_THEORY_HIGH',
        title: `⚠ Risk i Lartë (${precomputedGt.cheatRisk.score}/100): ${challenge.name} (@${dbUser?.username || params.userId.slice(0, 8)})`,
        description: `Teoria e Lojërave regjistroi sinjale të dyshimta (${precomputedGt.cheatRisk.level} · ${precomputedGt.cheatRisk.score}/100): ${signalsText}.\nPikët u zbritën automatikisht në ${precomputedGt.awardedPoints} pikë; mund ta shqyrtoni ose ndëshkoni më tej kur të dëshironi.`,
      });
    }
  }

  const award = await awardSubmissionAtomic({
    userId: params.userId,
    challengeId: challenge.id,
    instanceId: matchedInstanceId,
    flagLabel: submittedFlag,
    verificationMethod: matchedMethod,
    points: effectiveBasePoints,
    originalChallengePoints: challenge.points,
    adminPenaltyPoints: penaltyPoints,
    useGameTheory: true,
    precomputedBreakdown: precomputedGt,
    notes:
      matchedMethod === 'DYNAMIC_FLAG'
        ? 'Flag dinamik unik u verifikua'
        : 'Flag statik CTF u verifikua',
  });

  return {
    ok: true,
    statusCode: 200,
    solved: true,
    alreadySolved: !award.created,
    pointsEarned: award.pointsEarned,
    scoreBreakdown: award.scoreBreakdown,
    submission: award.submission,
    message: award.created
      ? `Urime! Sfida "${challenge.name}" u vulos si e Kryer (+${award.pointsEarned} pikë).`
      : `Këtë sfidë e keni zgjidhur tashmë (+${award.pointsEarned} pikë).`,
  };
}

export async function runAutoCheckForInstance(
  instance: any,
  options: { silent?: boolean } = {}
): Promise<VerificationResultPayload> {
  if (!instance || !instance.challenge) {
    return { ok: false, statusCode: 404, solved: false, message: 'Instanca aktive nuk u gjet.' };
  }

  if (options.silent) {
    const canRun = await tryAcquireCooldown(
      `autocheck:${instance.id}`,
      AUTO_CHECK_SILENT_COOLDOWN_MS
    );
    if (!canRun) {
      return { ok: true, statusCode: 200, solved: false, message: 'Cooldown aktiv.' };
    }
  }

  const existing = await prisma.submission.findUnique({
    where: {
      userId_challengeId: {
        userId: instance.userId,
        challengeId: instance.challengeId,
      },
    },
  });

  if (existing) {
    return {
      ok: true,
      statusCode: 200,
      solved: true,
      alreadySolved: true,
      pointsEarned: existing.points,
      scoreBreakdown: normalizeScoreBreakdown(existing.scoreBreakdown),
      submission: existing,
      message: `Këtë sfidë e keni zgjidhur tashmë (+${existing.points} pikë).`,
    };
  }

  const accessInfo = await getChallengeAccessAndEffectivePoints(
    instance.userId,
    instance.challengeId,
    instance.challenge.points
  );
  if (accessInfo.isBlocked) {
    return {
      ok: false,
      statusCode: 403,
      solved: false,
      blocked: true,
      pointsEarned: 0,
      message:
        'Kjo sfidë është e BLLOKUAR për tentativë mashtrimi (0 pikë). Vetëm administratori mund ta shqyrtojë dhe vendosë nëse do ta zhbllokojë (me ose pa penalizim).',
    };
  }

  const ch = instance.challenge;
  if (ch.verificationType !== 'AUTO_CHECK') {
    return {
      ok: false,
      statusCode: 400,
      solved: false,
      message: 'Kjo sfidë nuk është konfiguruar për Kontroll Automatik.',
    };
  }

  const autoType = (ch.autoCheckType || 'HTTP_API').toUpperCase();
  const cfg = normalizeAutoCheckConfigFromDb(ch.autoCheckConfig);

  if (autoType === 'WEBHOOK') {
    return {
      ok: true,
      statusCode: 200,
      solved: false,
      message:
        'Lab-i ende nuk ka dërguar sinjalin e përfundimit (Webhook). Sapo ta kryeni detyrën brenda sistemit, pikët jepen automatikisht.',
    };
  }

  if (instance.status !== InstanceStatus.RUNNING) {
    return {
      ok: false,
      statusCode: 400,
      solved: false,
      message: 'Laboratori duhet të jetë në gjendje RUNNING për t’u kontrolluar automatikisht.',
    };
  }

  if (autoType === 'HTTP_API') {
    const pathPart = cfg.path || (cfg.juiceShopMode ? '/api/Challenges' : '/');
    if (!pathPart.startsWith('/') || pathPart.startsWith('//')) {
      return {
        ok: false,
        statusCode: 400,
        solved: false,
        message: 'Konfigurimi HTTP Path i sfidës nuk është i vlefshëm.',
      };
    }

    let baseHost = '';
    if (instance.ipAddress) {
      const rawIp = String(instance.ipAddress).trim();
      const port = Number(instance.internalPort || ch.internalPort || 3000);
      if (!net.isIPv4(rawIp) || !Number.isInteger(port) || port < 1 || port > 65535) {
        return {
          ok: false,
          statusCode: 400,
          solved: false,
          message: 'Adresa e brendshme ose porta e laboratorit është e pavlefshme.',
        };
      }
      baseHost = `http://${rawIp}:${port}`;
    } else if (instance.hostUrl) {
      try {
        const parsedHostUrl = new URL(String(instance.hostUrl));
        if (parsedHostUrl.protocol !== 'http:' && parsedHostUrl.protocol !== 'https:') {
          throw new Error('Invalid protocol');
        }
        baseHost = parsedHostUrl.origin;
      } catch {
        baseHost = '';
      }
    }

    if (!baseHost || !baseHost.startsWith('http')) {
      return {
        ok: false,
        statusCode: 400,
        solved: false,
        message: 'Adresa HTTP e laboratorit nuk është gati ende.',
      };
    }

    const probeUrl = `${baseHost}${pathPart}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);

    try {
      const response = await fetch(probeUrl, {
        method: cfg.method === 'POST' ? 'POST' : 'GET',
        redirect: 'manual',
        signal: controller.signal,
      });
      if (response.status >= 300 && response.status < 400) {
        return {
          ok: true,
          statusCode: 200,
          solved: false,
          message: 'Përgjigjja HTTP me redirect u refuzua për arsye sigurie.',
        };
      }
      const rawText = (await response.text().catch(() => '')).slice(0, 512_000);
      const evaluation = evaluateHttpCheckResult({
        statusCode: response.status,
        bodyText: rawText,
        cfg,
      });

      if (!evaluation.passed) {
        return {
          ok: true,
          statusCode: 200,
          solved: false,
          message: evaluation.reason,
        };
      }

      const award = await awardSubmissionAtomic({
        userId: instance.userId,
        challengeId: instance.challengeId,
        instanceId: instance.id,
        flagLabel: evaluation.proofLabel,
        verificationMethod: 'AUTO_HTTP',
        points: accessInfo.effectiveBasePoints,
        originalChallengePoints: ch.points,
        adminPenaltyPoints: accessInfo.penaltyPoints,
        useGameTheory: true,
        notes: evaluation.reason,
      });

      return {
        ok: true,
        statusCode: 200,
        solved: true,
        alreadySolved: !award.created,
        pointsEarned: award.pointsEarned,
        scoreBreakdown: award.scoreBreakdown,
        submission: award.submission,
        message: award.created
          ? `Urime! ${evaluation.reason} (+${award.pointsEarned} pikë).`
          : `Këtë sfidë e keni zgjidhur tashmë (+${award.pointsEarned} pikë).`,
      };
    } catch (err: any) {
      return {
        ok: options.silent ? true : false,
        statusCode: options.silent ? 200 : 502,
        solved: false,
        message: `Kontrolli HTTP dështoi (${err?.message || 'timeout'}). Sigurohuni që shërbimi brenda lab-it është aktiv.`,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  if (autoType === 'EXEC_COMMAND') {
    if (!cfg.command) {
      return {
        ok: false,
        statusCode: 400,
        solved: false,
        message: 'Komanda e verifikimit nuk është konfiguruar nga administratori.',
      };
    }

    try {
      let execRes: { exitCode: number; stdout: string; stderr: string };
      if (instance.vmid) {
        execRes = await challengeHostService.execInVm(instance.vmid, cfg.command, 12000);
      } else if (instance.containerId) {
        execRes = await challengeHostService.execInContainer(instance.containerId, cfg.command, 10000);
      } else {
        return {
          ok: false,
          statusCode: 400,
          solved: false,
          message: 'Instanca nuk ka kontejner ose VMID aktiv për ekzekutimin e komandës.',
        };
      }

      if (execRes.exitCode !== 0) {
        // Anti-Spoiler: mos i kthe studentit stderr/stdout raw — ruaji vetëm në log-et e serverit.
        console.warn(
          `[AutoCheck:EXEC] exit=${execRes.exitCode} challenge=${instance.challengeId} user=${instance.userId} output=${(execRes.stderr || execRes.stdout || '').slice(0, 250)}`
        );
        return {
          ok: true,
          statusCode: 200,
          solved: false,
          message: 'Kushti i verifikimit nuk u plotësua ende. Kontrolloni punën tuaj dhe provoni përsëri.',
        };
      }

      if (cfg.expectedOutput && !matchesOutputExpectation(execRes.stdout, cfg.expectedOutput)) {
        // Anti-Spoiler: mos e ekspozoni expectedOutput te studenti — vetëm në log-un e serverit.
        console.warn(
          `[AutoCheck:EXEC] output mismatch challenge=${instance.challengeId} user=${instance.userId} expected="${cfg.expectedOutput}"`
        );
        return {
          ok: true,
          statusCode: 200,
          solved: false,
          message: 'Kushti i verifikimit nuk u plotësua ende. Kontrolloni rezultatin e detyrës dhe provoni përsëri.',
        };
      }

      const award = await awardSubmissionAtomic({
        userId: instance.userId,
        challengeId: instance.challengeId,
        instanceId: instance.id,
        flagLabel: 'AUTO:EXEC_OK',
        verificationMethod: 'AUTO_EXEC',
        points: accessInfo.effectiveBasePoints,
        originalChallengePoints: ch.points,
        adminPenaltyPoints: accessInfo.penaltyPoints,
        useGameTheory: true,
        notes: 'Komanda e verifikimit automatik brenda laboratorit kaloi me exit code 0.',
      });

      return {
        ok: true,
        statusCode: 200,
        solved: true,
        alreadySolved: !award.created,
        pointsEarned: award.pointsEarned,
        scoreBreakdown: award.scoreBreakdown,
        submission: award.submission,
        message: award.created
          ? `Urime! Kontrolli automatik brenda laboratorit kaloi me sukses (+${award.pointsEarned} pikë).`
          : `Këtë sfidë e keni zgjidhur tashmë (+${award.pointsEarned} pikë).`,
      };
    } catch (err: any) {
      return {
        ok: options.silent ? true : false,
        statusCode: options.silent ? 200 : 502,
        solved: false,
        message: err?.message || 'Kontrolli automatik me komandë dështoi.',
      };
    }
  }

  return {
    ok: false,
    statusCode: 400,
    solved: false,
    message: `Lloji i kontrollit automatik "${autoType}" nuk mbështetet.`,
  };
}

export async function checkAutoVerificationForUser(params: {
  userId: string;
  challengeId: string;
}): Promise<VerificationResultPayload> {
  const [activeInstance, existing, accessInfo, challengeMeta, userMeta] = await Promise.all([
    prisma.instance.findFirst({
      where: {
        userId: params.userId,
        challengeId: params.challengeId,
        status: { in: [InstanceStatus.RUNNING, InstanceStatus.PROVISIONING] },
      },
      orderBy: { createdAt: 'desc' },
      include: { challenge: true },
    }),
    prisma.submission.findUnique({
      where: {
        userId_challengeId: { userId: params.userId, challengeId: params.challengeId },
      },
    }),
    prisma.challengeUserAccess.findUnique({
      where: {
        userId_challengeId: { userId: params.userId, challengeId: params.challengeId },
      },
    }),
    prisma.challenge.findUnique({
      where: { id: params.challengeId },
      select: { id: true, name: true },
    }),
    prisma.user.findUnique({
      where: { id: params.userId },
      select: { role: true, username: true },
    }),
  ]);

  if (accessInfo?.status === ChallengeAccessStatus.BLOCKED) {
    return {
      ok: false,
      statusCode: 403,
      solved: false,
      blocked: true,
      pointsEarned: 0,
      message:
        'Kjo sfidë është e BLLOKUAR për tentativë mashtrimi (0 pikë). Administratori është njoftuar dhe vendos nëse do ta zhbllokojë ose të heqë pikë.',
    };
  }

  if (existing) {
    return {
      ok: true,
      statusCode: 200,
      solved: true,
      alreadySolved: true,
      pointsEarned: existing.points,
      scoreBreakdown: normalizeScoreBreakdown(existing.scoreBreakdown),
      submission: existing,
      message: `Këtë sfidë e keni zgjidhur tashmë (+${existing.points} pikë).`,
    };
  }

  if (!activeInstance) {
    if (userMeta?.role !== 'ADMIN' && challengeMeta) {
      const hasOpened = await hasUserOpenedChallenge(
        params.userId,
        params.challengeId,
        accessInfo?.unblockedAt
      );
      if (!hasOpened) {
        await blockChallengeForCheating({
          userId: params.userId,
          challengeId: params.challengeId,
          challengeName: challengeMeta.name,
          username: userMeta?.username ?? null,
          cheatCode: 'AUTO_CHECK_WITHOUT_LAB',
          reason: `Tentativë mashtrimi: kërkoi verifikim automatik për "${challengeMeta.name}" pa e hapur laboratorin asnjëherë.`,
          auditEvent: 'ANTICHEAT_AUTO_CHECK_WITHOUT_LAB',
        });
        return {
          ok: false,
          statusCode: 403,
          solved: false,
          blocked: true,
          pointsEarned: 0,
          message:
            'Tentativë mashtrimi e zbuluar! Kërkuat verifikim pa e hapur laboratorin asnjëherë. Sfida u vulos si e BLLOKUAR me 0 pikë dhe administratori u njoftua.',
        };
      }
    }

    return {
      ok: false,
      statusCode: 400,
      solved: false,
      message: 'Nisni fillimisht laboratorin e kësaj sfide që sistemi ta verifikojë automatikisht.',
    };
  }

  return runAutoCheckForInstance(activeInstance, { silent: false });
}

export async function handleWebhookCallback(params: {
  token?: string;
  instanceId?: string;
  flag?: string;
  notes?: string;
}): Promise<VerificationResultPayload> {
  const rawToken = String(params.token || '').trim();
  if (!rawToken) {
    return { ok: false, statusCode: 401, solved: false, message: 'Mungon token-i i verifikimit (verifyToken).' };
  }

  const instance = await prisma.instance.findUnique({
    where: { verifyToken: rawToken },
    include: { challenge: true },
  });

  if (!instance || !instance.verifyToken) {
    return { ok: false, statusCode: 403, solved: false, message: 'Token i pavlefshëm.' };
  }

  if (params.instanceId && params.instanceId !== instance.id) {
    return { ok: false, statusCode: 403, solved: false, message: 'instanceId nuk përputhet me token-in.' };
  }

  // Strictly require the challenge to be configured for AUTO_CHECK + WEBHOOK
  if (
    instance.challenge?.verificationType !== 'AUTO_CHECK' ||
    String(instance.challenge?.autoCheckType || '').toUpperCase() !== 'WEBHOOK'
  ) {
    auditLog('WEBHOOK_REJECTED_NON_WEBHOOK_CHALLENGE', {
      instanceId: instance.id,
      challengeId: instance.challengeId,
      userId: instance.userId,
      verificationType: instance.challenge?.verificationType,
      autoCheckType: instance.challenge?.autoCheckType,
    });
    return {
      ok: false,
      statusCode: 403,
      solved: false,
      message: 'Kjo sfidë nuk është e konfiguruar për verifikim me Webhook.',
    };
  }

  // Accept webhook only for active or recently stopped (< 5 min) instances
  const isRecentStopped =
    instance.stoppedAt && Date.now() - instance.stoppedAt.getTime() < 5 * 60 * 1000;
  if (
    instance.status !== InstanceStatus.RUNNING &&
    instance.status !== InstanceStatus.PROVISIONING &&
    !isRecentStopped
  ) {
    return {
      ok: false,
      statusCode: 409,
      solved: false,
      message: 'Instanca e laboratorit nuk është më aktive.',
    };
  }

  const accessInfo = await getChallengeAccessAndEffectivePoints(
    instance.userId,
    instance.challengeId,
    instance.challenge.points
  );
  if (accessInfo.isBlocked) {
    return {
      ok: false,
      statusCode: 403,
      solved: false,
      blocked: true,
      pointsEarned: 0,
      message: 'Sfida është e BLLOKUAR për tentativë mashtrimi (0 pikë).',
    };
  }

  if (
    instance.stopReason === 'ANTICHEAT_BLOCKED' ||
    (accessInfo.access?.unblockedAt &&
      instance.createdAt.getTime() < accessInfo.access.unblockedAt.getTime())
  ) {
    return {
      ok: false,
      statusCode: 403,
      solved: false,
      message: 'Kjo instancë është mbyllur nga Anti-Cheat ose i përket një sesioni para zhbllokimit.',
    };
  }

  const award = await awardSubmissionAtomic({
    userId: instance.userId,
    challengeId: instance.challengeId,
    instanceId: instance.id,
    flagLabel: params.flag ? String(params.flag).slice(0, 200) : 'AUTO:WEBHOOK_VERIFIED',
    verificationMethod: 'AUTO_WEBHOOK',
    points: accessInfo.effectiveBasePoints,
    originalChallengePoints: instance.challenge.points,
    adminPenaltyPoints: accessInfo.penaltyPoints,
    useGameTheory: true,
    notes: params.notes || 'Konfirmuar automatikisht përmes Webhook nga laboratori.',
  });

  return {
    ok: true,
    statusCode: 200,
    solved: true,
    alreadySolved: !award.created,
    pointsEarned: award.pointsEarned,
    scoreBreakdown: award.scoreBreakdown,
    submission: award.submission,
    message: award.created
      ? `Webhook u pranua dhe u dhanë +${award.pointsEarned} pikë.`
      : 'Sfida ishte zgjidhur tashmë.',
  };
}

export async function submitManualVerificationForUser(params: {
  userId: string;
  userRole?: string;
  challengeId: string;
  submissionUrl?: string;
  notes: string;
}): Promise<{
  ok: boolean;
  statusCode: number;
  blocked?: boolean;
  message: string;
  request?: any;
}> {
  const cleanNotes = String(params.notes || '').trim();
  if (!cleanNotes || cleanNotes.length < 3) {
    return {
      ok: false,
      statusCode: 400,
      message: 'Ju lutem shkruani provën, kodin e konfirmimit ose shënimet e zgjidhjes (min. 3 karaktere).',
    };
  }

  let cleanUrl: string | null = null;
  if (params.submissionUrl && String(params.submissionUrl).trim()) {
    const rawUrl = String(params.submissionUrl).trim();
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return {
          ok: false,
          statusCode: 400,
          message: 'Link-u i provës duhet të fillojë me http:// ose https://',
        };
      }
      cleanUrl = parsed.toString();
    } catch {
      return {
        ok: false,
        statusCode: 400,
        message: 'Link-u i provës nuk është URL e vlefshme.',
      };
    }
  }

  const [challenge, dbUser, existingSubmission, latestInstance, accessInfo] = await Promise.all([
    prisma.challenge.findUnique({ where: { id: params.challengeId } }),
    prisma.user.findUnique({ where: { id: params.userId }, select: { username: true, role: true, level: true, team: true, isTester: true } }),
    prisma.submission.findUnique({
      where: { userId_challengeId: { userId: params.userId, challengeId: params.challengeId } },
    }),
    prisma.instance.findFirst({
      where: { userId: params.userId, challengeId: params.challengeId },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    }),
    prisma.challengeUserAccess.findUnique({
      where: { userId_challengeId: { userId: params.userId, challengeId: params.challengeId } },
    }),
  ]);

  if (!challenge) {
    return { ok: false, statusCode: 404, message: 'Sfida nuk u gjet.' };
  }

  if (accessInfo?.status === ChallengeAccessStatus.BLOCKED) {
    return {
      ok: false,
      statusCode: 403,
      blocked: true,
      message:
        'Kjo sfidë është e BLLOKUAR për tentativë mashtrimi (0 pikë). Vetëm administratori mund ta shqyrtojë dhe vendosë nëse do ta zhbllokojë (me ose pa penalizim).',
    };
  }

  if (existingSubmission) {
    return {
      ok: false,
      statusCode: 409,
      message: `Kjo sfidë është tashmë e zgjidhur (+${existingSubmission.points} pikë).`,
    };
  }

  const effectiveRole = dbUser?.role === 'ADMIN' ? 'ADMIN' : 'USER';
  const effectiveLevel = dbUser?.level ?? 'Easy';
  if (!challenge.isEnabled && effectiveRole !== 'ADMIN') {
    return { ok: false, statusCode: 403, message: 'Sfida është e çaktivizuar.' };
  }
  if (!canUserAccessChallenge(effectiveRole, effectiveLevel, challenge.difficulty, Boolean(dbUser?.isTester))) {
    return {
      ok: false,
      statusCode: 403,
      message: `Kjo sfidë kërkon kategorinë "${challenge.difficulty}".`,
    };
  }
  if (!canUserAccessTeamChallenge(effectiveRole, dbUser?.team, challenge.targetTeam)) {
    return {
      ok: false,
      statusCode: 403,
      message: `Kjo sfidë është e dedikuar vetëm për ${TEAM_LABELS_SQ[challenge.targetTeam!]} (ose Purple Team).`,
    };
  }

  if (challenge.verificationType !== 'MANUAL') {
    return {
      ok: false,
      statusCode: 400,
      message: 'Kjo sfidë nuk është në modalitetin Vlerësim Manual.',
    };
  }

  const existingPending = await prisma.verificationRequest.findFirst({
    where: {
      userId: params.userId,
      challengeId: challenge.id,
      status: ReviewStatus.PENDING,
    },
    orderBy: { createdAt: 'desc' },
  });

  if (existingPending) {
    return {
      ok: false,
      statusCode: 409,
      message:
        'Kjo sfidë është dorëzuar tashmë për vlerësim (e Vulosur) dhe nuk mund të rihapet derisa Admini ta vlerësojë.',
      request: existingPending,
    };
  }

  // Anti-cheat check: non-admin users must have opened/started this challenge (after any prior unblock)
  let verifiedInstanceId: string | null = latestInstance?.id ?? null;
  if (effectiveRole !== 'ADMIN') {
    const hasOpened = await hasUserOpenedChallenge(
      params.userId,
      challenge.id,
      accessInfo?.unblockedAt
    );
    if (!hasOpened) {
      const pendingProvision = await prisma.instance
        .findFirst({
          where: {
            userId: params.userId,
            challengeId: challenge.id,
            status: InstanceStatus.PROVISIONING,
            ...(accessInfo?.unblockedAt
              ? { createdAt: { gte: accessInfo.unblockedAt } }
              : {}),
          },
          select: { id: true, status: true },
        })
        .catch(() => null);

      if (pendingProvision?.status === InstanceStatus.PROVISIONING) {
        return {
          ok: false,
          statusCode: 400,
          message:
            'Laboratori juaj është ende duke u nisur (PROVISIONING). Prisni derisa statusi të bëhet RUNNING përpara se të dorëzoni provën.',
        };
      }

      await blockChallengeForCheating({
        userId: params.userId,
        challengeId: challenge.id,
        challengeName: challenge.name,
        username: dbUser?.username ?? null,
        cheatCode: 'MANUAL_WITHOUT_LAB',
        reason: `Tentativë mashtrimi: dërgoi provën manuale për "${challenge.name}" pa e hapur laboratorin.`,
      });
      return {
        ok: false,
        statusCode: 403,
        blocked: true,
        message:
          'Tentativë mashtrimi e zbuluar! Ju dorëzuat provën pa e hapur sfidën asnjëherë. Sfida u vulos si e BLLOKUAR me 0 pikë; administratori është njoftuar dhe vendos nëse do ta zhbllokojë ose të heqë pikë.',
      };
    }

    const postUnblockStarted = await prisma.instance
      .findFirst({
        where: {
          userId: params.userId,
          challengeId: challenge.id,
          OR: [{ startedAt: { not: null } }, { status: InstanceStatus.RUNNING }],
          ...(accessInfo?.unblockedAt ? { createdAt: { gte: accessInfo.unblockedAt } } : {}),
        },
        orderBy: { createdAt: 'desc' },
        select: { id: true },
      })
      .catch(() => null);
    verifiedInstanceId = postUnblockStarted?.id ?? latestInstance?.id ?? null;
  }

  const saved = await prisma.verificationRequest.create({
    data: {
      userId: params.userId,
      challengeId: challenge.id,
      instanceId: verifiedInstanceId,
      status: ReviewStatus.PENDING,
      submissionUrl: cleanUrl,
      notes: cleanNotes.slice(0, 2000),
    },
  });

  await closeActiveInstancesOnChallengeCompletion(
    params.userId,
    challenge.id,
    'SUBMITTED_FOR_REVIEW'
  );

  return {
    ok: true,
    statusCode: 201,
    message:
      'Sfida u dorëzua dhe u vulos! Kërkesa juaj u dërgua te administratori për vlerësim.',
    request: saved,
  };
}

export async function runPassiveAutoChecksForActiveInstances(): Promise<void> {
  if (passiveAutoChecksRunning) {
    return;
  }

  const workerLock = await acquireDistributedLock('passive-autocheck:worker', 55_000);
  if (!workerLock.acquired) {
    return;
  }

  passiveAutoChecksRunning = true;
  try {
    let cursorId: string | undefined;

    while (true) {
      const batch = await prisma.instance.findMany({
        where: {
          status: InstanceStatus.RUNNING,
          challenge: {
            verificationType: 'AUTO_CHECK',
            autoCheckType: 'HTTP_API',
          },
        },
        include: {
          challenge: true,
        },
        orderBy: { id: 'asc' },
        take: PASSIVE_CHECK_BATCH_SIZE,
        ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
      });

      if (batch.length === 0) break;

      await Promise.allSettled(
        batch.map((inst) => runAutoCheckForInstance(inst, { silent: true }))
      );

      if (batch.length < PASSIVE_CHECK_BATCH_SIZE) break;
      cursorId = batch[batch.length - 1].id;
    }
  } finally {
    passiveAutoChecksRunning = false;
    await workerLock.release();
  }
}
