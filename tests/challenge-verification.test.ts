import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateHttpCheckResult,
  generateDynamicFlag,
  sanitizeVerificationConfig,
} from '../src/lib/challenge-verification';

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

  const statusMismatch = evaluateHttpCheckResult({
    statusCode: 500,
    bodyText: 'error',
    cfg: { expectedStatus: 200 },
  });
  assert.equal(statusMismatch.passed, false);
});
