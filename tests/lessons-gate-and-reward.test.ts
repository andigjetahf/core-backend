import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildWikiRewardAdjustmentId,
  WIKI_APPROVAL_REWARD_POINTS,
} from '../src/controllers/internal-lessons.controller';
import { resolveChallengeLessonGate } from '../src/services/lessons-unlock.service';

test('buildWikiRewardAdjustmentId generates deterministic 36-char UUIDs per user+wiki entry', () => {
  assert.equal(WIKI_APPROVAL_REWARD_POINTS, 200);
  const id1 = buildWikiRewardAdjustmentId('user-1', 'wiki-1');
  const id2 = buildWikiRewardAdjustmentId('user-1', 'wiki-1');
  const idOther = buildWikiRewardAdjustmentId('user-1', 'wiki-2');

  assert.equal(id1.length, 36);
  assert.equal(id1, id2);
  assert.notEqual(id1, idOther);
  assert.match(id1, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('resolveChallengeLessonGate keeps juice-09-outdated-allowlist detached from Lesson #5 via dedicated lesson', () => {
  const unlockItems = [
    {
      lessonId: 'lesson-5',
      title: 'Validimi i Inputeve & Ridrejtimet e Pavaliduara',
      category: 'Improper Input Validation',
      extraCategories: [],
      challengeSlug: null,
      extraChallengeSlugs: ['juice-07-zero-stars'],
      progressPercent: 50,
      isUnlocked: false,
      rewardAwarded: false,
    },
    {
      lessonId: 'lesson-9',
      title: 'Unvalidated Redirects, Open Redirect & Mirëmbajtja e Allowlist',
      category: 'Unvalidated Redirects',
      extraCategories: [],
      challengeSlug: 'juice-09-outdated-allowlist',
      extraChallengeSlugs: [],
      progressPercent: 80,
      isUnlocked: true,
      rewardAwarded: true,
    },
  ];

  // Sfidat e kategorisë Improper Input Validation mbeten të lidhura me Mësimin #5
  const gateInput = resolveChallengeLessonGate({
    challengeSlug: 'juice-07-zero-stars',
    challengeCategory: 'Improper Input Validation',
    unlockItems,
    bypassLock: false,
  });
  assert.equal(gateInput.isLockedByLesson, true);
  assert.equal(gateInput.requiredLessonId, 'lesson-5');

  // juice-09-outdated-allowlist lidhet vetëm me mësimin e saj të dedikuar (pa double-gating me Mësimin #5)
  const gateRedirect = resolveChallengeLessonGate({
    challengeSlug: 'juice-09-outdated-allowlist',
    challengeCategory: 'Unvalidated Redirects',
    unlockItems,
    bypassLock: false,
  });
  assert.equal(gateRedirect.isLockedByLesson, false);
  assert.equal(gateRedirect.requiredLessonId, 'lesson-9');

  // Kur mësimi i dedikuar nuk është përfunduar dhe ADMIN/CTFTester bën bypass, sfida hapet menjëherë
  const lockedDedicated = unlockItems.map((item) =>
    item.lessonId === 'lesson-9' ? { ...item, progressPercent: 25, isUnlocked: false } : item
  );
  const gateLocked = resolveChallengeLessonGate({
    challengeSlug: 'juice-09-outdated-allowlist',
    challengeCategory: 'Unvalidated Redirects',
    unlockItems: lockedDedicated,
    bypassLock: false,
  });
  assert.equal(gateLocked.isLockedByLesson, true);
  assert.equal(gateLocked.requiredLessonId, 'lesson-9');

  const gateBypass = resolveChallengeLessonGate({
    challengeSlug: 'juice-09-outdated-allowlist',
    challengeCategory: 'Unvalidated Redirects',
    unlockItems: lockedDedicated,
    bypassLock: true,
  });
  assert.equal(gateBypass.isLockedByLesson, false);
});
