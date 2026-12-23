import test from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.JWT_SHARED_SECRET = process.env.JWT_SHARED_SECRET || 'test-jwt-secret';
process.env.DATABASE_URL =
  process.env.DATABASE_URL || 'postgresql://test:test@localhost:5432/test';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const {
  acquireDistributedLock,
  consumeSlidingRateLimit,
  tryAcquireCooldown,
} = require('../src/lib/redis') as typeof import('../src/lib/redis');

test('acquireDistributedLock serializes concurrent callers and releases cleanly in fallback mode', async () => {
  const first = await acquireDistributedLock('test:instance:u-1', 10_000);
  assert.equal(first.acquired, true);
  assert.equal(first.mode, 'memory');

  const second = await acquireDistributedLock('test:instance:u-1', 10_000);
  assert.equal(second.acquired, false);

  await first.release();

  const third = await acquireDistributedLock('test:instance:u-1', 10_000);
  assert.equal(third.acquired, true);
  await third.release();
});

test('consumeSlidingRateLimit enforces maxCount and tryAcquireCooldown enforces cooldown window', async () => {
  const bucket = `test-rl-${Date.now()}`;
  const r1 = await consumeSlidingRateLimit(bucket, 60_000, 2);
  const r2 = await consumeSlidingRateLimit(bucket, 60_000, 2);
  const r3 = await consumeSlidingRateLimit(bucket, 60_000, 2);

  assert.equal(r1.allowed, true);
  assert.equal(r2.allowed, true);
  assert.equal(r3.allowed, false);
  assert.equal(r3.count, 2);

  const cdKey = `test-cd-${Date.now()}`;
  assert.equal(await tryAcquireCooldown(cdKey, 5_000), true);
  assert.equal(await tryAcquireCooldown(cdKey, 5_000), false);
});
