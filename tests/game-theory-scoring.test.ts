import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeGameTheoryCheatAssessment,
  computeGameTheoryScore,
} from '../src/lib/game-theory-scoring';

test('computeGameTheoryScore awards 100% to first solver with 1 attempt and 0 extensions', () => {
  const res = computeGameTheoryScore({
    basePoints: 500,
    attemptsCount: 1,
    totalExtensionsCount: 0,
    priorSolversCount: 0,
  });

  assert.equal(res.isFirstSolver, true);
  assert.equal(res.competitionFactor, 1);
  assert.equal(res.attemptFactor, 1);
  assert.equal(res.timeFactor, 1);
  assert.equal(res.combinedMultiplier, 1);
  assert.equal(res.awardedPoints, 500);
});

test('computeGameTheoryScore decays with prior solvers, extra attempts, and extensions, respecting floors', () => {
  const res = computeGameTheoryScore({
    basePoints: 400,
    attemptsCount: 4, // extraAttempts = 3 -> exp(-0.45) = 0.638
    totalExtensionsCount: 2, // 0.9^2 = 0.81
    priorSolversCount: 5, // 1 / 1.6 = 0.625
  });

  assert.equal(res.isFirstSolver, false);
  assert.equal(res.extraAttempts, 3);
  assert.equal(res.extraMinutes, 60);
  assert.equal(res.minPoints, 100);
  assert.equal(res.competitionFactor, 0.625);
  assert.equal(res.attemptFactor, 0.638);
  assert.equal(res.timeFactor, 0.81);
  assert.ok(res.awardedPoints >= 100 && res.awardedPoints < 400);

  // Heavy decay should never drop below minPoints (25% floor)
  const heavyDecay = computeGameTheoryScore({
    basePoints: 400,
    attemptsCount: 50,
    totalExtensionsCount: 20,
    priorSolversCount: 200,
  });
  assert.equal(heavyDecay.competitionFactor, 0.45);
  assert.equal(heavyDecay.attemptFactor, 0.5);
  assert.equal(heavyDecay.timeFactor, 0.65);
  assert.ok(heavyDecay.awardedPoints >= heavyDecay.minPoints);
});

test('computeGameTheoryScore accounts for admin unblock penalties and zero base points', () => {
  const penalized = computeGameTheoryScore({
    basePoints: 300,
    originalBasePoints: 500,
    adminPenaltyPoints: 200,
    attemptsCount: 1,
    totalExtensionsCount: 0,
    priorSolversCount: 0,
  });
  assert.equal(penalized.originalBasePoints, 500);
  assert.equal(penalized.adminPenaltyPoints, 200);
  assert.equal(penalized.awardedPoints, 300);

  const zero = computeGameTheoryScore({
    basePoints: 0,
    originalBasePoints: 500,
    adminPenaltyPoints: 500,
    attemptsCount: 2,
    totalExtensionsCount: 1,
    priorSolversCount: 1,
  });
  assert.equal(zero.awardedPoints, 0);
  assert.equal(zero.minPoints, 0);
});

test('computeSetTotalPointsDelta accounts for teamPoints and convertedPoints alongside submissions and adjustments', () => {
  process.env.NODE_ENV = 'test';
  process.env.JWT_SHARED_SECRET = process.env.JWT_SHARED_SECRET || 'test-jwt-secret';
  process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://test:test@localhost:5432/test';

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { computeSetTotalPointsDelta } = require('../src/lib/scoreboard') as typeof import('../src/lib/scoreboard');

  // 500 submissions + 150 team - 50 adjustment - 200 converted = 400 active points
  const deltaDown = computeSetTotalPointsDelta(300, {
    submissionPoints: 500,
    teamPoints: 150,
    adjustmentPoints: -50,
    convertedPoints: 200,
  });
  assert.equal(deltaDown, -100);

  // Result check: 500 + 150 + (-50 + deltaDown) - 200 === 300
  assert.equal(500 + 150 + (-50 + deltaDown) - 200, 300);

  // Setting to 0 wipes remaining active points without disturbing convertedPoints
  const deltaZero = computeSetTotalPointsDelta(0, {
    submissionPoints: 100,
    teamPoints: 200,
    adjustmentPoints: 0,
    convertedPoints: 50,
  });
  assert.equal(deltaZero, -250);
  assert.equal(100 + 200 + deltaZero - 50, 0);
});

test('computeGameTheoryCheatAssessment detects static speed-run collusion, brute force, and repeat blocks', () => {
  const cleanDynamic = computeGameTheoryCheatAssessment({
    isDynamicFlag: true,
    attemptsCount: 1,
    activeLabSeconds: 8,
    priorSolversCount: 3,
    secondsSinceLastPeerSolve: 20,
    wrongFlagAttempts: 1,
    priorBlockViolationsCount: 0,
  });
  assert.equal(cleanDynamic.level, 'LOW');
  assert.equal(cleanDynamic.score, 0);
  assert.equal(cleanDynamic.guessFactor, 1);
  assert.equal(cleanDynamic.integrityFactor, 1);

  const staticCollusion = computeGameTheoryCheatAssessment({
    isDynamicFlag: false,
    attemptsCount: 1,
    activeLabSeconds: 9,
    priorSolversCount: 2,
    secondsSinceLastPeerSolve: 40,
    wrongFlagAttempts: 0,
    priorBlockViolationsCount: 1,
  });
  assert.equal(staticCollusion.level, 'CRITICAL');
  assert.ok(staticCollusion.score >= 70);
  assert.equal(staticCollusion.integrityFactor, 0.8);
  assert.ok(staticCollusion.signals.length >= 3);

  const bruteForce = computeGameTheoryCheatAssessment({
    isDynamicFlag: true,
    attemptsCount: 1,
    activeLabSeconds: 300,
    priorSolversCount: 0,
    secondsSinceLastPeerSolve: null,
    wrongFlagAttempts: 8,
    priorBlockViolationsCount: 0,
  });
  assert.equal(bruteForce.level, 'MEDIUM');
  assert.ok(bruteForce.guessFactor < 1);
  assert.equal(bruteForce.integrityFactor, 1);

  const dampedScore = computeGameTheoryScore({
    basePoints: 500,
    attemptsCount: 1,
    totalExtensionsCount: 0,
    priorSolversCount: 0,
    wrongFlagAttempts: 8,
    cheatRisk: {
      score: staticCollusion.score,
      level: staticCollusion.level,
      signals: staticCollusion.signals,
    },
    integrityFactor: staticCollusion.integrityFactor,
  });
  assert.ok(dampedScore.awardedPoints < 500 && dampedScore.awardedPoints >= dampedScore.minPoints);
  assert.match(dampedScore.summary, /Risk Anti-Cheat/);
});

test('calculateGameTheoryScoreForUser ignores unstarted USER_CANCELLED instances and non-student test solves', async () => {
  process.env.NODE_ENV = 'test';
  process.env.JWT_SHARED_SECRET = process.env.JWT_SHARED_SECRET || 'test-jwt-secret';
  process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://test:test@localhost:5432/test';

  let capturedInstanceWhere: any = null;
  let capturedPriorSolversWhere: any = null;
  const previousPrisma = (globalThis as any).prisma;
  (globalThis as any).prisma = {
    user: {
      findUnique: async () => ({ role: 'USER', isTester: false }),
    },
    instance: {
      aggregate: async ({ where }: any) => {
        capturedInstanceWhere = where;
        return { _count: { _all: 1 }, _sum: { extensionsCount: 0 } };
      },
      findMany: async () => [
        { startedAt: new Date(Date.now() - 120_000), stoppedAt: null, status: 'RUNNING' },
      ],
    },
    submission: {
      count: async ({ where }: any) => {
        capturedPriorSolversWhere = where;
        return 0;
      },
      findFirst: async () => null,
    },
    challenge: {
      findUnique: async () => ({ dynamicFlag: true, verificationType: 'FLAG' }),
    },
    challengeUserAccess: {
      count: async () => 0,
    },
  };

  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { calculateGameTheoryScoreForUser } = require('../src/lib/game-theory-scoring') as typeof import('../src/lib/game-theory-scoring');
    const breakdown = await calculateGameTheoryScoreForUser({
      userId: 'student-1',
      challengeId: 'ch-1',
      basePoints: 500,
    });
    assert.equal(breakdown.awardedPoints, 500);
    assert.equal(breakdown.isFirstSolver, true);
    assert.ok(Array.isArray(capturedInstanceWhere?.OR));
    assert.deepEqual(capturedPriorSolversWhere?.user, { role: 'USER', isTester: false });
  } finally {
    (globalThis as any).prisma = previousPrisma;
  }
});

test('computeGameTheoryCheatAssessment does not penalize fast AUTO_CHECK or MANUAL solves as static-flag leaks', () => {
  const autoCheck = computeGameTheoryCheatAssessment({
    verificationType: 'AUTO_CHECK',
    isDynamicFlag: false,
    priorSolversCount: 3,
    activeLabSeconds: 8,
    secondsSinceLastPeerSolve: 15,
    priorBlockViolationsCount: 0,
    attemptsCount: 1,
    wrongFlagAttempts: 0,
  });
  assert.equal(autoCheck.score, 0);
  assert.equal(autoCheck.level, 'LOW');
  assert.equal(autoCheck.integrityFactor, 1);

  const manualCheck = computeGameTheoryCheatAssessment({
    verificationType: 'MANUAL',
    isDynamicFlag: false,
    priorSolversCount: 4,
    activeLabSeconds: 5,
    secondsSinceLastPeerSolve: 20,
    priorBlockViolationsCount: 0,
    attemptsCount: 1,
    wrongFlagAttempts: 0,
  });
  assert.equal(manualCheck.score, 0);
  assert.equal(manualCheck.integrityFactor, 1);

  const staticFlagSpeed = computeGameTheoryCheatAssessment({
    verificationType: 'FLAG',
    isDynamicFlag: false,
    priorSolversCount: 3,
    activeLabSeconds: 8,
    secondsSinceLastPeerSolve: 15,
    priorBlockViolationsCount: 0,
    attemptsCount: 1,
    wrongFlagAttempts: 0,
  });
  assert.equal(staticFlagSpeed.level, 'CRITICAL');
  assert.ok(staticFlagSpeed.score >= 70);
  assert.ok(staticFlagSpeed.integrityFactor < 1);
});
