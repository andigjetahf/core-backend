import test from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.JWT_SHARED_SECRET = 'test-jwt-secret';
process.env.DATABASE_URL = 'postgresql://test:test@localhost:5432/test';

interface MockState {
  hasOpenedInstance: boolean;
  blockedAccessRecord: any;
  upsertedAccess: any;
  createdSubmission: any;
  createdManualRequest: any;
  createdBugReports: any[];
}

const state: MockState = {
  hasOpenedInstance: false,
  blockedAccessRecord: null,
  upsertedAccess: null,
  createdSubmission: null,
  createdManualRequest: null,
  createdBugReports: [],
};

const mockPrisma: any = {
  challenge: {
    findUnique: async () => ({
      id: 'ch-1',
      name: 'SQLi Lab',
      points: 500,
      isEnabled: true,
      difficulty: 'Easy',
      targetTeam: null,
      verificationType: 'FLAG',
      flag: 'CTF{real_flag_123}',
      dynamicFlag: false,
      flagCaseSensitive: true,
    }),
  },
  user: {
    findUnique: async () => ({ role: 'USER', level: 'Easy', team: null }),
  },
  submission: {
    findUnique: async () => null,
    count: async () => 0,
  },
  challengeUserAccess: {
    findUnique: async () => state.blockedAccessRecord,
    upsert: async ({ create }: any) => {
      state.upsertedAccess = create;
      return create;
    },
  },
  instance: {
    findFirst: async ({ where }: any) => {
      if (where?.OR) {
        return state.hasOpenedInstance ? { id: 'inst-1' } : null;
      }
      return state.hasOpenedInstance ? { id: 'inst-1' } : null;
    },
    findMany: async () => [],
    aggregate: async () => ({ _count: { _all: 1 }, _sum: { extensionsCount: 0 } }),
  },
  verificationRequest: {
    findFirst: async () => null,
    create: async ({ data }: any) => {
      state.createdManualRequest = { id: 'vr-1', ...data };
      return state.createdManualRequest;
    },
  },
  bugReport: {
    findFirst: async () => null,
    create: async ({ data }: any) => {
      const created = { id: `rep-${state.createdBugReports.length + 1}`, ...data };
      state.createdBugReports.push(created);
      return created;
    },
    update: async ({ where, data }: any) => ({ id: where.id, ...data }),
    updateMany: async () => ({ count: 1 }),
  },
  $transaction: async (fn: (tx: any) => Promise<any>) =>
    fn({
      submission: {
        findUnique: async () => null,
        create: async ({ data }: any) => {
          state.createdSubmission = { id: 'sub-1', ...data };
          return state.createdSubmission;
        },
      },
      verificationRequest: {
        updateMany: async () => ({ count: 0 }),
      },
    }),
};

(globalThis as any).prisma = mockPrisma;

// eslint-disable-next-line @typescript-eslint/no-var-requires
const verificationService = require('../src/services/verification.service') as typeof import('../src/services/verification.service');

test('verifyFlagForUser blocks challenge for cheating when user submits correct flag without ever opening the lab', async () => {
  state.hasOpenedInstance = false;
  state.blockedAccessRecord = null;
  state.upsertedAccess = null;
  state.createdSubmission = null;
  state.createdBugReports = [];

  const res = await verificationService.verifyFlagForUser({
    userId: 'user-cheater',
    userRole: 'USER',
    challengeId: 'ch-1',
    flag: 'CTF{real_flag_123}',
  });

  assert.equal(res.ok, false);
  assert.equal(res.statusCode, 403);
  assert.equal(res.blocked, true);
  assert.equal(res.pointsEarned, 0);
  assert.equal(state.upsertedAccess?.status, 'BLOCKED');
  assert.equal(state.createdSubmission, null);
  assert.equal(state.createdBugReports.length, 1);
  assert.equal(state.createdBugReports[0]?.category, 'VIOLATION');
  assert.match(String(state.createdBugReports[0]?.pageContext || ''), /^ANTICHEAT:/);
});

test('verifyFlagForUser refuses already BLOCKED challenge with 403', async () => {
  state.hasOpenedInstance = true;
  state.blockedAccessRecord = { status: 'BLOCKED', penaltyPoints: 0 };

  const res = await verificationService.verifyFlagForUser({
    userId: 'user-blocked',
    userRole: 'USER',
    challengeId: 'ch-1',
    flag: 'CTF{real_flag_123}',
  });

  assert.equal(res.ok, false);
  assert.equal(res.statusCode, 403);
  assert.equal(res.blocked, true);
});

test('verifyFlagForUser awards points when user opened lab and submitted valid flag', async () => {
  state.hasOpenedInstance = true;
  state.blockedAccessRecord = null;
  state.createdSubmission = null;

  const res = await verificationService.verifyFlagForUser({
    userId: 'user-legit',
    userRole: 'USER',
    challengeId: 'ch-1',
    flag: 'CTF{real_flag_123}',
  });

  assert.equal(res.ok, true);
  assert.equal(res.statusCode, 200);
  assert.equal(res.solved, true);
  assert.equal(res.pointsEarned, 500);
  assert.equal(state.createdSubmission?.points, 500);
});

test('submitManualVerificationForUser blocks manual submission when user never opened the lab', async () => {
  state.hasOpenedInstance = false;
  state.blockedAccessRecord = null;
  state.upsertedAccess = null;
  state.createdManualRequest = null;

  mockPrisma.challenge.findUnique = async () => ({
    id: 'ch-manual',
    name: 'Manual Lab',
    points: 300,
    isEnabled: true,
    difficulty: 'Easy',
    targetTeam: null,
    verificationType: 'MANUAL',
  });

  const res = await verificationService.submitManualVerificationForUser({
    userId: 'user-manual-cheater',
    userRole: 'USER',
    challengeId: 'ch-manual',
    notes: 'I solved it without starting any lab',
  });

  assert.equal(res.ok, false);
  assert.equal(res.statusCode, 403);
  assert.equal(res.blocked, true);
  assert.equal(state.upsertedAccess?.status, 'BLOCKED');
  assert.equal(state.createdManualRequest, null);
});

test('submitManualVerificationForUser returns 400 instead of false cheat-block while instance is still PROVISIONING', async () => {
  state.hasOpenedInstance = false;
  state.blockedAccessRecord = null;
  state.upsertedAccess = null;
  state.createdManualRequest = null;

  const prevFindFirst = mockPrisma.instance.findFirst;
  mockPrisma.instance.findFirst = async ({ where }: any) => {
    if (where?.status === 'PROVISIONING') {
      return { id: 'inst-prov', status: 'PROVISIONING' };
    }
    return null;
  };

  try {
    const res = await verificationService.submitManualVerificationForUser({
      userId: 'user-prov',
      userRole: 'USER',
      challengeId: 'ch-manual',
      notes: 'Tried submitting before cloning finished',
    });

    assert.equal(res.ok, false);
    assert.equal(res.statusCode, 400);
    assert.notEqual(res.blocked, true);
    assert.equal(state.upsertedAccess, null);
  } finally {
    mockPrisma.instance.findFirst = prevFindFirst;
  }
});

test('verifyFlagForUser detects stolen dynamic flag with owner identity and rejects pre-unblock stale webhooks', async () => {
  state.hasOpenedInstance = true;
  state.blockedAccessRecord = null;
  state.upsertedAccess = null;
  state.createdSubmission = null;

  mockPrisma.challenge.findUnique = async () => ({
    id: 'ch-dyn',
    name: 'JWTCasino Red',
    points: 500,
    isEnabled: true,
    difficulty: 'Medium',
    targetTeam: null,
    verificationType: 'FLAG',
    flag: 'flag{jwt_casino_red}',
    dynamicFlag: true,
    flagCaseSensitive: true,
  });

  const prevFindMany = mockPrisma.instance.findMany;
  const prevInstUpdate = mockPrisma.instance.update;
  const prevUserFindUnique = mockPrisma.user.findUnique;
  const prevFindUniqueInst = mockPrisma.instance.findUnique;
  const prevAccessFindUnique = mockPrisma.challengeUserAccess.findUnique;

  mockPrisma.instance.update = async () => ({});

  mockPrisma.user.findUnique = async ({ where }: any) => {
    if (where?.id === 'alice-id') {
      return { id: 'alice-id', username: 'alice', displayName: 'Alice', role: 'USER', level: 'Medium', team: null, isTester: false };
    }
    return { username: 'bob', role: 'USER', level: 'Medium', team: null, isTester: false };
  };

  mockPrisma.instance.findMany = async ({ where }: any) => {
    if (where?.userId?.not === 'bob-id') {
      return [
        {
          id: 'inst-alice',
          userId: 'alice-id',
          challengeId: 'ch-dyn',
          dynamicFlag: 'flag{jwt_casino_red_alice_112233445566}',
        },
      ];
    }
    return [
      {
        id: 'inst-bob',
        status: 'RUNNING',
        createdAt: new Date(),
        startedAt: new Date(),
        dynamicFlag: 'flag{jwt_casino_red_bob_aabbccddeeff}',
      },
    ];
  };

  try {
    const res = await verificationService.verifyFlagForUser({
      userId: 'bob-id',
      userRole: 'USER',
      challengeId: 'ch-dyn',
      flag: 'flag{jwt_casino_red_alice_112233445566}',
    });

    assert.equal(res.ok, false);
    assert.equal(res.statusCode, 403);
    assert.equal(res.blocked, true);
    assert.equal(state.upsertedAccess?.status, 'BLOCKED');
    assert.match(String(state.upsertedAccess?.reason || ''), /@alice/);

    // Verify stale pre-unblock webhook rejection
    const unblockTime = new Date();
    const preUnblockCreated = new Date(unblockTime.getTime() - 60_000);
    mockPrisma.instance.findUnique = async () => ({
      id: 'inst-pre-unblock',
      userId: 'bob-id',
      challengeId: 'ch-dyn',
      verifyToken: 'tok-123',
      status: 'RUNNING',
      stopReason: null,
      createdAt: preUnblockCreated,
      stoppedAt: null,
      challenge: {
        id: 'ch-dyn',
        points: 500,
        verificationType: 'AUTO_CHECK',
        autoCheckType: 'WEBHOOK',
      },
    });
    mockPrisma.challengeUserAccess.findUnique = async () => ({
      status: 'NORMAL',
      penaltyPoints: 100,
      unblockedAt: unblockTime,
    });

    const whRes = await verificationService.handleWebhookCallback({ token: 'tok-123' });
    assert.equal(whRes.ok, false);
    assert.equal(whRes.statusCode, 403);
  } finally {
    mockPrisma.instance.findMany = prevFindMany;
    mockPrisma.instance.update = prevInstUpdate;
    mockPrisma.user.findUnique = prevUserFindUnique;
    mockPrisma.instance.findUnique = prevFindUniqueInst;
    mockPrisma.challengeUserAccess.findUnique = prevAccessFindUnique;
  }
});

test('awardSubmissionAtomic reuses precomputedBreakdown when useGameTheory is true and preserves it on manual override', async () => {
  const prevAggregate = mockPrisma.instance.aggregate;
  let aggregateCalls = 0;
  mockPrisma.instance.aggregate = async (...args: any[]) => {
    aggregateCalls += 1;
    return prevAggregate(...args);
  };

  const sampleBreakdown = {
    model: 'GAME_THEORY_DYNAMIC' as const,
    basePoints: 500,
    minPoints: 150,
    attemptsCount: 1,
    extraAttempts: 0,
    extensionsCount: 0,
    extraMinutes: 0,
    priorSolversCount: 1,
    isFirstSolver: false,
    competitionFactor: 0.85,
    attemptFactor: 1,
    timeFactor: 1,
    combinedMultiplier: 0.85,
    awardedPoints: 425,
    summary: 'Teoria e Lojërave: 425 pikë',
  };

  try {
    state.createdSubmission = null;
    const gtAward = await verificationService.awardSubmissionAtomic({
      userId: 'student-gt',
      challengeId: 'ch-1',
      flagLabel: 'MANUAL:APPROVED',
      verificationMethod: 'MANUAL_APPROVED',
      points: 500,
      useGameTheory: true,
      precomputedBreakdown: sampleBreakdown,
    });
    assert.equal(gtAward.created, true);
    assert.equal(gtAward.pointsEarned, 425);
    assert.equal(gtAward.scoreBreakdown?.awardedPoints, 425);
    assert.equal(gtAward.scoreBreakdown?.adminOverridePoints ?? null, null);
    assert.equal(aggregateCalls, 0);

    state.createdSubmission = null;
    const overrideAward = await verificationService.awardSubmissionAtomic({
      userId: 'student-ov',
      challengeId: 'ch-1',
      flagLabel: 'MANUAL:APPROVED',
      verificationMethod: 'MANUAL_APPROVED',
      points: 300,
      useGameTheory: false,
      precomputedBreakdown: sampleBreakdown,
    });
    assert.equal(overrideAward.created, true);
    assert.equal(overrideAward.pointsEarned, 300);
    assert.equal(overrideAward.scoreBreakdown?.adminOverridePoints, 300);
    assert.equal(aggregateCalls, 0);
  } finally {
    mockPrisma.instance.aggregate = prevAggregate;
  }
});

test('verifyFlagForUser seals challenge as BLOCKED and notifies Admin on Game-Theory CRITICAL cheat risk', async () => {
  state.hasOpenedInstance = true;
  state.blockedAccessRecord = null;
  state.upsertedAccess = null;
  state.createdSubmission = null;
  state.createdBugReports = [];

  const prevChallengeFind = mockPrisma.challenge.findUnique;
  const prevSubCount = mockPrisma.submission.count;
  const prevSubFindFirst = mockPrisma.submission.findFirst;
  const prevInstFindMany = mockPrisma.instance.findMany;
  const prevInstUpdate = mockPrisma.instance.update;
  const prevAccessCount = mockPrisma.challengeUserAccess.count;
  const prevAggregate = mockPrisma.instance.aggregate;

  mockPrisma.challenge.findUnique = async () => ({
    id: 'ch-static-crit',
    name: 'Static Secret Lab',
    points: 400,
    isEnabled: true,
    difficulty: 'Easy',
    targetTeam: null,
    verificationType: 'FLAG',
    flag: 'CTF{shared_secret_flag}',
    dynamicFlag: false,
    flagCaseSensitive: true,
  });
  mockPrisma.submission.count = async () => 2;
  mockPrisma.submission.findFirst = async () => ({ solvedAt: new Date(Date.now() - 20_000) });
  mockPrisma.challengeUserAccess.count = async () => 1;
  mockPrisma.instance.aggregate = async () => ({ _count: { _all: 1 }, _sum: { extensionsCount: 0 } });
  mockPrisma.instance.update = async () => ({});
  mockPrisma.instance.findMany = async () => [
    {
      id: 'inst-fast',
      status: 'RUNNING',
      createdAt: new Date(Date.now() - 10_000),
      startedAt: new Date(Date.now() - 8_000),
      stoppedAt: null,
      dynamicFlag: null,
    },
  ];

  try {
    const res = await verificationService.verifyFlagForUser({
      userId: 'user-speed-cheater',
      userRole: 'USER',
      challengeId: 'ch-static-crit',
      flag: 'CTF{shared_secret_flag}',
    });

    assert.equal(res.ok, false);
    assert.equal(res.statusCode, 403);
    assert.equal(res.blocked, true);
    assert.equal(res.pointsEarned, 0);
    assert.equal(state.upsertedAccess?.status, 'BLOCKED');
    assert.equal(state.createdSubmission, null);
    assert.equal(state.createdBugReports.length, 1);
    assert.equal(state.createdBugReports[0]?.pageContext, 'ANTICHEAT:GAME_THEORY_CRITICAL');
  } finally {
    mockPrisma.challenge.findUnique = prevChallengeFind;
    mockPrisma.submission.count = prevSubCount;
    mockPrisma.submission.findFirst = prevSubFindFirst;
    mockPrisma.instance.findMany = prevInstFindMany;
    mockPrisma.instance.update = prevInstUpdate;
    mockPrisma.challengeUserAccess.count = prevAccessCount;
    mockPrisma.instance.aggregate = prevAggregate;
  }
});

test('verifyFlagForUser immediately blocks challenge and notifies Admin when submitting ANY flag without an open/running lab', async () => {
  state.hasOpenedInstance = false;
  state.blockedAccessRecord = null;
  state.upsertedAccess = null;
  state.createdSubmission = null;
  state.createdBugReports = [];

  const prevInstFindMany = mockPrisma.instance.findMany;
  const prevInstFindFirst = mockPrisma.instance.findFirst;
  mockPrisma.instance.findMany = async () => [];
  mockPrisma.instance.findFirst = async () => null;

  try {
    const res = await verificationService.verifyFlagForUser({
      userId: 'user-tester-unopened',
      userRole: 'USER',
      challengeId: 'ch-1',
      flag: ',sdann,mas,MNM<NAS',
    });

    assert.equal(res.ok, false);
    assert.equal(res.statusCode, 403);
    assert.equal(res.blocked, true);
    assert.equal(res.pointsEarned, 0);
    assert.equal(state.upsertedAccess?.status, 'BLOCKED');
    assert.equal(state.createdSubmission, null);
    assert.equal(state.createdBugReports.length, 1);
    assert.equal(state.createdBugReports[0]?.pageContext, 'ANTICHEAT:UNOPENED_CHALLENGE_FLAG_ATTEMPT');
  } finally {
    mockPrisma.instance.findMany = prevInstFindMany;
    mockPrisma.instance.findFirst = prevInstFindFirst;
  }
});
