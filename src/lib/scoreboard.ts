import { TeamType, TeamVerdictStatus } from '@prisma/client';
import { config } from '../config';
import { prisma } from './prisma';
import { TEAM_LABELS_SQ, VALID_TEAM_TYPES } from './teams';

interface UserBasic {
  id: string;
  username: string;
  displayName: string;
  team: TeamType | null;
}

export interface UserPointsTotals {
  submissionPoints: number;
  teamPoints: number;
  adjustmentPoints: number;
  historicalPoints: number;
  convertedPoints: number;
  totalPoints: number;
  solvedCount: number;
  teamWinsCount: number;
}

export interface BankBalanceSummary {
  userId: string;
  username: string;
  copper: number;
  silver: number;
  gold: number;
  platinum: number;
  totalConvertedPoints: number;
  portfolioUsd: number;
}

async function fetchBankBalancesMap(): Promise<Map<string, BankBalanceSummary>> {
  const map = new Map<string, BankBalanceSummary>();
  if (!config.bankServiceUrl || !config.bankInternalSecret) {
    return map;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  try {
    const res = await fetch(`${config.bankServiceUrl}/api/internal/bank/balances`, {
      headers: { 'x-internal-secret': config.bankInternalSecret },
      signal: controller.signal,
    });
    if (!res.ok) return map;
    const data = (await res.json()) as { balances?: BankBalanceSummary[] };
    for (const item of data.balances || []) {
      map.set(item.userId, item);
    }
  } catch {
    // Bank service unreachable — keep scoreboard working cleanly
  } finally {
    clearTimeout(timer);
  }
  return map;
}

export async function getUserPointsTotals(userId: string): Promise<UserPointsTotals> {
  const [subAgg, teamAgg, adjAgg, userRow] = await Promise.all([
    prisma.submission.aggregate({
      where: { userId },
      _sum: { points: true },
      _count: { _all: true },
    }),
    prisma.teamPointAward.aggregate({
      where: { userId },
      _sum: { points: true },
      _count: { _all: true },
    }),
    prisma.pointAdjustment.aggregate({
      where: { userId },
      _sum: { deltaPoints: true },
    }),
    prisma.user.findUnique({
      where: { id: userId },
      select: { convertedPoints: true },
    }),
  ]);

  const submissionPoints = subAgg._sum.points ?? 0;
  const teamPoints = teamAgg._sum.points ?? 0;
  const adjustmentPoints = adjAgg._sum.deltaPoints ?? 0;
  const historicalPoints = Math.max(0, submissionPoints + teamPoints + adjustmentPoints);
  const convertedPoints = Math.max(0, userRow?.convertedPoints ?? 0);
  const totalPoints = Math.max(0, historicalPoints - convertedPoints);

  return {
    submissionPoints,
    teamPoints,
    adjustmentPoints,
    historicalPoints,
    convertedPoints,
    totalPoints,
    solvedCount: subAgg._count._all ?? 0,
    teamWinsCount: teamAgg._count._all ?? 0,
  };
}

export function computeSetTotalPointsDelta(
  targetTotalPoints: number,
  totals: Pick<
    UserPointsTotals,
    'submissionPoints' | 'teamPoints' | 'adjustmentPoints' | 'convertedPoints'
  >
): number {
  const roundedTarget = Math.max(0, Math.round(targetTotalPoints));
  const currentActiveRaw =
    totals.submissionPoints +
    totals.teamPoints +
    totals.adjustmentPoints -
    totals.convertedPoints;
  return roundedTarget - currentActiveRaw;
}

export async function getAllUsersPointsMap(): Promise<Map<string, UserPointsTotals>> {
  const [subGroups, teamGroups, adjGroups, users] = await Promise.all([
    prisma.submission.groupBy({
      by: ['userId'],
      _sum: { points: true },
      _count: { challengeId: true },
    }),
    prisma.teamPointAward.groupBy({
      by: ['userId'],
      _sum: { points: true },
      _count: { projectId: true },
    }),
    prisma.pointAdjustment.groupBy({
      by: ['userId'],
      _sum: { deltaPoints: true },
    }),
    prisma.user.findMany({
      select: { id: true, convertedPoints: true },
    }),
  ]);

  const map = new Map<string, UserPointsTotals>();

  const emptyTotals = (convertedPoints = 0): UserPointsTotals => ({
    submissionPoints: 0,
    teamPoints: 0,
    adjustmentPoints: 0,
    historicalPoints: 0,
    convertedPoints: Math.max(0, convertedPoints),
    totalPoints: 0,
    solvedCount: 0,
    teamWinsCount: 0,
  });

  for (const u of users) {
    map.set(u.id, emptyTotals(u.convertedPoints ?? 0));
  }

  for (const s of subGroups) {
    const subPts = s._sum?.points ?? 0;
    const prev = map.get(s.userId) ?? emptyTotals();
    const historicalPoints = Math.max(0, subPts + prev.teamPoints + prev.adjustmentPoints);
    map.set(s.userId, {
      ...prev,
      submissionPoints: subPts,
      historicalPoints,
      totalPoints: Math.max(0, historicalPoints - prev.convertedPoints),
      solvedCount: s._count?.challengeId ?? 0,
    });
  }

  for (const t of teamGroups) {
    const teamPts = t._sum?.points ?? 0;
    const prev = map.get(t.userId) ?? emptyTotals();
    const historicalPoints = Math.max(0, prev.submissionPoints + teamPts + prev.adjustmentPoints);
    map.set(t.userId, {
      ...prev,
      teamPoints: teamPts,
      teamWinsCount: t._count?.projectId ?? 0,
      historicalPoints,
      totalPoints: Math.max(0, historicalPoints - prev.convertedPoints),
    });
  }

  for (const a of adjGroups) {
    const delta = a._sum?.deltaPoints ?? 0;
    const prev = map.get(a.userId) ?? emptyTotals();
    const nextAdj = prev.adjustmentPoints + delta;
    const historicalPoints = Math.max(0, prev.submissionPoints + prev.teamPoints + nextAdj);
    map.set(a.userId, {
      ...prev,
      adjustmentPoints: nextAdj,
      historicalPoints,
      totalPoints: Math.max(0, historicalPoints - prev.convertedPoints),
    });
  }

  return map;
}

export async function getRankedScoreboard(limit = 50) {
  const [pointsMap, bankMap] = await Promise.all([
    getAllUsersPointsMap(),
    fetchBankBalancesMap(),
  ]);

  const userIds = Array.from(new Set([...pointsMap.keys(), ...bankMap.keys()]));
  if (userIds.length === 0) {
    return [];
  }

  const users: UserBasic[] = await prisma.user.findMany({
    where: { id: { in: userIds } },
    select: { id: true, username: true, displayName: true, team: true },
  });

  const userMap = new Map<string, UserBasic>();
  for (const u of users) {
    userMap.set(u.id, u);
  }

  const combined = userIds
    .map((userId) => {
      const totals = pointsMap.get(userId) ?? {
        submissionPoints: 0,
        teamPoints: 0,
        adjustmentPoints: 0,
        historicalPoints: 0,
        convertedPoints: 0,
        totalPoints: 0,
        solvedCount: 0,
        teamWinsCount: 0,
      };
      const u = userMap.get(userId);
      const bank = bankMap.get(userId) ?? null;
      return {
        userId,
        username: u?.username ?? bank?.username ?? 'anonymous',
        displayName: u?.displayName ?? u?.username ?? bank?.username ?? 'Anonymous',
        team: u?.team ?? null,
        user: u ?? null,
        totalPoints: totals.historicalPoints,
        historicalPoints: totals.historicalPoints,
        activePoints: totals.totalPoints,
        convertedPoints: totals.convertedPoints,
        submissionPoints: totals.submissionPoints,
        teamPoints: totals.teamPoints,
        teamWinsCount: totals.teamWinsCount,
        adjustmentPoints: totals.adjustmentPoints,
        solvedCount: totals.solvedCount,
        challengesSolved: totals.solvedCount,
        bank: bank
          ? {
              copper: bank.copper,
              silver: bank.silver,
              gold: bank.gold,
              platinum: bank.platinum,
              portfolioUsd: bank.portfolioUsd,
            }
          : null,
      };
    })
    .filter(
      (entry) =>
        entry.solvedCount > 0 ||
        entry.teamPoints > 0 ||
        entry.teamWinsCount > 0 ||
        entry.adjustmentPoints !== 0 ||
        entry.convertedPoints > 0 ||
        (entry.bank?.portfolioUsd ?? 0) > 0
    )
    .sort((a, b) => {
      if (b.historicalPoints !== a.historicalPoints) {
        return b.historicalPoints - a.historicalPoints;
      }
      const bankDiff = (b.bank?.portfolioUsd ?? 0) - (a.bank?.portfolioUsd ?? 0);
      if (Math.abs(bankDiff) > 1e-6) return bankDiff;
      if (b.solvedCount !== a.solvedCount) return b.solvedCount - a.solvedCount;
      return a.username.localeCompare(b.username);
    })
    .slice(0, limit);

  return combined.map((entry, index) => ({
    rank: index + 1,
    ...entry,
  }));
}

export async function getTeamLeaderboard() {
  const [usersByTeam, projects, awardsAgg] = await Promise.all([
    prisma.user.groupBy({
      by: ['team'],
      where: { team: { not: null } },
      _count: { _all: true },
    }),
    prisma.teamChallengeProject.groupBy({
      by: ['team', 'status'],
      _count: { _all: true },
      _sum: { totalPointsAwarded: true },
    }),
    prisma.teamPointAward.groupBy({
      by: ['team'],
      _sum: { points: true },
    }),
  ]);

  const memberCountMap = new Map<TeamType, number>();
  for (const row of usersByTeam) {
    if (row.team) memberCountMap.set(row.team, row._count._all);
  }

  const awardsSumMap = new Map<TeamType, number>();
  for (const row of awardsAgg) {
    awardsSumMap.set(row.team, row._sum.points ?? 0);
  }

  const standingMap = new Map<
    TeamType,
    { winsCount: number; lossesCount: number; pendingCount: number; totalPointsAwarded: number }
  >();
  for (const t of VALID_TEAM_TYPES) {
    standingMap.set(t, { winsCount: 0, lossesCount: 0, pendingCount: 0, totalPointsAwarded: 0 });
  }

  for (const p of projects) {
    const cur = standingMap.get(p.team) ?? {
      winsCount: 0,
      lossesCount: 0,
      pendingCount: 0,
      totalPointsAwarded: 0,
    };
    if (p.status === TeamVerdictStatus.WON) {
      cur.winsCount += p._count._all;
      cur.totalPointsAwarded += p._sum.totalPointsAwarded ?? 0;
    } else if (p.status === TeamVerdictStatus.LOST) {
      cur.lossesCount += p._count._all;
    } else {
      cur.pendingCount += p._count._all;
    }
    standingMap.set(p.team, cur);
  }

  return VALID_TEAM_TYPES.map((team) => {
    const stats = standingMap.get(team)!;
    const distributedSum = awardsSumMap.get(team) ?? stats.totalPointsAwarded;
    return {
      team,
      label: TEAM_LABELS_SQ[team],
      memberCount: memberCountMap.get(team) ?? 0,
      winsCount: stats.winsCount,
      lossesCount: stats.lossesCount,
      pendingCount: stats.pendingCount,
      totalPointsAwarded: distributedSum,
    };
  }).sort((a, b) => {
    if (b.totalPointsAwarded !== a.totalPointsAwarded) {
      return b.totalPointsAwarded - a.totalPointsAwarded;
    }
    if (b.winsCount !== a.winsCount) return b.winsCount - a.winsCount;
    return a.label.localeCompare(b.label);
  });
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
