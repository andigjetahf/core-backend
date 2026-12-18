import { timingSafeEqual } from 'node:crypto';
import net from 'node:net';
import { ChallengeAccessStatus, InstanceStatus, Prisma, ReviewStatus } from '@prisma/client';
import { auditLog } from '../lib/audit-log';
import { prisma } from '../lib/prisma';
import { challengeHostService } from './challenge-host.service';
import { labProxyService } from './lab-proxy.service';
import { provisionTracker } from './provision-tracker.service';
import { canUserAccessChallenge } from '../lib/difficulty';
import { TEAM_LABELS_SQ } from '../lib/teams';
import {
  evaluateHttpCheckResult,
  normalizeAutoCheckConfigFromDb,
} from '../lib/challenge-verification';
import {
  calculateGameTheoryScoreForUser,
  GameTheoryScoreBreakdown,
} from '../lib/game-theory-scoring';

const RATE_WINDOW_MS = 60_000;
const MAX_FLAG_ATTEMPTS_PER_MINUTE = 15;
const AUTO_CHECK_SILENT_COOLDOWN_MS = 15_000;

const flagAttemptTimestamps = new Map<string, number[]>();
const autoCheckCooldownMap = new Map<string, number>();
const PASSIVE_CHECK_BATCH_SIZE = 25;
let passiveAutoChecksRunning = false;

setInterval(() => {
  const now = Date.now();
  for (const [uid, timestamps] of flagAttemptTimestamps.entries()) {
    const kept = timestamps.filter((ts) => now - ts < RATE_WINDOW_MS);
    if (kept.length === 0) {
      flagAttemptTimestamps.delete(uid);
    } else if (kept.length !== timestamps.length) {
      flagAttemptTimestamps.set(uid, kept);
    }
  }
  for (const [instId, ts] of autoCheckCooldownMap.entries()) {
    if (now - ts >= AUTO_CHECK_SILENT_COOLDOWN_MS) {
      autoCheckCooldownMap.delete(instId);
    }
  }
}, RATE_WINDOW_MS).unref();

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
 * Checks whether the user has at least one opened/started lab instance for this challenge in their history.
 */
export async function hasUserOpenedChallenge(userId: string, challengeId: string): Promise<boolean> {
  const opened = await prisma.instance.findFirst({
    where: {
      userId,
      challengeId,
      OR: [{ startedAt: { not: null } }, { status: InstanceStatus.RUNNING }],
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
 * Seals a challenge as BLOCKED (0 points) when a user submits without having opened the challenge in history.
 */
async function blockChallengeForCheating(params: {
  userId: string;
  challengeId: string;
  reason: string;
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
  auditLog('ANTICHEAT_CHALLENGE_BLOCKED', {
    userId: params.userId,
    challengeId: params.challengeId,
    reason: params.reason.slice(0, 200),
  });
}

function safeCompareStrings(a: string, b: string, caseSensitive: boolean): boolean {
  const left = caseSensitive ? a : a.toLowerCase();
  const right = caseSensitive ? b : b.toLowerCase();
  const bufA = Buffer.from(left, 'utf8');
  const bufB = Buffer.from(right, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function checkFlagRateLimit(userId: string): boolean {
  const now = Date.now();
  const prev = flagAttemptTimestamps.get(userId) || [];
  const recent = prev.filter((ts) => now - ts < RATE_WINDOW_MS);
  if (recent.length >= MAX_FLAG_ATTEMPTS_PER_MINUTE) {
    flagAttemptTimestamps.set(userId, recent);
    return false;
  }
  recent.push(now);
  flagAttemptTimestamps.set(userId, recent);
  return true;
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
  reason: 'CHALLENGE_COMPLETED' | 'SUBMITTED_FOR_REVIEW'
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
      scoreBreakdown:
        existingPre.scoreBreakdown && typeof existingPre.scoreBreakdown === 'object'
          ? (existingPre.scoreBreakdown as unknown as GameTheoryScoreBreakdown)
          : null,
    };
  }

  let breakdown: GameTheoryScoreBreakdown | null = null;
  let resolvedPoints = Math.max(0, Math.floor(params.points));

  if (params.useGameTheory) {
    breakdown = await calculateGameTheoryScoreForUser({
      userId: params.userId,
      challengeId: params.challengeId,
      basePoints: params.points,
      originalBasePoints: params.originalChallengePoints,
      adminPenaltyPoints: params.adminPenaltyPoints,
    });
    resolvedPoints = breakdown.awardedPoints;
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
          scoreBreakdown:
            existing.scoreBreakdown && typeof existing.scoreBreakdown === 'object'
              ? (existing.scoreBreakdown as unknown as GameTheoryScoreBreakdown)
              : null,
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
          scoreBreakdown: null,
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
  if (!checkFlagRateLimit(params.userId)) {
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
      select: { role: true, level: true, team: true },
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
        'Kjo sfidë është e BLLOKUAR për tentativë mashtrimi (0 pikë). Vetëm administratori mund ta zhbllokojë duke aplikuar penalizim.',
    };
  }

  if (existingSubmission) {
    return {
      ok: true,
      statusCode: 200,
      solved: true,
      alreadySolved: true,
      pointsEarned: existingSubmission.points,
      submission: existingSubmission,
      message: `Këtë sfidë e keni zgjidhur tashmë (+${existingSubmission.points} pikë).`,
    };
  }

  const effectiveRole = dbUser?.role ?? params.userRole;
  const effectiveLevel = dbUser?.level ?? 'Easy';
  if (!challenge.isEnabled && effectiveRole !== 'ADMIN') {
    return { ok: false, statusCode: 403, solved: false, message: 'Kjo sfidë është e çaktivizuar.' };
  }
  if (!canUserAccessChallenge(effectiveRole, effectiveLevel, challenge.difficulty)) {
    return {
      ok: false,
      statusCode: 403,
      solved: false,
      message: `Kjo sfidë kërkon kategorinë "${challenge.difficulty}".`,
    };
  }
  if (challenge.targetTeam && effectiveRole !== 'ADMIN' && dbUser?.team !== challenge.targetTeam) {
    return {
      ok: false,
      statusCode: 403,
      solved: false,
      message: `Kjo sfidë është e dedikuar vetëm për ${TEAM_LABELS_SQ[challenge.targetTeam]}.`,
    };
  }

  if (challenge.verificationType !== 'FLAG' && !challenge.flag) {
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

  let matched = false;
  let matchedInstanceId: string | null = null;
  let matchedMethod = 'FLAG';

  if (challenge.dynamicFlag) {
    const userInstances = await prisma.instance.findMany({
      where: {
        userId: params.userId,
        challengeId: challenge.id,
        dynamicFlag: { not: null },
      },
      orderBy: { createdAt: 'desc' },
      take: 5,
      select: { id: true, dynamicFlag: true },
    });

    for (const inst of userInstances) {
      if (
        inst.dynamicFlag &&
        safeCompareStrings(submittedFlag, inst.dynamicFlag, challenge.flagCaseSensitive)
      ) {
        matched = true;
        matchedInstanceId = inst.id;
        matchedMethod = 'DYNAMIC_FLAG';
        break;
      }
    }
  } else if (challenge.flag) {
    if (safeCompareStrings(submittedFlag, challenge.flag, challenge.flagCaseSensitive)) {
      matched = true;
      matchedMethod = 'FLAG';
      const activeInst = await prisma.instance.findFirst({
        where: { userId: params.userId, challengeId: challenge.id },
        orderBy: { createdAt: 'desc' },
        select: { id: true },
      });
      matchedInstanceId = activeInst?.id ?? null;
    }
  } else {
    return {
      ok: false,
      statusCode: 400,
      solved: false,
      message: 'Administratori nuk ka konfiguruar ende një Flag për këtë sfidë.',
    };
  }

  if (!matched) {
    return {
      ok: false,
      statusCode: 400,
      solved: false,
      message: 'Flag i pasaktë. Kontrolloni dhe provoni përsëri.',
    };
  }

  // Anti-cheat check: user must have opened/started this challenge at least once in their history
  const hasOpened = await hasUserOpenedChallenge(params.userId, challenge.id);
  if (!hasOpened) {
    await blockChallengeForCheating({
      userId: params.userId,
      challengeId: challenge.id,
      reason: `Tentativë mashtrimi: dorëzoi Flag-un e saktë për "${challenge.name}" pa e hapur laboratorin asnjëherë në historik.`,
    });
    return {
      ok: false,
      statusCode: 403,
      solved: false,
      blocked: true,
      pointsEarned: 0,
      message:
        'Tentativë mashtrimi e zbuluar! Ju dorëzuat Flag-un pa e hapur sfidën asnjëherë. Sfida u vulos si e BLLOKUAR me 0 pikë; vetëm administratori mund ta zhbllokojë me penalizim.',
    };
  }

  const penaltyPoints = Math.max(0, accessInfo?.penaltyPoints ?? 0);
  const effectiveBasePoints = Math.max(0, challenge.points - penaltyPoints);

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
    const lastTs = autoCheckCooldownMap.get(instance.id) || 0;
    if (Date.now() - lastTs < AUTO_CHECK_SILENT_COOLDOWN_MS) {
      return { ok: true, statusCode: 200, solved: false, message: 'Cooldown aktiv.' };
    }
    autoCheckCooldownMap.set(instance.id, Date.now());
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
        'Kjo sfidë është e BLLOKUAR për tentativë mashtrimi (0 pikë). Vetëm administratori mund ta zhbllokojë me penalizim.',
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
        return {
          ok: true,
          statusCode: 200,
          solved: false,
          message: `Kushti i detyrës nuk u plotësua ende (exit code ${execRes.exitCode}).`,
          details: (execRes.stderr || execRes.stdout || '').slice(0, 250),
        };
      }

      if (cfg.expectedOutput && !matchesOutputExpectation(execRes.stdout, cfg.expectedOutput)) {
        return {
          ok: true,
          statusCode: 200,
          solved: false,
          message: `Komanda kaloi (exit 0), por output-i nuk përmbante vlerën e pritur ("${cfg.expectedOutput}").`,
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
  const activeInstance = await prisma.instance.findFirst({
    where: {
      userId: params.userId,
      challengeId: params.challengeId,
      status: { in: [InstanceStatus.RUNNING, InstanceStatus.PROVISIONING] },
    },
    orderBy: { createdAt: 'desc' },
    include: { challenge: true },
  });

  if (!activeInstance) {
    const existing = await prisma.submission.findUnique({
      where: {
        userId_challengeId: { userId: params.userId, challengeId: params.challengeId },
      },
    });
    if (existing) {
      return {
        ok: true,
        statusCode: 200,
        solved: true,
        alreadySolved: true,
        pointsEarned: existing.points,
        submission: existing,
        message: `Këtë sfidë e keni zgjidhur tashmë (+${existing.points} pikë).`,
      };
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
    prisma.user.findUnique({ where: { id: params.userId }, select: { role: true, level: true, team: true } }),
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
        'Kjo sfidë është e BLLOKUAR për tentativë mashtrimi (0 pikë). Vetëm administratori mund ta zhbllokojë me penalizim.',
    };
  }

  if (existingSubmission) {
    return {
      ok: false,
      statusCode: 409,
      message: `Kjo sfidë është tashmë e zgjidhur (+${existingSubmission.points} pikë).`,
    };
  }

  const effectiveRole = dbUser?.role ?? params.userRole;
  const effectiveLevel = dbUser?.level ?? 'Easy';
  if (!challenge.isEnabled && effectiveRole !== 'ADMIN') {
    return { ok: false, statusCode: 403, message: 'Sfida është e çaktivizuar.' };
  }
  if (!canUserAccessChallenge(effectiveRole, effectiveLevel, challenge.difficulty)) {
    return {
      ok: false,
      statusCode: 403,
      message: `Kjo sfidë kërkon kategorinë "${challenge.difficulty}".`,
    };
  }
  if (challenge.targetTeam && effectiveRole !== 'ADMIN' && dbUser?.team !== challenge.targetTeam) {
    return {
      ok: false,
      statusCode: 403,
      message: `Kjo sfidë është e dedikuar vetëm për ${TEAM_LABELS_SQ[challenge.targetTeam]}.`,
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

  // Anti-cheat check: user must have opened/started this challenge at least once in their history
  const hasOpened = await hasUserOpenedChallenge(params.userId, challenge.id);
  if (!hasOpened) {
    await blockChallengeForCheating({
      userId: params.userId,
      challengeId: challenge.id,
      reason: `Tentativë mashtrimi: dërgoi provën manuale për "${challenge.name}" pa e hapur laboratorin asnjëherë në historik.`,
    });
    return {
      ok: false,
      statusCode: 403,
      blocked: true,
      message:
        'Tentativë mashtrimi e zbuluar! Ju dorëzuat provën pa e hapur sfidën asnjëherë. Sfida u vulos si e BLLOKUAR me 0 pikë; vetëm administratori mund ta zhbllokojë me penalizim.',
    };
  }

  const saved = await prisma.verificationRequest.create({
    data: {
      userId: params.userId,
      challengeId: challenge.id,
      instanceId: latestInstance?.id ?? null,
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
  }
}
