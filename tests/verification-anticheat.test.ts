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
}

const state: MockState = {
  hasOpenedInstance: false,
  blockedAccessRecord: null,
  upsertedAccess: null,
  createdSubmission: null,
  createdManualRequest: null,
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
