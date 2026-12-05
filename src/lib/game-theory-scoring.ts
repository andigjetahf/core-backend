import { InstanceStatus } from '@prisma/client';
import { prisma } from './prisma';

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
  combinedMultiplier: number;
  awardedPoints: number;
  summary: string;
}

/**
 * Computes points using a combined Game-Theory payoff model:
 * - Stackelberg / First-Mover Competition Factor: first solver gets 1.0; each prior solver decays 1 / (1 + 0.12 * N), floored at 0.45
 * - Sequential Search Attempt Efficiency: exponential decay exp(-0.15 * extraAttempts), floored at 0.50
 * - Rubinstein Time-Discounting Factor: discount 0.90^extensionsCount for each +30m extension, floored at 0.65
 * - Final Payoff bounded cleanly between minPoints (25% of base) and basePoints.
 */
export function computeGameTheoryScore(params: {
  basePoints: number;
  originalBasePoints?: number;
  adminPenaltyPoints?: number;
  attemptsCount: number;
  totalExtensionsCount: number;
  priorSolversCount: number;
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
    Math.round(competitionFactor * attemptFactor * timeFactor * 1000) / 1000;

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
  const penaltyPrefix =
    adminPenaltyPoints > 0
      ? `${originalBasePoints} - ${adminPenaltyPoints} penalizim = ${basePoints} bazë`
      : `${basePoints} bazë`;

  const summary = `Teoria e Lojërave [${penaltyPrefix} -> ${awardedPoints} pikë]: ${compLabel} · ${attLabel} · ${timeLabel}`;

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
}): Promise<GameTheoryScoreBreakdown> {
  const [instancesAgg, priorSolversCount] = await Promise.all([
    prisma.instance.aggregate({
      where: {
        userId: params.userId,
        challengeId: params.challengeId,
        status: { not: InstanceStatus.FAILED },
      },
      _count: { _all: true },
      _sum: { extensionsCount: true },
    }),
    prisma.submission.count({
      where: {
        challengeId: params.challengeId,
        userId: { not: params.userId },
      },
    }),
  ]);

  const attemptsCount = instancesAgg._count._all ?? 0;
  const totalExtensionsCount = instancesAgg._sum.extensionsCount ?? 0;

  return computeGameTheoryScore({
    basePoints: params.basePoints,
    originalBasePoints: params.originalBasePoints,
    adminPenaltyPoints: params.adminPenaltyPoints,
    attemptsCount,
    totalExtensionsCount,
    priorSolversCount,
  });
}
