import { ChallengeAccessStatus, InstanceStatus, Role } from '@prisma/client';
import { prisma } from './prisma';
import { getSlidingEventCount } from './redis';

export type CheatRiskLevel = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export interface GameTheoryCheatAssessment {
  score: number;
  level: CheatRiskLevel;
  signals: string[];
  guessFactor: number;
  integrityFactor: number;
}

export interface GameTheoryScoreBreakdown {
  model: 'GAME_THEORY_DYNAMIC';
  originalBasePoints?: number;
  adminPenaltyPoints?: number;
  basePoints: number;
  minPoints: number;
  attemptsCount: number;
  extraAttempts: number;
  extensionsCount: number;
  extraMinutes: number;
  priorSolversCount: number;
  isFirstSolver: boolean;
  competitionFactor: number;
  attemptFactor: number;
  timeFactor: number;
  wrongFlagAttempts?: number;
  guessFactor?: number;
  activeLabSeconds?: number;
  integrityFactor?: number;
  cheatRisk?: {
    score: number;
    level: CheatRiskLevel;
    signals: string[];
  } | null;
  adminOverridePoints?: number | null;
  combinedMultiplier: number;
  awardedPoints: number;
  summary: string;
}

const WRONG_FLAG_GRACE_ATTEMPTS = 3;
const WRONG_FLAG_WINDOW_MS = 30 * 60 * 1000;

/**
 * Evaluates behavioral & Game-Theoretic anti-cheat risk signals (brute-force guessing,
 * sub-human static solve speed after a peer already solved, synchronized solve bursts,
 * prior platform cheat blocks, and rapid lab cycling).
 */
export function computeGameTheoryCheatAssessment(params: {
  isDynamicFlag: boolean;
  verificationType?: string;
  attemptsCount: number;
  activeLabSeconds: number | null;
  priorSolversCount: number;
  secondsSinceLastPeerSolve: number | null;
  wrongFlagAttempts?: number;
  priorBlockViolationsCount?: number;
}): GameTheoryCheatAssessment {
  const wrongFlagAttempts = Math.max(0, Math.floor(params.wrongFlagAttempts ?? 0));
  const priorSolversCount = Math.max(0, Math.floor(params.priorSolversCount));
  const priorBlocks = Math.max(0, Math.floor(params.priorBlockViolationsCount ?? 0));
  const attemptsCount = Math.max(0, Math.floor(params.attemptsCount));
  const activeLabSeconds =
    params.activeLabSeconds !== null && Number.isFinite(params.activeLabSeconds)
      ? Math.max(0, Math.round(params.activeLabSeconds))
      : null;

  let riskScore = 0;
  const signals: string[] = [];

  // 1. Signaling cost for repeated wrong Flag guessing (grace window = 3 typos)
  let guessFactor = 1;
  if (wrongFlagAttempts > WRONG_FLAG_GRACE_ATTEMPTS) {
    const excess = wrongFlagAttempts - WRONG_FLAG_GRACE_ATTEMPTS;
    const minGuessFactor = wrongFlagAttempts >= 12 ? 0.7 : 0.75;
    guessFactor = Math.round(Math.max(minGuessFactor, Math.pow(0.95, excess)) * 1000) / 1000;
    if (wrongFlagAttempts >= 12) {
      riskScore += 40;
      signals.push(`${wrongFlagAttempts} tentativa të gabuara për Flag (brute-force)`);
    } else if (wrongFlagAttempts >= 6) {
      riskScore += 25;
      signals.push(`${wrongFlagAttempts} tentativa të gabuara për Flag`);
    }
  }

  const isFlagVerification = !params.verificationType || params.verificationType === 'FLAG';

  // 2. Information cascade / static-flag sharing speed anomaly (skip for dynamic flags & non-FLAG verification)
  if (isFlagVerification && !params.isDynamicFlag && priorSolversCount >= 1 && activeLabSeconds !== null) {
    if (activeLabSeconds < 15) {
      riskScore += 55;
      signals.push(
        `Zgjidhje tepër e shpejtë (${activeLabSeconds}s) pasi ${priorSolversCount} student(ë) e zgjidhën më parë`
      );
    } else if (activeLabSeconds < 35) {
      riskScore += 25;
      signals.push(`Kohë e shkurtër pune (${activeLabSeconds}s) pas zgjidhjes së një studenti tjetër`);
    }
  }

  // 3. Synchronized burst solve right after another student solved a static-flag challenge
  if (
    isFlagVerification &&
    !params.isDynamicFlag &&
    params.secondsSinceLastPeerSolve !== null &&
    params.secondsSinceLastPeerSolve >= 0 &&
    params.secondsSinceLastPeerSolve <= 120 &&
    activeLabSeconds !== null &&
    activeLabSeconds < 45
  ) {
    riskScore += 30;
    signals.push(`Përputhje kohore e afërt (${Math.round(params.secondsSinceLastPeerSolve)}s) me zgjidhësin e fundit`);
  }

  // 4. Prior Anti-Cheat violation history (Bayesian reputation prior)
  if (priorBlocks >= 2) {
    riskScore += 40;
    signals.push(`Historik me ${priorBlocks} shkelje të mëparshme Anti-Cheat`);
  } else if (priorBlocks === 1) {
    riskScore += 25;
    signals.push('1 shkelje e mëparshme Anti-Cheat në platformë');
  }

  // 5. Rapid lab start/stop cycling
  if (attemptsCount >= 4 && activeLabSeconds !== null && activeLabSeconds / attemptsCount < 45) {
    riskScore += 20;
    signals.push(`${attemptsCount} tentativa me kohë mesatare shumë të shkurtër në lab`);
  }

  const boundedRisk = Math.min(100, riskScore);
  const level: CheatRiskLevel =
    boundedRisk >= 70
      ? 'CRITICAL'
      : boundedRisk >= 45
      ? 'HIGH'
      : boundedRisk >= 25
      ? 'MEDIUM'
      : 'LOW';

  const integrityFactor = boundedRisk >= 70 ? 0.8 : boundedRisk >= 45 ? 0.9 : 1;

  return {
    score: boundedRisk,
    level,
    signals,
    guessFactor,
    integrityFactor,
  };
}

/**
 * Computes points using a combined Game-Theory payoff model:
 * - Stackelberg / First-Mover Competition Factor: first solver gets 1.0; each prior solver decays 1 / (1 + 0.12 * N), floored at 0.45
 * - Sequential Search Attempt Efficiency: exponential decay exp(-0.15 * extraAttempts), floored at 0.50
 * - Rubinstein Time-Discounting Factor: discount 0.90^extensionsCount for each +30m extension, floored at 0.65
 * - Optional Cheat/Guess Integrity Damping when brute-force guessing or high anomaly risk is detected
 * - Final Payoff bounded cleanly between minPoints (25% of base) and basePoints.
 */
export function computeGameTheoryScore(params: {
  basePoints: number;
  originalBasePoints?: number;
  adminPenaltyPoints?: number;
  attemptsCount: number;
  totalExtensionsCount: number;
  priorSolversCount: number;
  wrongFlagAttempts?: number;
  activeLabSeconds?: number | null;
  cheatRisk?: { score: number; level: CheatRiskLevel; signals: string[] } | null;
  integrityFactor?: number;
}): GameTheoryScoreBreakdown {
  const basePoints = Math.max(0, Math.round(params.basePoints));
  const adminPenaltyPoints = Math.max(0, Math.round(params.adminPenaltyPoints ?? 0));
  const originalBasePoints = Math.max(
    basePoints,
    Math.round(params.originalBasePoints ?? basePoints + adminPenaltyPoints)
  );
  const attemptsCount = Math.max(0, Math.floor(params.attemptsCount));
  const extraAttempts = Math.max(0, attemptsCount - 1);
  const extensionsCount = Math.max(0, Math.floor(params.totalExtensionsCount));
  const extraMinutes = extensionsCount * 30;
  const priorSolversCount = Math.max(0, Math.floor(params.priorSolversCount));
  const isFirstSolver = priorSolversCount === 0;
  const wrongFlagAttempts = Math.max(0, Math.floor(params.wrongFlagAttempts ?? 0));

  const guessFactor =
    wrongFlagAttempts > WRONG_FLAG_GRACE_ATTEMPTS
      ? Math.round(
          Math.max(
            wrongFlagAttempts >= 12 ? 0.7 : 0.75,
            Math.pow(0.95, wrongFlagAttempts - WRONG_FLAG_GRACE_ATTEMPTS)
          ) * 1000
        ) / 1000
      : 1;
  const integrityFactor =
    params.integrityFactor !== undefined && Number.isFinite(params.integrityFactor)
      ? Math.round(Math.min(1, Math.max(0.5, params.integrityFactor)) * 1000) / 1000
      : 1;

  if (basePoints === 0) {
    return {
      model: 'GAME_THEORY_DYNAMIC',
      originalBasePoints,
      adminPenaltyPoints,
      basePoints: 0,
      minPoints: 0,
      attemptsCount,
      extraAttempts,
      extensionsCount,
      extraMinutes,
      priorSolversCount,
      isFirstSolver,
      competitionFactor: 1,
      attemptFactor: 1,
      timeFactor: 1,
      ...(wrongFlagAttempts > 0 ? { wrongFlagAttempts, guessFactor } : {}),
      ...(params.activeLabSeconds !== undefined && params.activeLabSeconds !== null
        ? { activeLabSeconds: Math.max(0, Math.round(params.activeLabSeconds)) }
        : {}),
      ...(integrityFactor < 1 ? { integrityFactor } : {}),
      ...(params.cheatRisk ? { cheatRisk: params.cheatRisk } : {}),
      combinedMultiplier: 1,
      awardedPoints: 0,
      summary:
        adminPenaltyPoints > 0
          ? `Bazë: ${originalBasePoints} - ${adminPenaltyPoints} penalizim = 0 pts -> 0 pts`
          : 'Bazë: 0 pts -> 0 pts',
    };
  }

  const minPoints = Math.max(Math.min(10, basePoints), Math.round(basePoints * 0.25));

  const rawCompetition = isFirstSolver ? 1 : 1 / (1 + 0.12 * priorSolversCount);
  const competitionFactor = Math.round(Math.max(0.45, rawCompetition) * 1000) / 1000;

  const rawAttempt = Math.exp(-0.15 * extraAttempts);
  const attemptFactor = Math.round(Math.max(0.5, rawAttempt) * 1000) / 1000;

  const rawTime = Math.pow(0.9, extensionsCount);
  const timeFactor = Math.round(Math.max(0.65, rawTime) * 1000) / 1000;

  const combinedMultiplier =
    Math.round(
      competitionFactor * attemptFactor * timeFactor * guessFactor * integrityFactor * 1000
    ) / 1000;

  const awardedPoints = Math.min(
    basePoints,
    Math.max(minPoints, Math.round(minPoints + (basePoints - minPoints) * combinedMultiplier))
  );

  const compLabel = isFirstSolver
    ? 'Zgjidhësi i Parë (100%)'
    : `${priorSolversCount} zgjidhje të mëparshme (${Math.round(competitionFactor * 100)}%)`;
  const attLabel =
    attemptsCount <= 1
      ? `${Math.max(1, attemptsCount)} tentativë (100%)`
      : `${attemptsCount} tentativa (${Math.round(attemptFactor * 100)}%)`;
  const timeLabel =
    extensionsCount === 0
      ? '0 zgjatje (100%)'
      : `${extensionsCount}x zgjatje +${extraMinutes}m (${Math.round(timeFactor * 100)}%)`;
  const guessSuffix =
    guessFactor < 1
      ? ` · ${wrongFlagAttempts} gabime Flag (${Math.round(guessFactor * 100)}%)`
      : '';
  const riskSuffix =
    params.cheatRisk && params.cheatRisk.score >= 45
      ? ` · Risk Anti-Cheat ${params.cheatRisk.score}/100`
      : '';
  const penaltyPrefix =
    adminPenaltyPoints > 0
      ? `${originalBasePoints} - ${adminPenaltyPoints} penalizim = ${basePoints} bazë`
      : `${basePoints} bazë`;

  const summary = `Teoria e Lojërave [${penaltyPrefix} -> ${awardedPoints} pikë]: ${compLabel} · ${attLabel} · ${timeLabel}${guessSuffix}${riskSuffix}`;

  return {
    model: 'GAME_THEORY_DYNAMIC',
    originalBasePoints,
    adminPenaltyPoints,
    basePoints,
    minPoints,
    attemptsCount,
    extraAttempts,
    extensionsCount,
    extraMinutes,
    priorSolversCount,
    isFirstSolver,
    competitionFactor,
    attemptFactor,
    timeFactor,
    ...(wrongFlagAttempts > 0 ? { wrongFlagAttempts, guessFactor } : {}),
    ...(params.activeLabSeconds !== undefined && params.activeLabSeconds !== null
      ? { activeLabSeconds: Math.max(0, Math.round(params.activeLabSeconds)) }
      : {}),
    ...(integrityFactor < 1 ? { integrityFactor } : {}),
    ...(params.cheatRisk ? { cheatRisk: params.cheatRisk } : {}),
    combinedMultiplier,
    awardedPoints,
    summary,
  };
}

export async function calculateGameTheoryScoreForUser(params: {
  userId: string;
  challengeId: string;
  basePoints: number;
  originalBasePoints?: number;
  adminPenaltyPoints?: number;
  unblockedAt?: Date | null;
}): Promise<GameTheoryScoreBreakdown> {
  const targetUser =
    typeof prisma.user?.findUnique === 'function'
      ? await prisma.user
          .findUnique({
            where: { id: params.userId },
            select: { role: true, isTester: true },
          })
          .catch(() => null)
      : null;

  // Only ADMIN bypasses anti-cheat risk signals; CTFTester accounts exercise student rules while
  // still staying excluded from other students' priorSolversCount. After an unblock, scope timing to post-unblock runs.
  const isAdminBypass = targetUser?.role === Role.ADMIN;

  const startedInstanceFilter = {
    userId: params.userId,
    challengeId: params.challengeId,
    status: { not: InstanceStatus.FAILED },
    OR: [{ startedAt: { not: null } }, { status: InstanceStatus.RUNNING }],
    ...(params.unblockedAt ? { createdAt: { gte: params.unblockedAt } } : {}),
  };

  const [
    instancesAgg,
    priorSolversCount,
    challengeMeta,
    startedInstances,
    latestPeerSubmission,
    priorBlocksCount,
    wrongFlagAttempts,
  ] = await Promise.all([
    prisma.instance.aggregate({
      where: startedInstanceFilter,
      _count: { _all: true },
      _sum: { extensionsCount: true },
    }),
    prisma.submission.count({
      where: {
        challengeId: params.challengeId,
        userId: { not: params.userId },
        user: { role: Role.USER, isTester: false },
      },
    }),
    typeof prisma.challenge?.findUnique === 'function'
      ? prisma.challenge
          .findUnique({
            where: { id: params.challengeId },
            select: { dynamicFlag: true, verificationType: true },
          })
          .catch(() => null)
      : Promise.resolve(null),
    typeof prisma.instance?.findMany === 'function'
      ? prisma.instance
          .findMany({
            where: startedInstanceFilter,
            select: { startedAt: true, stoppedAt: true, status: true },
          })
          .catch(() => [])
      : Promise.resolve([]),
    typeof prisma.submission?.findFirst === 'function'
      ? prisma.submission
          .findFirst({
            where: {
              challengeId: params.challengeId,
              userId: { not: params.userId },
              user: { role: Role.USER, isTester: false },
            },
            orderBy: { solvedAt: 'desc' },
            select: { solvedAt: true },
          })
          .catch(() => null)
      : Promise.resolve(null),
    typeof prisma.challengeUserAccess?.count === 'function'
      ? prisma.challengeUserAccess
          .count({
            where: {
              userId: params.userId,
              OR: [
                { status: ChallengeAccessStatus.BLOCKED },
                { blockedAt: { not: null } },
                { penaltyPoints: { gt: 0 } },
              ],
            },
          })
          .catch(() => 0)
      : Promise.resolve(0),
    isAdminBypass
      ? Promise.resolve(0)
      : getSlidingEventCount(`wrongflag:${params.userId}:${params.challengeId}`, WRONG_FLAG_WINDOW_MS).catch(
          () => 0
        ),
  ]);

  const attemptsCount = instancesAgg._count._all ?? 0;
  const totalExtensionsCount = instancesAgg._sum.extensionsCount ?? 0;

  let activeLabSeconds: number | null = null;
  if (Array.isArray(startedInstances) && startedInstances.length > 0) {
    const nowMs = Date.now();
    let totalMs = 0;
    let hasTiming = false;
    for (const inst of startedInstances as Array<{
      startedAt?: Date | null;
      stoppedAt?: Date | null;
      status?: InstanceStatus;
    }>) {
      if (!inst.startedAt) continue;
      hasTiming = true;
      const endMs = inst.stoppedAt
        ? inst.stoppedAt.getTime()
        : inst.status === InstanceStatus.RUNNING
        ? nowMs
        : inst.startedAt.getTime();
      totalMs += Math.max(0, endMs - inst.startedAt.getTime());
    }
    if (hasTiming) {
      activeLabSeconds = Math.round(totalMs / 1000);
    }
  }

  const secondsSinceLastPeerSolve = latestPeerSubmission?.solvedAt
    ? Math.max(0, Math.round((Date.now() - latestPeerSubmission.solvedAt.getTime()) / 1000))
    : null;

  const cheatAssessment = isAdminBypass
    ? null
    : computeGameTheoryCheatAssessment({
        isDynamicFlag: Boolean(challengeMeta?.dynamicFlag),
        verificationType: challengeMeta?.verificationType,
        attemptsCount,
        activeLabSeconds,
        priorSolversCount,
        secondsSinceLastPeerSolve,
        wrongFlagAttempts,
        priorBlockViolationsCount: priorBlocksCount,
      });

  return computeGameTheoryScore({
    basePoints: params.basePoints,
    originalBasePoints: params.originalBasePoints,
    adminPenaltyPoints: params.adminPenaltyPoints,
    attemptsCount,
    totalExtensionsCount,
    priorSolversCount,
    wrongFlagAttempts,
    activeLabSeconds,
    cheatRisk:
      cheatAssessment && cheatAssessment.score > 0
        ? {
            score: cheatAssessment.score,
            level: cheatAssessment.level,
            signals: cheatAssessment.signals,
          }
        : null,
    integrityFactor: cheatAssessment?.integrityFactor ?? 1,
  });
}
