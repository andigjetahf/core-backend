import { prisma } from './prisma';

interface UserBasic {
  id: string;
  username: string;
  displayName: string;
}

export interface UserPointsTotals {
  submissionPoints: number;
  adjustmentPoints: number;
  totalPoints: number;
  solvedCount: number;
}

export async function getUserPointsTotals(userId: string): Promise<UserPointsTotals> {
  const [subAgg, adjAgg] = await Promise.all([
    prisma.submission.aggregate({
      where: { userId },
      _sum: { points: true },
      _count: { _all: true },
    }),
    prisma.pointAdjustment.aggregate({
      where: { userId },
      _sum: { deltaPoints: true },
    }),
  ]);

  const submissionPoints = subAgg._sum.points ?? 0;
  const adjustmentPoints = adjAgg._sum.deltaPoints ?? 0;
  const totalPoints = Math.max(0, submissionPoints + adjustmentPoints);

  return {
    submissionPoints,
    adjustmentPoints,
    totalPoints,
    solvedCount: subAgg._count._all ?? 0,
  };
}

export async function getAllUsersPointsMap(): Promise<Map<string, UserPointsTotals>> {
  const [subGroups, adjGroups] = await Promise.all([
    prisma.submission.groupBy({
      by: ['userId'],
      _sum: { points: true },
      _count: { challengeId: true },
    }),
    prisma.pointAdjustment.groupBy({
      by: ['userId'],
      _sum: { deltaPoints: true },
    }),
  ]);

  const map = new Map<string, UserPointsTotals>();

  for (const s of subGroups) {
    const subPts = s._sum?.points ?? 0;
    map.set(s.userId, {
      submissionPoints: subPts,
      adjustmentPoints: 0,
      totalPoints: Math.max(0, subPts),
      solvedCount: s._count?.challengeId ?? 0,
    });
  }

  for (const a of adjGroups) {
    const delta = a._sum?.deltaPoints ?? 0;
    const prev = map.get(a.userId) ?? {
      submissionPoints: 0,
      adjustmentPoints: 0,
      totalPoints: 0,
      solvedCount: 0,
    };
    const nextAdj = prev.adjustmentPoints + delta;
    map.set(a.userId, {
      ...prev,
      adjustmentPoints: nextAdj,
      totalPoints: Math.max(0, prev.submissionPoints + nextAdj),
    });
  }

  return map;
}

export async function getRankedScoreboard(limit = 50) {
  const pointsMap = await getAllUsersPointsMap();
  const userIds = Array.from(pointsMap.keys());

  if (userIds.length === 0) {
    return [];
  }

  const users: UserBasic[] = await prisma.user.findMany({
    where: { id: { in: userIds } },
    select: { id: true, username: true, displayName: true },
  });

  const userMap = new Map<string, UserBasic>();
  for (const u of users) {
    userMap.set(u.id, u);
  }

  const combined = userIds
    .map((userId) => {
      const totals = pointsMap.get(userId)!;
      const u = userMap.get(userId);
      return {
        userId,
        username: u?.username ?? 'anonymous',
        displayName: u?.displayName ?? u?.username ?? 'Anonymous',
        user: u ?? null,
        totalPoints: totals.totalPoints,
        submissionPoints: totals.submissionPoints,
        adjustmentPoints: totals.adjustmentPoints,
        solvedCount: totals.solvedCount,
        challengesSolved: totals.solvedCount,
      };
    })
    .filter((entry) => entry.solvedCount > 0 || entry.adjustmentPoints !== 0)
    .sort((a, b) => {
      if (b.totalPoints !== a.totalPoints) return b.totalPoints - a.totalPoints;
      if (b.solvedCount !== a.solvedCount) return b.solvedCount - a.solvedCount;
      return a.username.localeCompare(b.username);
    })
    .slice(0, limit);

  return combined.map((entry, index) => ({
    rank: index + 1,
    ...entry,
  }));
}

export async function getUserScoreboardRank(userId: string): Promise<{
  rank: number | null;
  totalRanked: number;
}> {
  const ranked = await getRankedScoreboard(10_000);
  const hit = ranked.find((entry) => entry.userId === userId);
  return {
    rank: hit ? hit.rank : null,
    totalRanked: ranked.length,
  };
}
