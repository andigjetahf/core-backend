import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateFlagAntiCheatPolicy,
  evaluateHttpCheckResult,
  generateDynamicFlag,
  sanitizeVerificationConfig,
} from '../src/lib/challenge-verification';
import { canUserAccessTeamChallenge } from '../src/lib/teams';

test('sanitizeVerificationConfig validates static FLAG, HTTP_API, and EXEC_COMMAND configs', () => {
  const missingFlag = sanitizeVerificationConfig(
    { verificationType: 'FLAG', dynamicFlag: false, flag: '' },
    { requireFlagWhenStatic: true }
  );
  assert.ok(missingFlag.error);

  const badPath = sanitizeVerificationConfig({
    verificationType: 'AUTO_CHECK',
    autoCheckType: 'HTTP_API',
    autoCheckConfig: { path: 'http://evil.local/check' },
  });
  assert.ok(badPath.error);

  const goodHttp = sanitizeVerificationConfig({
    verificationType: 'AUTO_CHECK',
    autoCheckType: 'HTTP_API',
    autoCheckConfig: { juiceShopMode: true },
  });
  assert.equal(goodHttp.error, undefined);
  assert.equal(goodHttp.autoCheckConfig.path, '/api/Challenges');
  assert.equal(goodHttp.autoCheckConfig.method, 'GET');
  assert.equal(goodHttp.autoCheckConfig.expectedStatus, 200);

  const missingCmd = sanitizeVerificationConfig({
    verificationType: 'AUTO_CHECK',
    autoCheckType: 'EXEC_COMMAND',
    autoCheckConfig: { command: '   ' },
  });
  assert.ok(missingCmd.error);
});

test('generateDynamicFlag embeds sanitized username and random suffix', () => {
  const flagA = generateDynamicFlag('CTF{web_sqli}', 'Andi.Gjeta');
  const flagB = generateDynamicFlag('CTF{web_sqli}', 'Andi.Gjeta');

  assert.match(flagA, /^CTF\{web_sqli_andigjeta_[0-9a-f]{12}\}$/);
  assert.notEqual(flagA, flagB);

  const defaultFlag = generateDynamicFlag(null, 'user-01');
  assert.match(defaultFlag, /^CTF\{hf_user01_[0-9a-f]{12}\}$/);
});

test('evaluateHttpCheckResult evaluates Juice Shop keys/aliases, JSON paths, and bodyContains', () => {
  const juiceBody = JSON.stringify({
    data: [
      { key: 'scoreBoardChallenge', name: 'Score Board', solved: true },
      { key: 'redirectAllowlistChallenge', name: 'Outdated Allowlist', solved: true },
      { key: 'localXssChallenge', name: 'DOM XSS', solved: false },
    ],
  });

  const aliasHit = evaluateHttpCheckResult({
    statusCode: 200,
    bodyText: juiceBody,
    cfg: {
      juiceShopMode: true,
      juiceShopChallengeKey: 'redirectCryptoCurrencyChallenge',
    },
  });
  assert.equal(aliasHit.passed, true);

  const unsolved = evaluateHttpCheckResult({
    statusCode: 200,
    bodyText: juiceBody,
    cfg: {
      juiceShopMode: true,
      juiceShopChallengeKey: 'localXssChallenge',
    },
  });
  assert.equal(unsolved.passed, false);

  const jsonCheck = evaluateHttpCheckResult({
    statusCode: 200,
    bodyText: JSON.stringify({ result: { flagVerified: true } }),
    cfg: { jsonPath: 'result.flagVerified', expectedValue: 'true' },
  });
  assert.equal(jsonCheck.passed, true);

  const bodyCheck = evaluateHttpCheckResult({
    statusCode: 200,
    bodyText: 'Lab completed: OK_TOKEN_99',
    cfg: { bodyContains: 'OK_TOKEN_99' },
  });
  assert.equal(bodyCheck.passed, true);
  // Anti-Spoiler: mesazhet e suksesit dhe dështimit nuk duhet të ekspozojnë token-at / jsonPath.
  assert.equal(bodyCheck.reason.includes('OK_TOKEN_99'), false);

  const jsonFail = evaluateHttpCheckResult({
    statusCode: 200,
    bodyText: JSON.stringify({ result: { flagVerified: false } }),
    cfg: { jsonPath: 'result.flagVerified', expectedValue: 'SECRET_EXP' },
  });
  assert.equal(jsonFail.passed, false);
  assert.equal(jsonFail.reason.includes('result.flagVerified'), false);
  assert.equal(jsonFail.reason.includes('SECRET_EXP'), false);

  const statusMismatch = evaluateHttpCheckResult({
    statusCode: 500,
    bodyText: 'error',
    cfg: { expectedStatus: 200 },
  });
  assert.equal(statusMismatch.passed, false);
});

test('evaluateFlagAntiCheatPolicy blocks static flag submission without an active RUNNING lab (even if previously stopped)', () => {
  const blockedRes = evaluateFlagAntiCheatPolicy({
    submittedFlag: 'CTF{static_secret}',
    dynamicFlagEnabled: false,
    caseSensitive: true,
    staticFlag: 'CTF{static_secret}',
    hasActiveRunningInstance: false,
    hasProvisioningInstance: false,
    activeRunningDynamicFlags: [],
    closedOrPreUnblockDynamicFlags: [],
    otherUsersDynamicFlags: [],
  });
  assert.deepEqual(blockedRes, {
    action: 'BLOCK_CHEAT',
    code: 'STATIC_FLAG_WITHOUT_ACTIVE_LAB',
  });

  const allowedRes = evaluateFlagAntiCheatPolicy({
    submittedFlag: 'CTF{static_secret}',
    dynamicFlagEnabled: false,
    caseSensitive: true,
    staticFlag: 'CTF{static_secret}',
    hasActiveRunningInstance: true,
    hasProvisioningInstance: false,
    activeRunningInstanceId: 'inst-1',
    activeRunningDynamicFlags: [],
    closedOrPreUnblockDynamicFlags: [],
    otherUsersDynamicFlags: [],
  });
  assert.deepEqual(allowedRes, {
    action: 'ALLOW',
    method: 'FLAG',
    matchedInstanceId: 'inst-1',
  });
});

test('evaluateFlagAntiCheatPolicy blocks stolen dynamic flags, template flags without lab, and requires active lab on random guesses', () => {
  const stolenEvenWhileRunning = evaluateFlagAntiCheatPolicy({
    submittedFlag: 'flag{jwt_casino_red_alice_112233445566}',
    dynamicFlagEnabled: true,
    caseSensitive: true,
    staticFlag: 'flag{jwt_casino_red}',
    hasActiveRunningInstance: true,
    hasProvisioningInstance: false,
    activeRunningInstanceId: 'bob-inst',
    activeRunningDynamicFlags: [
      { id: 'bob-inst', dynamicFlag: 'flag{jwt_casino_red_bob_aabbccddeeff}' },
    ],
    closedOrPreUnblockDynamicFlags: [],
    otherUsersDynamicFlags: [
      {
        id: 'alice-inst',
        userId: 'alice',
        challengeId: 'ch-jwt-red',
        dynamicFlag: 'flag{jwt_casino_red_alice_112233445566}',
      },
    ],
  });
  assert.equal(stolenEvenWhileRunning.action, 'BLOCK_CHEAT');
  if (stolenEvenWhileRunning.action === 'BLOCK_CHEAT') {
    assert.equal(stolenEvenWhileRunning.code, 'STOLEN_DYNAMIC_FLAG');
    assert.equal(stolenEvenWhileRunning.matchedOwnerUserId, 'alice');
  }

  const templateWithoutLab = evaluateFlagAntiCheatPolicy({
    submittedFlag: 'flag{jwt_casino_red}',
    dynamicFlagEnabled: true,
    caseSensitive: true,
    staticFlag: 'flag{jwt_casino_red}',
    hasActiveRunningInstance: false,
    hasProvisioningInstance: false,
    activeRunningDynamicFlags: [],
    closedOrPreUnblockDynamicFlags: [],
    otherUsersDynamicFlags: [],
  });
  assert.deepEqual(templateWithoutLab, {
    action: 'BLOCK_CHEAT',
    code: 'TEMPLATE_FLAG_WITHOUT_LAB',
  });

  const closedDynamicWithoutLab = evaluateFlagAntiCheatPolicy({
    submittedFlag: 'flag{jwt_casino_red_bob_old111222333}',
    dynamicFlagEnabled: true,
    caseSensitive: true,
    staticFlag: 'flag{jwt_casino_red}',
    hasActiveRunningInstance: false,
    hasProvisioningInstance: false,
    activeRunningDynamicFlags: [],
    closedOrPreUnblockDynamicFlags: [
      { id: 'bob-old', dynamicFlag: 'flag{jwt_casino_red_bob_old111222333}' },
    ],
    otherUsersDynamicFlags: [],
  });
  assert.deepEqual(closedDynamicWithoutLab, {
    action: 'BLOCK_CHEAT',
    code: 'UNOPENED_OR_CLOSED_DYNAMIC_FLAG',
  });

  const wrongGuessWhileProvisioning = evaluateFlagAntiCheatPolicy({
    submittedFlag: 'flag{random_guess}',
    dynamicFlagEnabled: true,
    caseSensitive: true,
    staticFlag: 'flag{jwt_casino_red}',
    hasActiveRunningInstance: false,
    hasProvisioningInstance: true,
    activeRunningDynamicFlags: [],
    closedOrPreUnblockDynamicFlags: [],
    otherUsersDynamicFlags: [],
  });
  assert.deepEqual(wrongGuessWhileProvisioning, {
    action: 'REQUIRE_ACTIVE_LAB',
    provisioning: true,
  });

  const ownRunningDynamic = evaluateFlagAntiCheatPolicy({
    submittedFlag: 'flag{jwt_casino_red_bob_aabbccddeeff}',
    dynamicFlagEnabled: true,
    caseSensitive: true,
    staticFlag: 'flag{jwt_casino_red}',
    hasActiveRunningInstance: true,
    hasProvisioningInstance: false,
    activeRunningInstanceId: 'bob-inst',
    activeRunningDynamicFlags: [
      { id: 'bob-inst', dynamicFlag: 'flag{jwt_casino_red_bob_aabbccddeeff}' },
    ],
    closedOrPreUnblockDynamicFlags: [],
    otherUsersDynamicFlags: [],
  });
  assert.deepEqual(ownRunningDynamic, {
    action: 'ALLOW',
    method: 'DYNAMIC_FLAG',
    matchedInstanceId: 'bob-inst',
  });
});

test('canUserAccessTeamChallenge grants PURPLE access to RED and BLUE challenges and isolates RED vs BLUE', () => {
  assert.equal(canUserAccessTeamChallenge('USER', 'RED', 'RED'), true);
  assert.equal(canUserAccessTeamChallenge('USER', 'RED', 'BLUE'), false);
  assert.equal(canUserAccessTeamChallenge('USER', 'BLUE', 'BLUE'), true);
  assert.equal(canUserAccessTeamChallenge('USER', 'BLUE', 'RED'), false);
  assert.equal(canUserAccessTeamChallenge('USER', 'PURPLE', 'RED'), true);
  assert.equal(canUserAccessTeamChallenge('USER', 'PURPLE', 'BLUE'), true);
  assert.equal(canUserAccessTeamChallenge('USER', 'PURPLE', 'PURPLE'), true);
  assert.equal(canUserAccessTeamChallenge('USER', null, 'RED'), false);
  assert.equal(canUserAccessTeamChallenge('USER', null, null), true);
  assert.equal(canUserAccessTeamChallenge('ADMIN', null, 'BLUE'), true);

  const redDyn = generateDynamicFlag('CTF{jwt_casino_red}', 'train1');
  const blueDyn = generateDynamicFlag('CTF{jwt_casino_blue}', 'train1');
  assert.match(redDyn, /^CTF\{jwt_casino_red_train1_[0-9a-f]{12}\}$/);
  assert.match(blueDyn, /^CTF\{jwt_casino_blue_train1_[0-9a-f]{12}\}$/);
});
