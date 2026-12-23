import test from 'node:test';
import assert from 'node:assert/strict';
import {
  JWT_CASINO_DOCKER_IMAGE,
  JWT_CASINO_STARTER_CHALLENGES,
} from '../src/lib/jwt-casino-starter';
import { canUserAccessChallenge } from '../src/lib/difficulty';
import { generateDynamicFlag } from '../src/lib/challenge-verification';
import { parseChallengesCsv, serializeChallengesToCsv } from '../src/lib/challenge-csv';

test('JWT_CASINO_STARTER_CHALLENGES defines Red and Blue Team Docker specs with dynamic flags', () => {
  assert.equal(JWT_CASINO_STARTER_CHALLENGES.length, 2);

  const red = JWT_CASINO_STARTER_CHALLENGES.find((c) => c.slug === 'jwt-casino-red');
  const blue = JWT_CASINO_STARTER_CHALLENGES.find((c) => c.slug === 'jwt-casino-blue');

  assert.ok(red);
  assert.ok(blue);
  assert.equal(red.targetTeam, 'RED');
  assert.equal(blue.targetTeam, 'BLUE');
  assert.equal(red.runtimeType, 'DOCKER');
  assert.equal(blue.runtimeType, 'DOCKER');
  assert.equal(red.dockerImage, JWT_CASINO_DOCKER_IMAGE);
  assert.equal(blue.dockerImage, JWT_CASINO_DOCKER_IMAGE);
  assert.equal(red.internalPort, 3000);
  assert.equal(blue.internalPort, 3000);
  assert.equal(red.verificationType, 'FLAG');
  assert.equal(blue.verificationType, 'FLAG');
  assert.equal(red.dynamicFlag, true);
  assert.equal(blue.dynamicFlag, true);

  const redFlag = generateDynamicFlag(red.flag, 'Tester.Red');
  const blueFlag = generateDynamicFlag(blue.flag, 'Tester.Blue');
  assert.match(redFlag, /^CTF\{jwt_casino_red_testerred_[0-9a-f]{12}\}$/);
  assert.match(blueFlag, /^CTF\{jwt_casino_blue_testerblue_[0-9a-f]{12}\}$/);
});

test('canUserAccessChallenge unlocks Medium challenges for ADMIN and CTFTester accounts while gating regular Easy users', () => {
  assert.equal(canUserAccessChallenge('USER', 'Easy', 'Medium', false), false);
  assert.equal(canUserAccessChallenge('USER', 'Medium', 'Medium', false), true);
  assert.equal(canUserAccessChallenge('USER', 'Easy', 'Medium', true), true);
  assert.equal(canUserAccessChallenge('ADMIN', 'Easy', 'Legendary', false), true);
});

test('CSV backup and restore round-trips JWTCasino Red and Blue Team challenges without losing team or flag settings', () => {
  const csv = serializeChallengesToCsv(
    JWT_CASINO_STARTER_CHALLENGES.map((c) => ({
      ...c,
      isEnabled: true,
      templateNode: null,
      templateId: 101,
    }))
  );
  const parsed = parseChallengesCsv(csv);

  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.rows.length, 2);

  const redRow = parsed.rows.find((r) => r.slug === 'jwt-casino-red');
  const blueRow = parsed.rows.find((r) => r.slug === 'jwt-casino-blue');
  assert.ok(redRow);
  assert.ok(blueRow);
  assert.equal(redRow.targetTeam, 'RED');
  assert.equal(blueRow.targetTeam, 'BLUE');
  assert.equal(redRow.dynamicFlag, true);
  assert.equal(blueRow.dynamicFlag, true);
  assert.equal(redRow.dockerImage, JWT_CASINO_DOCKER_IMAGE);
  assert.equal(blueRow.dockerImage, JWT_CASINO_DOCKER_IMAGE);
});
