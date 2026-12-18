import test from 'node:test';
import assert from 'node:assert/strict';
import { computeGameTheoryScore } from '../src/lib/game-theory-scoring';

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
