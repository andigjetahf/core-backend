import { Request, Response } from 'express';
import {
  ChallengeAccessStatus,
  InstanceStatus,
  Prisma,
  ReportCategory,
  ReportStatus,
  ReviewStatus,
  Role,
  TeamType,
  TeamVerdictStatus,
} from '@prisma/client';
import { prisma } from '../lib/prisma';
import { clearSlidingEvents } from '../lib/redis';
import { isValidTeamInput, normalizeTeamType } from '../lib/teams';
import { challengeHostService } from '../services/challenge-host.service';
import { nodePlacementService } from '../services/node-placement.service';
import { provisionTracker } from '../services/provision-tracker.service';
import { labProxyService } from '../services/lab-proxy.service';
import { deprovisionTrackedInstance } from '../lib/deprovision';
import { getMaintenanceState } from '../lib/maintenance';
import { getDifficultyRank, normalizeDifficulty } from '../lib/difficulty';
import { parseChallengesCsv } from '../lib/challenge-csv';
import {
  normalizeChallengeLinksFromDb,
  sanitizeChallengeLinks,
} from '../lib/challenge-links';
import {
  normalizeAutoCheckConfigFromDb,
  sanitizeVerificationConfig,
} from '../lib/challenge-verification';
import {
  computeSetTotalPointsDelta,
  getAllUsersPointsMap,
  getRankedScoreboard,
  getUserPointsTotals,
} from '../lib/scoreboard';
import { calculateGameTheoryScoreForUser } from '../lib/game-theory-scoring';
import {
  awardSubmissionAtomic,
  getChallengeAccessAndEffectivePoints,
} from '../services/verification.service';
import { exportChallengesCsvAndSnapshot, listServerSnapshots, readServerSnapshot } from '../services/challenge-backup.service';
import { siaSyncService } from '../services/sia-sync.service';
import { lessonsSyncService } from '../services/lessons-sync.service';
import { auditLog } from '../lib/audit-log';

const VALID_RUNTIME_TYPES = new Set(['PROXMOX_CT', 'PROXMOX_VM', 'DOCKER']);
const VALID_CONNECTION_TYPES = new Set(['HTTP', 'SSH', 'TCP']);
const PROXMOX_NODE_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/;
const DOCKER_IMAGE_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._\-\/:@]{1,200}$/;
const STORAGE_POOL_REGEX = /^[a-zA-Z0-9._\-]{1,64}$/;

function isValidProxmoxNode(node: string): boolean {
  return PROXMOX_NODE_NAME_REGEX.test(node);
}

function parseBoundedInt(
  val: unknown,
  label: string,
  min: number,
  max: number
): { value?: number; error?: string } {
  if (val === undefined || val === null || val === '') return {};
  const parsed = Number(val);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    return { error: `${label} must be an integer between ${min} and ${max}` };
  }
  return { value: parsed };
}

function validateChallengeSpecs(input: {
  runtimeType?: unknown;
  connectionType?: unknown;
  proxmoxNode?: unknown;
  templateNode?: unknown;
  templateId?: unknown;
  cpuCores?: unknown;
  ramMB?: unknown;
  diskGB?: unknown;
  storagePool?: unknown;
  dockerImage?: unknown;
  internalPort?: unknown;
}): string | null {
  if (input.runtimeType !== undefined && String(input.runtimeType).trim() !== '') {
    const rt = String(input.runtimeType).trim().toUpperCase();
    if (!VALID_RUNTIME_TYPES.has(rt)) {
      return 'runtimeType must be one of: PROXMOX_CT, PROXMOX_VM, DOCKER';
    }
  }

  if (input.connectionType !== undefined && String(input.connectionType).trim() !== '') {
    const ct = String(input.connectionType).trim().toUpperCase();
    if (!VALID_CONNECTION_TYPES.has(ct)) {
      return 'connectionType must be one of: HTTP, SSH, TCP';
    }
  }

  if (input.proxmoxNode !== undefined && String(input.proxmoxNode).trim() !== '') {
    const node = String(input.proxmoxNode).trim();
    if (node.toUpperCase() !== 'AUTO' && !isValidProxmoxNode(node)) {
      return 'proxmoxNode must be AUTO or a valid Proxmox cluster node name';
    }
  }

  if (input.templateNode !== undefined && input.templateNode !== null && String(input.templateNode).trim() !== '') {
    const tNode = String(input.templateNode).trim();
    if (!isValidProxmoxNode(tNode)) {
      return 'templateNode must be a valid Proxmox cluster node name';
    }
  }

  const checks = [
    parseBoundedInt(input.templateId, 'templateId', 100, 999999),
    parseBoundedInt(input.cpuCores, 'cpuCores', 1, 32),
    parseBoundedInt(input.ramMB, 'ramMB', 128, 65536),
    parseBoundedInt(input.diskGB, 'diskGB', 1, 1024),
    parseBoundedInt(input.internalPort, 'internalPort', 1, 65535),
  ];
  for (const check of checks) {
    if (check.error) return check.error;
  }

  if (input.storagePool !== undefined && String(input.storagePool).trim() !== '') {
    const pool = String(input.storagePool).trim();
    if (!STORAGE_POOL_REGEX.test(pool)) {
      return 'storagePool contains invalid characters';
    }
  }

  if (input.dockerImage !== undefined && String(input.dockerImage).trim() !== '') {
    const image = String(input.dockerImage).trim();
    if (!DOCKER_IMAGE_REGEX.test(image)) {
      return 'dockerImage contains invalid characters or format';
    }
  }

  return null;
}

function parseBooleanFlag(val: unknown): boolean | undefined {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    if (lower === 'true') return true;
    if (lower === 'false') return false;
  }
  return undefined;
}

function sanitizePreferredNode(val: unknown): string | undefined {
  if (val === undefined || val === null) return undefined;
  const trimmed = String(val).trim();
  if (!trimmed || trimmed.toUpperCase() === 'AUTO') return 'AUTO';
  return isValidProxmoxNode(trimmed) ? trimmed : 'AUTO';
}

export const getOverview = async (_req: Request, res: Response): Promise<void> => {
  try {
    const [
      totalUsers,
      activeInstances,
      challengesCount,
      recentSubmissions,
      pendingReviews,
      totalAttemptsCount,
      blockedChallengesCount,
      rankedTop,
      redMembersCount,
      purpleMembersCount,
      blueMembersCount,
      pendingTeamProjectsCount,
      teamWinsCount,
      testersCount,
      openBugReportsCount,
      activeNotificationsCount,
      maintenanceState,
    ] = await Promise.all([
      prisma.user.count(),
      prisma.instance.count({
        where: { status: { in: [InstanceStatus.PROVISIONING, InstanceStatus.RUNNING] } },
      }),
      prisma.challenge.count(),
      prisma.submission.count(),
      prisma.verificationRequest.count({
        where: { status: ReviewStatus.PENDING },
      }),
      prisma.instance.count(),
      prisma.challengeUserAccess.count({
        where: { status: ChallengeAccessStatus.BLOCKED },
      }),
      getRankedScoreboard(1),
      prisma.user.count({ where: { team: TeamType.RED } }),
      prisma.user.count({ where: { team: TeamType.PURPLE } }),
      prisma.user.count({ where: { team: TeamType.BLUE } }),
      prisma.teamChallengeProject.count({ where: { status: TeamVerdictStatus.PENDING } }),
      prisma.teamChallengeProject.count({ where: { status: TeamVerdictStatus.WON } }),
      prisma.user.count({ where: { isTester: true } }),
      prisma.bugReport.count({ where: { status: { in: ['OPEN', 'REVIEWING'] } } }),
      prisma.notification.count({ where: { isActive: true } }),
      getMaintenanceState(),
    ]);

    const topLeaderScore = rankedTop[0]?.totalPoints ?? 0;
    const topLeaderName = rankedTop[0]?.displayName || rankedTop[0]?.username || null;

    res.status(200).json({
      totalUsers,
      activeInstances,
      challengesCount,
      recentSubmissions,
      pendingReviews,
      totalAttemptsCount,
      blockedChallengesCount,
      topLeaderScore,
      topLeaderName,
      redMembersCount,
      purpleMembersCount,
      blueMembersCount,
      pendingTeamProjectsCount,
      teamWinsCount,
      testersCount,
      openBugReportsCount,
      activeNotificationsCount,
      maintenanceEnabled: maintenanceState.maintenanceEnabled,
      overview: {
        totalUsers,
        activeInstances,
        challengesCount,
        recentSubmissions,
        pendingReviews,
        totalAttemptsCount,
        blockedChallengesCount,
        topLeaderScore,
        topLeaderName,
        redMembersCount,
        purpleMembersCount,
        blueMembersCount,
        pendingTeamProjectsCount,
        teamWinsCount,
        testersCount,
        openBugReportsCount,
        activeNotificationsCount,
        maintenanceEnabled: maintenanceState.maintenanceEnabled,
      },
    });
  } catch (err) {
    console.error('[AdminController] getOverview error:', err);
    res.status(500).json({ error: 'Failed to retrieve overview' });
  }
};

export const listAllInstances = async (_req: Request, res: Response): Promise<void> => {
  try {
    const instances = await prisma.instance.findMany({
      where: {
        status: {
          in: [InstanceStatus.PROVISIONING, InstanceStatus.RUNNING, InstanceStatus.STOPPING],
        },
      },
      orderBy: { createdAt: 'desc' },
      include: {
        user: { select: { id: true, username: true, displayName: true, email: true } },
        challenge: {
          select: {
            id: true,
            slug: true,
            name: true,
            category: true,
            runtimeType: true,
            connectionType: true,
            internalPort: true,
          },
        },
      },
    });

    const serverNow = new Date().toISOString();
    const enriched = await Promise.all(
      instances.map(async (rawInstance: any) => {
        const instance =
          rawInstance.status === InstanceStatus.PROVISIONING
            ? await provisionTracker.reconcileInstance(rawInstance).catch(() => rawInstance)
            : rawInstance;
        let stats = null;
        if (
          instance.status === InstanceStatus.RUNNING &&
          instance.containerId &&
          !instance.vmid
        ) {
          stats = await challengeHostService.getDockerContainerStats(instance.containerId);
        }
        return {
          ...labProxyService.decorateInstance(instance, instance.user?.username),
          stats,
          maxExtensions: 2,
          serverNow,
        };
      })
    );

    res.status(200).json(enriched);
  } catch (err) {
    console.error('[AdminController] listAllInstances error:', err);
    res.status(500).json({ error: 'Failed to list instances' });
  }
};

export const listInstanceHistory = async (_req: Request, res: Response): Promise<void> => {
  try {
    const [instances, totalAttempts, activeCount, stoppedCount, expiredCount, failedCount] =
      await Promise.all([
        prisma.instance.findMany({
          orderBy: { createdAt: 'desc' },
          take: 250,
          include: {
            user: {
              select: { id: true, username: true, displayName: true, email: true, level: true },
            },
            challenge: {
              select: {
                id: true,
                slug: true,
                name: true,
                category: true,
                difficulty: true,
                points: true,
                runtimeType: true,
                connectionType: true,
              },
            },
          },
        }),
        prisma.instance.count(),
        prisma.instance.count({
          where: { status: { in: [InstanceStatus.PROVISIONING, InstanceStatus.RUNNING] } },
        }),
        prisma.instance.count({ where: { status: InstanceStatus.STOPPED } }),
        prisma.instance.count({ where: { status: InstanceStatus.EXPIRED } }),
        prisma.instance.count({ where: { status: InstanceStatus.FAILED } }),
      ]);

    const nowMs = Date.now();
    const history = instances.map((inst) => {
      let durationSeconds: number | null = null;
      if (inst.startedAt) {
        const endMs = inst.stoppedAt
          ? inst.stoppedAt.getTime()
          : inst.status === InstanceStatus.RUNNING
          ? nowMs
          : null;
        if (endMs !== null) {
          durationSeconds = Math.max(0, Math.round((endMs - inst.startedAt.getTime()) / 1000));
        }
      }

      return {
        id: inst.id,
        userId: inst.userId,
        user: inst.user,
        challengeId: inst.challengeId,
        challenge: inst.challenge,
        attemptNumber: inst.attemptNumber,
        vmid: inst.vmid ?? inst.lastVmid,
        proxmoxNode: inst.proxmoxNode,
        ipAddress: inst.ipAddress,
        status: inst.status,
        stopReason: inst.stopReason,
        extensionsCount: inst.extensionsCount,
        maxExtensions: 2,
        createdAt: inst.createdAt,
        startedAt: inst.startedAt,
        expiresAt: inst.expiresAt,
        stoppedAt: inst.stoppedAt,
        durationSeconds,
      };
    });

    res.status(200).json({
      totalAttempts,
      activeCount,
      stoppedCount,
      expiredCount,
      failedCount,
      history,
      serverNow: new Date(nowMs).toISOString(),
    });
  } catch (err) {
    console.error('[AdminController] listInstanceHistory error:', err);
    res.status(500).json({ error: 'Failed to retrieve instance history' });
  }
};

export const killInstance = async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  const purge = String(req.query.purge || '').toLowerCase() === 'true';

  try {
    const instance = await prisma.instance.findUnique({
      where: { id },
      include: { challenge: { select: { runtimeType: true } } },
    });

    if (!instance) {
      res.status(404).json({ error: 'Instance not found' });
      return;
    }

    const isActive =
      instance.status === InstanceStatus.PROVISIONING ||
      instance.status === InstanceStatus.RUNNING ||
      instance.status === InstanceStatus.STOPPING;

    if (isActive) {
      try {
        await deprovisionTrackedInstance(instance, instance.challenge?.runtimeType);
      } catch (deprovErr) {
        console.warn(`[AdminController] Deprovision warning:`, deprovErr);
      }
    }

    if (purge || !isActive) {
      await prisma.instance.delete({
        where: { id },
      });
      labProxyService.invalidateCache();
      auditLog('ADMIN_INSTANCE_PURGED', {
        adminId: req.user?.id,
        adminUsername: req.user?.username,
        instanceId: id,
        targetUserId: instance.userId,
        challengeId: instance.challengeId,
        ip: req.ip,
      });
      res.status(200).json({ success: true, message: 'History record deleted' });
      return;
    }

    const stoppedAt = new Date();
    await prisma.instance.update({
      where: { id },
      data: {
        status: InstanceStatus.STOPPED,
        stoppedAt,
        stopReason: 'ADMIN_STOPPED',
        lastVmid: instance.vmid ?? instance.lastVmid ?? null,
        vmid: null,
        containerId: null,
      },
    });
    labProxyService.invalidateCache();

    auditLog('ADMIN_INSTANCE_STOPPED', {
      adminId: req.user?.id,
      adminUsername: req.user?.username,
      instanceId: id,
      targetUserId: instance.userId,
      challengeId: instance.challengeId,
      ip: req.ip,
    });

    res.status(200).json({
      success: true,
      stoppedAt: stoppedAt.toISOString(),
      message: 'Instance stopped and archived to history',
    });
  } catch (err) {
    console.error('[AdminController] killInstance error:', err);
    res.status(500).json({ error: 'Failed to stop/delete instance' });
  }
};

export const getScoreboard = async (_req: Request, res: Response): Promise<void> => {
  try {
    const ranked = await getRankedScoreboard(200);
    res.status(200).json(ranked);
  } catch (err) {
    console.error('[AdminController] getScoreboard error:', err);
    res.status(500).json({ error: 'Failed to retrieve scoreboard' });
  }
};

export const listUsers = async (_req: Request, res: Response): Promise<void> => {
  try {
    const [users, pointsMap] = await Promise.all([
      prisma.user.findMany({
        orderBy: { createdAt: 'desc' },
        include: {
          _count: {
            select: {
              instances: true,
              submissions: true,
            },
          },
        },
      }),
      getAllUsersPointsMap(),
    ]);

    // Ensure every user without a pre-determined assignedNode gets evaluated seamlessly
    const unassigned = users.filter((u) => !u.assignedNode);
    if (unassigned.length > 0) {
      await nodePlacementService.rebalanceAllUsers().catch(() => null);
    }

    const refreshedUsers =
      unassigned.length > 0
        ? await prisma.user.findMany({
            orderBy: { createdAt: 'desc' },
            include: {
              _count: {
                select: {
                  instances: true,
                  submissions: true,
                },
              },
            },
          })
        : users;

    const enriched = refreshedUsers.map((u) => {
      const totals = pointsMap.get(u.id);
      return {
        id: u.id,
        username: u.username,
        email: u.email,
        displayName: u.displayName,
        role: u.role,
        level: u.level,
        team: u.team ?? null,
        isTester: u.isTester,
        preferredNode: u.preferredNode,
        assignedNode: u.assignedNode,
        createdAt: u.createdAt,
        updatedAt: u.updatedAt,
        instancesCount: u._count.instances,
        solvedCount: u._count.submissions,
        teamWinsCount: totals?.teamWinsCount ?? 0,
        submissionPoints: totals?.submissionPoints ?? 0,
        teamPoints: totals?.teamPoints ?? 0,
        adjustmentPoints: totals?.adjustmentPoints ?? 0,
        historicalPoints: totals?.historicalPoints ?? 0,
        convertedPoints: totals?.convertedPoints ?? 0,
        totalPoints: totals?.totalPoints ?? 0,
      };
    });

    res.status(200).json(enriched);
  } catch (err) {
    console.error('[AdminController] listUsers error:', err);
    res.status(500).json({ error: 'Failed to retrieve users' });
  }
};

export const updateUser = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { username, email, displayName, role, level, preferredNode, team } = req.body;

    const existing = await prisma.user.findUnique({ where: { id } });
    if (!existing) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    if (team !== undefined && !isValidTeamInput(team)) {
      res.status(400).json({ error: 'User team must be RED, PURPLE, BLUE, or null' });
      return;
    }
    const resolvedTeam = team !== undefined ? normalizeTeamType(team) : undefined;

    let resolvedLevel: string | undefined;
    if (level !== undefined) {
      const normalized = normalizeDifficulty(level);
      if (!normalized) {
        res.status(400).json({
          error: 'User level must be one of: Easy, Medium, Hard, Expert, Legendary',
        });
        return;
      }
      resolvedLevel = normalized;
    }

    const trimmedUsername = username !== undefined ? String(username).trim() : undefined;
    const trimmedEmail = email !== undefined ? String(email).trim().toLowerCase() : undefined;
    const trimmedDisplayName = displayName !== undefined ? String(displayName).trim() : undefined;
    const safePreferred = sanitizePreferredNode(preferredNode);

    if (trimmedUsername && trimmedUsername !== existing.username) {
      const conflict = await prisma.user.findUnique({ where: { username: trimmedUsername } });
      if (conflict) {
        res.status(409).json({ error: 'Username is already taken' });
        return;
      }
    }

    if (trimmedEmail && trimmedEmail !== existing.email) {
      const conflict = await prisma.user.findUnique({ where: { email: trimmedEmail } });
      if (conflict) {
        res.status(409).json({ error: 'Email is already taken' });
        return;
      }
    }

    const updated = await prisma.user.update({
      where: { id },
      data: {
        ...(trimmedUsername ? { username: trimmedUsername } : {}),
        ...(trimmedEmail ? { email: trimmedEmail } : {}),
        ...(trimmedDisplayName ? { displayName: trimmedDisplayName } : {}),
        ...(role !== undefined ? { role: role === 'ADMIN' ? Role.ADMIN : Role.USER } : {}),
        ...(resolvedLevel !== undefined ? { level: resolvedLevel } : {}),
        ...(resolvedTeam !== undefined ? { team: resolvedTeam } : {}),
        ...(safePreferred !== undefined ? { preferredNode: safePreferred } : {}),
      },
    });

    const placement = await nodePlacementService
      .evaluateAndAssignUserNode(updated.id)
      .catch(() => null);

    auditLog('ADMIN_USER_UPDATED', {
      adminId: req.user?.id,
      adminUsername: req.user?.username,
      targetUserId: updated.id,
      targetUsername: updated.username,
      previousRole: existing.role,
      newRole: updated.role,
      previousLevel: existing.level,
      newLevel: updated.level,
    });

    res.status(200).json({
      ...updated,
      assignedNode: placement?.recommendedNode ?? updated.assignedNode,
    });
  } catch (err) {
    console.error('[AdminController] updateUser error:', err);
    res.status(500).json({ error: 'Failed to update user' });
  }
};

export const rebalanceUserNodes = async (_req: Request, res: Response): Promise<void> => {
  try {
    const result = await nodePlacementService.rebalanceAllUsers();
    res.status(200).json({ success: true, ...result });
  } catch (err) {
    console.error('[AdminController] rebalanceUserNodes error:', err);
    res.status(500).json({ error: 'Failed to rebalance user Proxmox nodes' });
  }
};

export const deleteUser = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    if (req.user?.id === id) {
      res.status(400).json({ error: 'Cannot delete your own account' });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { id },
      include: {
        instances: {
          where: {
            status: {
              in: [InstanceStatus.PROVISIONING, InstanceStatus.RUNNING, InstanceStatus.STOPPING],
            },
          },
          include: { challenge: { select: { runtimeType: true } } },
        },
      },
    });

    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    for (const inst of user.instances) {
      try {
        await deprovisionTrackedInstance(inst, inst.challenge?.runtimeType);
      } catch (dockerErr) {
        console.warn(`[AdminController] Deprovision warning for user ${id}:`, dockerErr);
      }
    }

    await prisma.user.delete({ where: { id } });
    if (user.instances.length > 0) {
      labProxyService.invalidateCache();
    }
    siaSyncService.notifyUserDeleted(id);
    lessonsSyncService.notifyUserDeleted(id);

    res.status(200).json({ success: true, message: 'User deleted successfully' });
  } catch (err) {
    console.error('[AdminController] deleteUser error:', err);
    res.status(500).json({ error: 'Failed to delete user' });
  }
};

export const listAdminChallenges = async (_req: Request, res: Response): Promise<void> => {
  try {
    const challenges = await prisma.challenge.findMany({
      orderBy: [{ category: 'asc' }, { name: 'asc' }],
      include: {
        _count: {
          select: {
            instances: true,
            submissions: true,
          },
        },
      },
    });

    const sortedChallenges = [...challenges].sort((a, b) => {
      const catCmp = a.category.localeCompare(b.category);
      if (catCmp !== 0) return catCmp;
      const rankDiff = getDifficultyRank(a.difficulty) - getDifficultyRank(b.difficulty);
      if (rankDiff !== 0) return rankDiff;
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    });

    const enriched = sortedChallenges.map((c) => ({
      id: c.id,
      slug: c.slug,
      name: c.name,
      description: c.description,
      category: c.category,
      difficulty: c.difficulty,
      points: c.points,
      isEnabled: c.isEnabled,
      targetTeam: c.targetTeam ?? null,
      runtimeType: c.runtimeType,
      proxmoxNode: c.proxmoxNode,
      templateNode: c.templateNode,
      templateId: c.templateId,
      cpuCores: c.cpuCores,
      ramMB: c.ramMB,
      diskGB: c.diskGB,
      storagePool: c.storagePool,
      connectionType: c.connectionType,
      dockerImage: c.dockerImage,
      internalPort: c.internalPort,
      links: normalizeChallengeLinksFromDb(c.links),
      verificationType: c.verificationType,
      flag: c.flag,
      dynamicFlag: c.dynamicFlag,
      flagCaseSensitive: c.flagCaseSensitive,
      autoCheckType: c.autoCheckType,
      autoCheckConfig: normalizeAutoCheckConfigFromDb(c.autoCheckConfig),
      manualInstructions: c.manualInstructions,
      createdAt: c.createdAt,
      instancesCount: c._count.instances,
      solvedCount: c._count.submissions,
    }));

    res.status(200).json(enriched);
  } catch (err) {
    console.error('[AdminController] listAdminChallenges error:', err);
    res.status(500).json({ error: 'Failed to retrieve challenges' });
  }
};

export const createChallenge = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      name,
      slug,
      description,
      category,
      difficulty,
      points,
      isEnabled,
      targetTeam,
      runtimeType,
      proxmoxNode,
      templateNode,
      templateId,
      cpuCores,
      ramMB,
      diskGB,
      storagePool,
      connectionType,
      dockerImage,
      internalPort,
      links,
      verificationType,
      flag,
      dynamicFlag,
      flagCaseSensitive,
      autoCheckType,
      autoCheckConfig,
      manualInstructions,
    } = req.body;

    if (!name || !description) {
      res.status(400).json({ error: 'Name and description are required' });
      return;
    }

    const specError = validateChallengeSpecs({
      runtimeType,
      connectionType,
      proxmoxNode,
      templateNode,
      templateId,
      cpuCores,
      ramMB,
      diskGB,
      storagePool,
      dockerImage,
      internalPort,
    });
    if (specError) {
      res.status(400).json({ error: specError });
      return;
    }

    const parsedLinks = sanitizeChallengeLinks(links);
    if (parsedLinks.error) {
      res.status(400).json({ error: parsedLinks.error });
      return;
    }

    const parsedVerif = sanitizeVerificationConfig(
      {
        verificationType,
        flag,
        dynamicFlag: parseBooleanFlag(dynamicFlag) ?? Boolean(dynamicFlag),
        flagCaseSensitive:
          flagCaseSensitive !== undefined
            ? parseBooleanFlag(flagCaseSensitive) ?? Boolean(flagCaseSensitive)
            : true,
        autoCheckType,
        autoCheckConfig,
        manualInstructions,
      },
      { requireFlagWhenStatic: true }
    );
    if (parsedVerif.error) {
      res.status(400).json({ error: parsedVerif.error });
      return;
    }

    let resolvedDifficulty = 'Medium';
    if (difficulty !== undefined && String(difficulty).trim() !== '') {
      const normalized = normalizeDifficulty(difficulty);
      if (!normalized) {
        res.status(400).json({
          error: 'Difficulty must be one of: Easy, Medium, Hard, Expert, Legendary',
        });
        return;
      }
      resolvedDifficulty = normalized;
    }

    const parsedIsEnabled = parseBooleanFlag(isEnabled);
    if (targetTeam !== undefined && !isValidTeamInput(targetTeam)) {
      res.status(400).json({ error: 'targetTeam must be RED, PURPLE, BLUE, or null' });
      return;
    }
    const resolvedTargetTeam = targetTeam !== undefined ? normalizeTeamType(targetTeam) : null;

    const trimmedName = String(name).trim();
    const computedSlug = slug
      ? String(slug).trim().toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '')
      : trimmedName.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');

    const existing = await prisma.challenge.findUnique({
      where: { slug: computedSlug },
    });

    if (existing) {
      res.status(409).json({ error: `Challenge with slug '${computedSlug}' already exists` });
      return;
    }

    const newChallenge = await prisma.challenge.create({
      data: {
        name: trimmedName,
        slug: computedSlug,
        description: String(description).trim(),
        category: category ? String(category).trim() : 'Web Security',
        difficulty: resolvedDifficulty,
        points:
          points !== undefined && !isNaN(parseInt(points, 10))
            ? Math.max(0, parseInt(points, 10))
            : 500,
        isEnabled: parsedIsEnabled ?? true,
        targetTeam: resolvedTargetTeam,
        runtimeType: runtimeType ? String(runtimeType).trim() : 'PROXMOX_CT',
        proxmoxNode: proxmoxNode ? String(proxmoxNode).trim() : 'AUTO',
        templateNode: templateNode ? String(templateNode).trim() : null,
        templateId: templateId !== undefined && !isNaN(parseInt(templateId, 10)) ? parseInt(templateId, 10) : 101,
        cpuCores: cpuCores !== undefined && !isNaN(parseInt(cpuCores, 10)) ? parseInt(cpuCores, 10) : 1,
        ramMB: ramMB !== undefined && !isNaN(parseInt(ramMB, 10)) ? parseInt(ramMB, 10) : 1024,
        diskGB: diskGB !== undefined && !isNaN(parseInt(diskGB, 10)) ? parseInt(diskGB, 10) : 8,
        storagePool: storagePool ? String(storagePool).trim() : 'local-lvm',
        connectionType: connectionType ? String(connectionType).trim() : 'HTTP',
        dockerImage: dockerImage ? String(dockerImage).trim() : 'bkimminich/juice-shop:v16.0.0',
        internalPort: internalPort !== undefined && !isNaN(parseInt(internalPort, 10)) ? parseInt(internalPort, 10) : 3000,
        links: parsedLinks.links as unknown as Prisma.InputJsonValue,
        verificationType: parsedVerif.verificationType,
        flag: parsedVerif.flag,
        dynamicFlag: parsedVerif.dynamicFlag,
        flagCaseSensitive: parsedVerif.flagCaseSensitive,
        autoCheckType: parsedVerif.autoCheckType,
        autoCheckConfig: parsedVerif.autoCheckConfig as unknown as Prisma.InputJsonValue,
        manualInstructions: parsedVerif.manualInstructions,
      },
    });

    auditLog('ADMIN_CHALLENGE_CREATED', {
      adminId: req.user?.id,
      adminUsername: req.user?.username,
      challengeId: newChallenge.id,
      slug: newChallenge.slug,
      runtimeType: newChallenge.runtimeType,
      proxmoxNode: newChallenge.proxmoxNode,
    });

    res.status(201).json({
      ...newChallenge,
      links: normalizeChallengeLinksFromDb(newChallenge.links),
      autoCheckConfig: normalizeAutoCheckConfigFromDb(newChallenge.autoCheckConfig),
    });
  } catch (err) {
    console.error('[AdminController] createChallenge error:', err);
    res.status(500).json({ error: 'Failed to create challenge' });
  }
};

export const updateChallenge = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const {
      name,
      slug,
      description,
      category,
      difficulty,
      points,
      isEnabled,
      targetTeam,
      runtimeType,
      proxmoxNode,
      templateNode,
      templateId,
      cpuCores,
      ramMB,
      diskGB,
      storagePool,
      connectionType,
      dockerImage,
      internalPort,
      links,
      verificationType,
      flag,
      dynamicFlag,
      flagCaseSensitive,
      autoCheckType,
      autoCheckConfig,
      manualInstructions,
    } = req.body;

    const existing = await prisma.challenge.findUnique({ where: { id } });
    if (!existing) {
      res.status(404).json({ error: 'Challenge not found' });
      return;
    }

    const specError = validateChallengeSpecs({
      runtimeType,
      connectionType,
      proxmoxNode,
      templateNode,
      templateId,
      cpuCores,
      ramMB,
      diskGB,
      storagePool,
      dockerImage,
      internalPort,
    });
    if (specError) {
      res.status(400).json({ error: specError });
      return;
    }

    let resolvedVerif: ReturnType<typeof sanitizeVerificationConfig> | undefined;
    const hasVerifFields =
      verificationType !== undefined ||
      flag !== undefined ||
      dynamicFlag !== undefined ||
      flagCaseSensitive !== undefined ||
      autoCheckType !== undefined ||
      autoCheckConfig !== undefined ||
      manualInstructions !== undefined;

    if (hasVerifFields) {
      resolvedVerif = sanitizeVerificationConfig(
        {
          verificationType: verificationType ?? existing.verificationType,
          flag: flag !== undefined ? flag : existing.flag,
          dynamicFlag:
            dynamicFlag !== undefined
              ? parseBooleanFlag(dynamicFlag) ?? Boolean(dynamicFlag)
              : existing.dynamicFlag,
          flagCaseSensitive:
            flagCaseSensitive !== undefined
              ? parseBooleanFlag(flagCaseSensitive) ?? Boolean(flagCaseSensitive)
              : existing.flagCaseSensitive,
          autoCheckType: autoCheckType ?? existing.autoCheckType,
          autoCheckConfig:
            autoCheckConfig !== undefined ? autoCheckConfig : existing.autoCheckConfig,
          manualInstructions:
            manualInstructions !== undefined ? manualInstructions : existing.manualInstructions,
        },
        { requireFlagWhenStatic: true }
      );
      if (resolvedVerif.error) {
        res.status(400).json({ error: resolvedVerif.error });
        return;
      }
    }

    let resolvedLinks: Prisma.InputJsonValue | undefined;
    if (links !== undefined) {
      const parsedLinks = sanitizeChallengeLinks(links);
      if (parsedLinks.error) {
        res.status(400).json({ error: parsedLinks.error });
        return;
      }
      resolvedLinks = parsedLinks.links as unknown as Prisma.InputJsonValue;
    }

    let resolvedDifficulty: string | undefined;
    if (difficulty !== undefined) {
      const normalized = normalizeDifficulty(difficulty);
      if (!normalized) {
        res.status(400).json({
          error: 'Difficulty must be one of: Easy, Medium, Hard, Expert, Legendary',
        });
        return;
      }
      resolvedDifficulty = normalized;
    }

    const parsedIsEnabled = parseBooleanFlag(isEnabled);
    if (targetTeam !== undefined && !isValidTeamInput(targetTeam)) {
      res.status(400).json({ error: 'targetTeam must be RED, PURPLE, BLUE, or null' });
      return;
    }
    const resolvedTargetTeam = targetTeam !== undefined ? normalizeTeamType(targetTeam) : undefined;

    const trimmedSlug = slug
      ? String(slug).trim().toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '')
      : undefined;

    if (trimmedSlug && trimmedSlug !== existing.slug) {
      const conflict = await prisma.challenge.findUnique({ where: { slug: trimmedSlug } });
      if (conflict) {
        res.status(409).json({ error: `Challenge with slug '${trimmedSlug}' already exists` });
        return;
      }
    }

    const updated = await prisma.challenge.update({
      where: { id },
      data: {
        ...(name !== undefined ? { name: String(name).trim() } : {}),
        ...(trimmedSlug !== undefined ? { slug: trimmedSlug } : {}),
        ...(description !== undefined ? { description: String(description).trim() } : {}),
        ...(category !== undefined ? { category: String(category).trim() } : {}),
        ...(resolvedDifficulty !== undefined ? { difficulty: resolvedDifficulty } : {}),
        ...(points !== undefined && !isNaN(parseInt(points, 10))
          ? { points: Math.max(0, parseInt(points, 10)) }
          : {}),
        ...(parsedIsEnabled !== undefined ? { isEnabled: parsedIsEnabled } : {}),
        ...(resolvedTargetTeam !== undefined ? { targetTeam: resolvedTargetTeam } : {}),
        ...(runtimeType !== undefined ? { runtimeType: String(runtimeType).trim() } : {}),
        ...(proxmoxNode !== undefined ? { proxmoxNode: String(proxmoxNode).trim() } : {}),
        ...(templateNode !== undefined ? { templateNode: templateNode ? String(templateNode).trim() : null } : {}),
        ...(templateId !== undefined && !isNaN(parseInt(templateId, 10)) ? { templateId: parseInt(templateId, 10) } : {}),
        ...(cpuCores !== undefined && !isNaN(parseInt(cpuCores, 10)) ? { cpuCores: parseInt(cpuCores, 10) } : {}),
        ...(ramMB !== undefined && !isNaN(parseInt(ramMB, 10)) ? { ramMB: parseInt(ramMB, 10) } : {}),
        ...(diskGB !== undefined && !isNaN(parseInt(diskGB, 10)) ? { diskGB: parseInt(diskGB, 10) } : {}),
        ...(storagePool !== undefined ? { storagePool: String(storagePool).trim() } : {}),
        ...(connectionType !== undefined ? { connectionType: String(connectionType).trim() } : {}),
        ...(dockerImage !== undefined ? { dockerImage: String(dockerImage).trim() } : {}),
        ...(internalPort !== undefined && !isNaN(parseInt(internalPort, 10)) ? { internalPort: parseInt(internalPort, 10) } : {}),
        ...(resolvedLinks !== undefined ? { links: resolvedLinks } : {}),
        ...(resolvedVerif !== undefined
          ? {
              verificationType: resolvedVerif.verificationType,
              flag: resolvedVerif.flag,
              dynamicFlag: resolvedVerif.dynamicFlag,
              flagCaseSensitive: resolvedVerif.flagCaseSensitive,
              autoCheckType: resolvedVerif.autoCheckType,
              autoCheckConfig: resolvedVerif.autoCheckConfig as unknown as Prisma.InputJsonValue,
              manualInstructions: resolvedVerif.manualInstructions,
            }
          : {}),
      },
    });

    auditLog('ADMIN_CHALLENGE_UPDATED', {
      adminId: req.user?.id,
      adminUsername: req.user?.username,
      challengeId: updated.id,
      slug: updated.slug,
      isEnabled: updated.isEnabled,
    });

    if (updated.slug !== existing.slug || updated.name !== existing.name) {
      siaSyncService.notifyChallengeUpdated(existing.slug, updated.slug, updated.name);
      lessonsSyncService.notifyChallengeUpdated(existing.slug, updated.slug, updated.name);
    }

    res.status(200).json({
      ...updated,
      links: normalizeChallengeLinksFromDb(updated.links),
      autoCheckConfig: normalizeAutoCheckConfigFromDb(updated.autoCheckConfig),
    });
  } catch (err) {
    console.error('[AdminController] updateChallenge error:', err);
    res.status(500).json({ error: 'Failed to update challenge' });
  }
};

export const deleteChallenge = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    const challenge = await prisma.challenge.findUnique({
      where: { id },
      include: {
        instances: {
          where: {
            status: {
              in: [InstanceStatus.PROVISIONING, InstanceStatus.RUNNING, InstanceStatus.STOPPING],
            },
          },
        },
      },
    });

    if (!challenge) {
      res.status(404).json({ error: 'Challenge not found' });
      return;
    }

    await exportChallengesCsvAndSnapshot('challenges-auto').catch(() => null);

    for (const inst of challenge.instances) {
      try {
        await deprovisionTrackedInstance(inst, challenge.runtimeType);
      } catch (dockerErr) {
        console.warn(`[AdminController] Deprovision warning for challenge ${id}:`, dockerErr);
      }
    }

    await prisma.challenge.delete({ where: { id } });
    if (challenge.instances.length > 0) {
      labProxyService.invalidateCache();
    }
    siaSyncService.notifyChallengeDeleted(challenge.slug);
    lessonsSyncService.notifyChallengeDeleted(challenge.slug);

    auditLog('ADMIN_CHALLENGE_DELETED', {
      adminId: req.user?.id,
      adminUsername: req.user?.username,
      challengeId: id,
      slug: challenge.slug,
    });

    res.status(200).json({ success: true, message: 'Challenge deleted successfully' });
  } catch (err) {
    console.error('[AdminController] deleteChallenge error:', err);
    res.status(500).json({ error: 'Failed to delete challenge' });
  }
};

export const backupChallengesCsv = async (_req: Request, res: Response): Promise<void> => {
  try {
    const { csv, filename } = await exportChallengesCsvAndSnapshot('challenges');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).send(csv);
  } catch (err) {
    console.error('[AdminController] backupChallengesCsv error:', err);
    res.status(500).json({ error: 'Failed to generate challenges CSV backup' });
  }
};

export const listChallengeBackupSnapshots = async (_req: Request, res: Response): Promise<void> => {
  try {
    const snapshots = await listServerSnapshots();
    res.status(200).json(snapshots);
  } catch (err) {
    console.error('[AdminController] listChallengeBackupSnapshots error:', err);
    res.status(500).json({ error: 'Failed to list backup snapshots' });
  }
};

export const downloadChallengeBackupSnapshot = async (req: Request, res: Response): Promise<void> => {
  try {
    const { filename } = req.params;
    const csv = await readServerSnapshot(filename);
    if (!csv) {
      res.status(404).json({ error: 'Backup snapshot not found' });
      return;
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename.replace(/[^a-zA-Z0-9._-]/g, '_')}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).send(csv);
  } catch (err) {
    console.error('[AdminController] downloadChallengeBackupSnapshot error:', err);
    res.status(500).json({ error: 'Failed to download backup snapshot' });
  }
};

type RestoreMode = 'upsert' | 'skip_existing' | 'replace_all';

export const restoreChallengesCsv = async (req: Request, res: Response): Promise<void> => {
  try {
    const { csv, backupFilename, mode: rawMode, dryRun } = req.body as {
      csv?: string;
      backupFilename?: string;
      mode?: string;
      dryRun?: boolean;
    };

    const mode: RestoreMode =
      rawMode === 'skip_existing' || rawMode === 'replace_all' ? rawMode : 'upsert';

    let csvText = typeof csv === 'string' ? csv : '';
    if (!csvText.trim() && backupFilename) {
      const snapshotCsv = await readServerSnapshot(backupFilename);
      if (!snapshotCsv) {
        res.status(404).json({ error: 'Backup snapshot nuk u gjet në server.' });
        return;
      }
      csvText = snapshotCsv;
    }

    if (!csvText.trim()) {
      res.status(400).json({ error: 'Ju lutem ngarkoni një skedar CSV ose zgjidhni një backup.' });
      return;
    }

    const { rows, errors } = parseChallengesCsv(csvText);
    if (errors.length > 0) {
      res.status(400).json({
        error: `Skedari CSV ka ${errors.length} gabim(e) validimi.`,
        rowErrors: errors.slice(0, 25),
      });
      return;
    }

    const existing = await prisma.challenge.findMany({
      select: { id: true, slug: true, name: true, runtimeType: true },
    });

    const existingBySlug = new Map(existing.map((c) => [c.slug, c]));
    const incomingSlugs = new Set(rows.map((r) => r.slug));

    const toCreate = rows.filter((r) => !existingBySlug.has(r.slug));
    const toUpdate =
      mode === 'skip_existing' ? [] : rows.filter((r) => existingBySlug.has(r.slug));
    const toSkip =
      mode === 'skip_existing' ? rows.filter((r) => existingBySlug.has(r.slug)) : [];
    const toDelete =
      mode === 'replace_all' ? existing.filter((c) => !incomingSlugs.has(c.slug)) : [];

    if (dryRun) {
      res.status(200).json({
        dryRun: true,
        mode,
        totalRows: rows.length,
        createdCount: toCreate.length,
        updatedCount: toUpdate.length,
        skippedCount: toSkip.length,
        deletedCount: toDelete.length,
        preview: rows.slice(0, 50).map((r) => ({
          slug: r.slug,
          name: r.name,
          runtimeType: r.runtimeType,
          proxmoxNode: r.proxmoxNode,
          difficulty: r.difficulty,
          points: r.points,
          isEnabled: r.isEnabled,
          linksCount: r.links.length,
          verificationType: r.verificationType,
          action: existingBySlug.has(r.slug)
            ? mode === 'skip_existing'
              ? 'SKIP'
              : 'UPDATE'
            : 'CREATE',
        })),
      });
      return;
    }

    const safetyBackup =
      existing.length > 0
        ? await exportChallengesCsvAndSnapshot('challenges-pre-restore').catch(() => null)
        : null;

    if (toDelete.length > 0) {
      const deleteIds = toDelete.map((d) => d.id);
      const deletingWithInstances = await prisma.challenge.findMany({
        where: { id: { in: deleteIds } },
        include: {
          instances: {
            where: {
              status: {
                in: [InstanceStatus.PROVISIONING, InstanceStatus.RUNNING, InstanceStatus.STOPPING],
              },
            },
          },
        },
      });

      for (const ch of deletingWithInstances) {
        for (const inst of ch.instances) {
          await deprovisionTrackedInstance(inst, ch.runtimeType).catch((err) => {
            console.warn(`[AdminController] Deprovision warning during restore:`, err);
          });
        }
      }

      await prisma.challenge.deleteMany({
        where: { id: { in: deleteIds } },
      });

      labProxyService.invalidateCache();
      siaSyncService.notifyChallengesDeleted(toDelete.map((d) => d.slug));
      lessonsSyncService.notifyChallengesDeleted(toDelete.map((d) => d.slug));
    }

    const remainingIds = new Set(
      existing.filter((c) => !toDelete.some((d) => d.id === c.id)).map((c) => c.id)
    );

    await prisma.$transaction(async (tx) => {
      for (const row of toCreate) {
        const useId = row.id && !remainingIds.has(row.id) ? row.id : undefined;
        if (useId) remainingIds.add(useId);

        await tx.challenge.create({
          data: {
            ...(useId ? { id: useId } : {}),
            slug: row.slug,
            name: row.name,
            description: row.description,
            category: row.category,
            difficulty: row.difficulty,
            points: row.points,
            isEnabled: row.isEnabled,
            targetTeam: row.targetTeam,
            runtimeType: row.runtimeType,
            proxmoxNode: row.proxmoxNode,
            templateNode: row.templateNode,
            templateId: row.templateId,
            cpuCores: row.cpuCores,
            ramMB: row.ramMB,
            diskGB: row.diskGB,
            storagePool: row.storagePool,
            connectionType: row.connectionType,
            dockerImage: row.dockerImage,
            internalPort: row.internalPort,
            links: row.links as unknown as Prisma.InputJsonValue,
            verificationType: row.verificationType,
            flag: row.flag,
            dynamicFlag: row.dynamicFlag,
            flagCaseSensitive: row.flagCaseSensitive,
            autoCheckType: row.autoCheckType,
            autoCheckConfig: row.autoCheckConfig as unknown as Prisma.InputJsonValue,
            manualInstructions: row.manualInstructions,
          },
        });
      }

      for (const row of toUpdate) {
        await tx.challenge.update({
          where: { slug: row.slug },
          data: {
            name: row.name,
            description: row.description,
            category: row.category,
            difficulty: row.difficulty,
            points: row.points,
            isEnabled: row.isEnabled,
            targetTeam: row.targetTeam,
            runtimeType: row.runtimeType,
            proxmoxNode: row.proxmoxNode,
            templateNode: row.templateNode,
            templateId: row.templateId,
            cpuCores: row.cpuCores,
            ramMB: row.ramMB,
            diskGB: row.diskGB,
            storagePool: row.storagePool,
            connectionType: row.connectionType,
            dockerImage: row.dockerImage,
            internalPort: row.internalPort,
            links: row.links as unknown as Prisma.InputJsonValue,
            verificationType: row.verificationType,
            flag: row.flag,
            dynamicFlag: row.dynamicFlag,
            flagCaseSensitive: row.flagCaseSensitive,
            autoCheckType: row.autoCheckType,
            autoCheckConfig: row.autoCheckConfig as unknown as Prisma.InputJsonValue,
            manualInstructions: row.manualInstructions,
          },
        });
      }
    });

    for (const row of toUpdate) {
      const prev = existingBySlug.get(row.slug);
      if (prev && prev.name !== row.name) {
        siaSyncService.notifyChallengeUpdated(row.slug, row.slug, row.name);
        lessonsSyncService.notifyChallengeUpdated(row.slug, row.slug, row.name);
      }
    }

    res.status(200).json({
      success: true,
      mode,
      totalRows: rows.length,
      createdCount: toCreate.length,
      updatedCount: toUpdate.length,
      skippedCount: toSkip.length,
      deletedCount: toDelete.length,
      safetyBackupFile: safetyBackup?.filename ?? null,
    });
  } catch (err: any) {
    console.error('[AdminController] restoreChallengesCsv error:', err);
    res.status(500).json({ error: 'Failed to restore challenges from CSV', details: err?.message });
  }
};

export const getProxmoxNodes = async (_req: Request, res: Response): Promise<void> => {
  try {
    const evaluations = await nodePlacementService.getClusterEvaluation();
    const formatted = evaluations.map((e, index) => ({
      id: e.node,
      name: `${e.node} (${e.status})`,
      status: e.status,
      cpuPercent: e.cpuPercent,
      maxCpu: e.maxCpu,
      ramUsedMB: e.ramUsedMB,
      ramTotalMB: e.ramTotalMB,
      freeRamMB: e.freeRamMB,
      diskUsedGB: e.diskUsedGB,
      diskTotalGB: e.diskTotalGB,
      freeDiskGB: e.freeDiskGB,
      activeLabs: e.activeCtfInstances,
      activeGuests: e.activeGuests,
      preAssignedUsers: e.preAssignedUsers,
      healthScore: e.score,
      isRecommended: index === 0 && e.status === 'online',
      reason: e.reason,
      telemetryLive: e.telemetryLive,
      telemetryError: e.telemetryError ?? null,
    }));

    res.status(200).json(formatted);
  } catch (err: any) {
    res.status(200).json([
      { id: 'pms1', name: 'pms1 (online)', status: 'online', telemetryLive: false, telemetryError: err?.message },
      { id: 'pms2', name: 'pms2 (online)', status: 'online', telemetryLive: false, telemetryError: err?.message },
      { id: 'pms3', name: 'pms3 (online)', status: 'online', telemetryLive: false, telemetryError: err?.message },
    ]);
  }
};

export const getProxmoxStatus = async (_req: Request, res: Response): Promise<void> => {
  const diagnostic = await challengeHostService.getDiagnostic();
  res.status(diagnostic?.connected ? 200 : 502).json(diagnostic);
};

export const getProxmoxTemplates = async (_req: Request, res: Response): Promise<void> => {
  try {
    const templates = await challengeHostService.getTemplates();
    if (templates.length > 0) {
      res.status(200).json(templates);
      return;
    }
  } catch {
    // Fallback below
  }

  res.status(200).json([
    {
      vmid: 101,
      name: 'juice-shop-host-A',
      type: 'PROXMOX_CT',
      node: 'pms1',
      status: 'running',
      isTemplate: false,
      maxcpu: 1,
      maxmemMB: 1024,
      maxdiskGB: 8,
    },
  ]);
};

export const getProxmoxStorages = async (_req: Request, res: Response): Promise<void> => {
  try {
    const storages = await challengeHostService.getStorages();
    if (storages.length > 0) {
      res.status(200).json(storages);
      return;
    }
  } catch {
    // Fallback below
  }

  res.status(200).json([{ storage: 'TrueNas' }, { storage: 'local-lvm' }, { storage: 'local' }]);
};

// =============================================================================
// Verification Requests (Method 3: Manual Evaluation) & Submissions Scoring
// =============================================================================

export const listVerificationRequests = async (req: Request, res: Response): Promise<void> => {
  try {
    const rawStatus = String(req.query.status || 'ALL').trim().toUpperCase();
    const whereClause =
      rawStatus === 'PENDING' || rawStatus === 'APPROVED' || rawStatus === 'REJECTED'
        ? { status: rawStatus as ReviewStatus }
        : {};

    const [requests, pendingCount, approvedCount, rejectedCount] = await Promise.all([
      prisma.verificationRequest.findMany({
        where: whereClause,
        orderBy: [{ createdAt: 'desc' }],
        take: 200,
        include: {
          user: {
            select: { id: true, username: true, displayName: true, email: true, level: true },
          },
          challenge: {
            select: {
              id: true,
              slug: true,
              name: true,
              category: true,
              difficulty: true,
              points: true,
              verificationType: true,
            },
          },
        },
      }),
      prisma.verificationRequest.count({ where: { status: ReviewStatus.PENDING } }),
      prisma.verificationRequest.count({ where: { status: ReviewStatus.APPROVED } }),
      prisma.verificationRequest.count({ where: { status: ReviewStatus.REJECTED } }),
    ]);

    const enrichedRequests = await Promise.all(
      requests.map(async (r) => {
        if (r.status !== ReviewStatus.PENDING) {
          return r;
        }
        const accessInfo = await getChallengeAccessAndEffectivePoints(
          r.userId,
          r.challengeId,
          r.challenge.points
        ).catch(() => ({
          penaltyPoints: 0,
          effectiveBasePoints: r.challenge.points,
        }));
        const gt = await calculateGameTheoryScoreForUser({
          userId: r.userId,
          challengeId: r.challengeId,
          basePoints: accessInfo.effectiveBasePoints,
          originalBasePoints: r.challenge.points,
          adminPenaltyPoints: accessInfo.penaltyPoints,
        }).catch(() => null);
        return {
          ...r,
          suggestedGameTheoryPoints: gt?.awardedPoints ?? accessInfo.effectiveBasePoints,
          scoreBreakdown: gt ?? null,
        };
      })
    );

    res.status(200).json({
      pendingCount,
      approvedCount,
      rejectedCount,
      requests: enrichedRequests,
    });
  } catch (err) {
    console.error('[AdminController] listVerificationRequests error:', err);
    res.status(500).json({ error: 'Failed to retrieve verification requests' });
  }
};

export const approveVerificationRequest = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { points, reviewerNotes, useGameTheory } = req.body as {
      points?: number;
      reviewerNotes?: string;
      useGameTheory?: boolean;
    };

    const reqRecord = await prisma.verificationRequest.findUnique({
      where: { id },
      include: {
        challenge: { select: { id: true, name: true, points: true } },
        user: { select: { id: true, username: true, displayName: true } },
      },
    });

    if (!reqRecord) {
      res.status(404).json({ error: 'Kërkesa për vlerësim nuk u gjet.' });
      return;
    }

    if (reqRecord.status !== ReviewStatus.PENDING) {
      res.status(400).json({ error: 'Kjo kërkesë është shqyrtuar tashmë.' });
      return;
    }

    const accessInfo = await getChallengeAccessAndEffectivePoints(
      reqRecord.userId,
      reqRecord.challengeId,
      reqRecord.challenge.points
    );

    if (accessInfo.isBlocked) {
      res.status(409).json({
        error:
          'Kjo sfidë është e bllokuar nga Anti-Cheat për këtë student. Zhbllokojeni fillimisht nga skeda e bllokimeve përpara aprovimit.',
      });
      return;
    }

    const gt = await calculateGameTheoryScoreForUser({
      userId: reqRecord.userId,
      challengeId: reqRecord.challengeId,
      basePoints: accessInfo.effectiveBasePoints,
      originalBasePoints: reqRecord.challenge.points,
      adminPenaltyPoints: accessInfo.penaltyPoints,
    });

    const hasExplicitPoints =
      points !== undefined && !isNaN(Number(points)) && Number(points) >= 0;
    const explicitRounded = hasExplicitPoints ? Math.floor(Number(points)) : gt.awardedPoints;
    const shouldApplyGameTheory =
      !hasExplicitPoints || useGameTheory === true || explicitRounded === gt.awardedPoints;
    const cleanReviewerNotes = reviewerNotes ? String(reviewerNotes).trim().slice(0, 1000) : null;

    const awardResult = await awardSubmissionAtomic({
      userId: reqRecord.userId,
      challengeId: reqRecord.challengeId,
      instanceId: reqRecord.instanceId,
      flagLabel: 'MANUAL:APPROVED',
      verificationMethod: 'MANUAL_APPROVED',
      points: shouldApplyGameTheory ? accessInfo.effectiveBasePoints : explicitRounded,
      originalChallengePoints: reqRecord.challenge.points,
      adminPenaltyPoints: accessInfo.penaltyPoints,
      useGameTheory: shouldApplyGameTheory,
      precomputedBreakdown: gt,
      notes: cleanReviewerNotes || reqRecord.notes,
      reviewedById: req.user?.id ?? null,
    });

    const updatedReq = await prisma.verificationRequest.update({
      where: { id },
      data: {
        status: ReviewStatus.APPROVED,
        reviewerNotes: cleanReviewerNotes || 'Aprovuar nga administratori.',
        reviewedById: req.user?.id ?? null,
        reviewedAt: new Date(),
      },
    });

    res.status(200).json({
      success: true,
      request: updatedReq,
      submission: awardResult.submission,
      pointsEarned: awardResult.pointsEarned,
      scoreBreakdown: awardResult.scoreBreakdown,
      alreadySolved: !awardResult.created,
      message: awardResult.created
        ? `Kërkesa u aprovua dhe iu shtuan +${awardResult.pointsEarned} pikë studentit ${reqRecord.user.displayName}.`
        : `Kërkesa u shënua si e aprovuar (studenti i kishte pikët për këtë sfidë).`,
    });
  } catch (err) {
    console.error('[AdminController] approveVerificationRequest error:', err);
    res.status(500).json({ error: 'Failed to approve verification request' });
  }
};

export const rejectVerificationRequest = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { reviewerNotes } = req.body as { reviewerNotes?: string };

    const reqRecord = await prisma.verificationRequest.findUnique({ where: { id } });
    if (!reqRecord) {
      res.status(404).json({ error: 'Kërkesa për vlerësim nuk u gjet.' });
      return;
    }

    if (reqRecord.status !== ReviewStatus.PENDING) {
      res.status(400).json({ error: 'Kjo kërkesë është shqyrtuar tashmë.' });
      return;
    }

    const updated = await prisma.verificationRequest.update({
      where: { id },
      data: {
        status: ReviewStatus.REJECTED,
        reviewerNotes:
          (reviewerNotes ? String(reviewerNotes).trim().slice(0, 1000) : '') ||
          'Prova nuk ishte e mjaftueshme. Ju lutem plotësoni detajet dhe ridërgojeni.',
        reviewedById: req.user?.id ?? null,
        reviewedAt: new Date(),
      },
    });

    res.status(200).json({
      success: true,
      request: updated,
      message: 'Kërkesa u refuzua me shënim për studentin.',
    });
  } catch (err) {
    console.error('[AdminController] rejectVerificationRequest error:', err);
    res.status(500).json({ error: 'Failed to reject verification request' });
  }
};

export const awardSubmissionManually = async (req: Request, res: Response): Promise<void> => {
  try {
    const { userId, challengeId, points, notes, useGameTheory } = req.body as {
      userId?: string;
      challengeId?: string;
      points?: number;
      notes?: string;
      useGameTheory?: boolean;
    };

    if (!userId || !challengeId) {
      res.status(400).json({ error: 'userId dhe challengeId janë të detyrueshme.' });
      return;
    }

    const [user, challenge] = await Promise.all([
      prisma.user.findUnique({ where: { id: userId }, select: { id: true, displayName: true } }),
      prisma.challenge.findUnique({ where: { id: challengeId }, select: { id: true, name: true, points: true } }),
    ]);

    if (!user || !challenge) {
      res.status(404).json({ error: 'Përdoruesi ose sfida nuk u gjet.' });
      return;
    }

    const accessInfo = await getChallengeAccessAndEffectivePoints(
      user.id,
      challenge.id,
      challenge.points
    );

    if (accessInfo.isBlocked) {
      res.status(409).json({
        error:
          'Kjo sfidë është e bllokuar nga Anti-Cheat për këtë student. Zhbllokojeni fillimisht përpara se të jepni pikë.',
      });
      return;
    }

    const gt = await calculateGameTheoryScoreForUser({
      userId: user.id,
      challengeId: challenge.id,
      basePoints: accessInfo.effectiveBasePoints,
      originalBasePoints: challenge.points,
      adminPenaltyPoints: accessInfo.penaltyPoints,
    });

    const hasExplicitPoints =
      points !== undefined && !isNaN(Number(points)) && Number(points) >= 0;
    const explicitRounded = hasExplicitPoints ? Math.floor(Number(points)) : gt.awardedPoints;
    const shouldApplyGameTheory =
      !hasExplicitPoints || useGameTheory === true || explicitRounded === gt.awardedPoints;

    const award = await awardSubmissionAtomic({
      userId: user.id,
      challengeId: challenge.id,
      flagLabel: 'ADMIN:MANUAL_AWARD',
      verificationMethod: 'ADMIN_AWARDED',
      points: shouldApplyGameTheory ? accessInfo.effectiveBasePoints : explicitRounded,
      originalChallengePoints: challenge.points,
      adminPenaltyPoints: accessInfo.penaltyPoints,
      useGameTheory: shouldApplyGameTheory,
      precomputedBreakdown: gt,
      notes: notes ? String(notes).trim().slice(0, 1000) : 'Vlerësuar manualisht nga administratori.',
      reviewedById: req.user?.id ?? null,
    });

    if (!award.created) {
      res.status(409).json({
        error: `Studenti ${user.displayName} i ka marrë tashmë pikët për "${challenge.name}".`,
      });
      return;
    }

    res.status(201).json({
      success: true,
      submission: award.submission,
      pointsEarned: award.pointsEarned,
      scoreBreakdown: award.scoreBreakdown,
      message: `U dhanë +${award.pointsEarned} pikë për ${user.displayName} (${challenge.name}).`,
    });
  } catch (err) {
    console.error('[AdminController] awardSubmissionManually error:', err);
    res.status(500).json({ error: 'Failed to award submission' });
  }
};

export const listAdminSubmissions = async (_req: Request, res: Response): Promise<void> => {
  try {
    const submissions = await prisma.submission.findMany({
      orderBy: { solvedAt: 'desc' },
      take: 200,
      include: {
        user: { select: { id: true, username: true, displayName: true, email: true } },
        challenge: { select: { id: true, slug: true, name: true, category: true, difficulty: true, points: true } },
      },
    });
    res.status(200).json(submissions);
  } catch (err) {
    console.error('[AdminController] listAdminSubmissions error:', err);
    res.status(500).json({ error: 'Failed to retrieve submissions' });
  }
};

export const deleteSubmission = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const existing = await prisma.submission.findUnique({ where: { id } });
    if (!existing) {
      res.status(404).json({ error: 'Submission not found' });
      return;
    }
    await prisma.submission.delete({ where: { id } });
    auditLog('ADMIN_SUBMISSION_DELETED', {
      adminId: req.user?.id,
      adminUsername: req.user?.username,
      submissionId: id,
      targetUserId: existing.userId,
      challengeId: existing.challengeId,
      pointsRemoved: existing.points,
      ip: req.ip,
    });
    res.status(200).json({ success: true, message: 'Zgjidhja dhe pikët u hoqën.' });
  } catch (err) {
    console.error('[AdminController] deleteSubmission error:', err);
    res.status(500).json({ error: 'Failed to delete submission' });
  }
};

export const updateSubmissionPoints = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { points, notes } = req.body as { points?: number; notes?: string };

    if (points === undefined || isNaN(Number(points)) || Number(points) < 0) {
      res.status(400).json({ error: 'Pikët duhet të jenë numër >= 0.' });
      return;
    }

    const existing = await prisma.submission.findUnique({
      where: { id },
      include: {
        user: { select: { id: true, displayName: true, username: true } },
        challenge: { select: { id: true, name: true } },
      },
    });
    if (!existing) {
      res.status(404).json({ error: 'Zgjidhja nuk u gjet.' });
      return;
    }

    const nextPoints = Math.floor(Number(points));
    const cleanNote = notes ? String(notes).trim().slice(0, 600) : '';
    const auditLine = `Ndryshim pikësh nga Admini (${existing.points} -> ${nextPoints} pikë)${
      cleanNote ? `: ${cleanNote}` : ''
    }`;

    const updated = await prisma.submission.update({
      where: { id },
      data: {
        points: nextPoints,
        notes: auditLine,
        reviewedById: req.user?.id ?? existing.reviewedById,
      },
    });

    auditLog('ADMIN_SUBMISSION_POINTS_UPDATED', {
      adminId: req.user?.id,
      adminUsername: req.user?.username,
      submissionId: id,
      targetUserId: existing.user.id,
      challengeId: existing.challenge.id,
      previousPoints: existing.points,
      nextPoints,
    });

    res.status(200).json({
      success: true,
      submission: updated,
      message: `Pikët për "${existing.challenge.name}" (${existing.user.displayName}) u ndryshuan në ${nextPoints} pikë.`,
    });
  } catch (err) {
    console.error('[AdminController] updateSubmissionPoints error:', err);
    res.status(500).json({ error: 'Failed to update submission points' });
  }
};

export const listPointAdjustments = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = typeof req.query.userId === 'string' ? req.query.userId.trim() : '';
    const adjustments = await prisma.pointAdjustment.findMany({
      where: userId ? { userId } : {},
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: {
        user: { select: { id: true, username: true, displayName: true, email: true } },
      },
    });
    res.status(200).json(adjustments);
  } catch (err) {
    console.error('[AdminController] listPointAdjustments error:', err);
    res.status(500).json({ error: 'Failed to retrieve point adjustments' });
  }
};

export const adjustUserTotalPoints = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { mode, points, reason } = req.body as {
      mode?: 'DEDUCT' | 'ADD' | 'SET_TOTAL';
      points?: number;
      reason?: string;
    };

    const user = await prisma.user.findUnique({
      where: { id },
      select: { id: true, username: true, displayName: true },
    });
    if (!user) {
      res.status(404).json({ error: 'Përdoruesi nuk u gjet.' });
      return;
    }

    const numericPts = Number(points);
    if (points === undefined || isNaN(numericPts) || numericPts < 0) {
      res.status(400).json({ error: 'Ju lutem vendosni një vlerë të vlefshme pikësh (>= 0).' });
      return;
    }

    const resolvedMode = mode === 'ADD' || mode === 'SET_TOTAL' ? mode : 'DEDUCT';
    const currentTotals = await getUserPointsTotals(user.id);
    const roundedPts = Math.round(numericPts);

    let deltaPoints = 0;
    if (resolvedMode === 'DEDUCT') {
      deltaPoints = -roundedPts;
    } else if (resolvedMode === 'ADD') {
      deltaPoints = roundedPts;
    } else {
      deltaPoints = computeSetTotalPointsDelta(roundedPts, currentTotals);
    }

    if (deltaPoints === 0) {
      res.status(400).json({ error: 'Ndryshimi i pikëve rezulton 0.' });
      return;
    }

    const cleanReason =
      (reason ? String(reason).trim().slice(0, 500) : '') ||
      (deltaPoints < 0
        ? 'Penalizim nga administratori për shkelje'
        : 'Rregullim pikësh nga administratori');

    const adjustment = await prisma.pointAdjustment.create({
      data: {
        userId: user.id,
        deltaPoints,
        reason: cleanReason,
        createdById: req.user?.id ?? null,
      },
    });

    const nextTotals = await getUserPointsTotals(user.id);

    auditLog('ADMIN_USER_POINTS_ADJUSTED', {
      adminId: req.user?.id,
      adminUsername: req.user?.username,
      targetUserId: user.id,
      targetUsername: user.username,
      mode: resolvedMode,
      deltaPoints,
      newTotalPoints: nextTotals.totalPoints,
    });

    res.status(201).json({
      success: true,
      adjustment,
      totals: nextTotals,
      message: `Pikët totale të ${user.displayName} u përditësuan (${
        deltaPoints >= 0 ? `+${deltaPoints}` : deltaPoints
      } pikë · Totali i ri: ${nextTotals.totalPoints} pts).`,
    });
  } catch (err) {
    console.error('[AdminController] adjustUserTotalPoints error:', err);
    res.status(500).json({ error: 'Failed to adjust user total points' });
  }
};

export const deletePointAdjustment = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const existing = await prisma.pointAdjustment.findUnique({ where: { id } });
    if (!existing) {
      res.status(404).json({ error: 'Rregullimi i pikëve nuk u gjet.' });
      return;
    }
    await prisma.pointAdjustment.delete({ where: { id } });
    auditLog('ADMIN_POINT_ADJUSTMENT_DELETED', {
      adminId: req.user?.id,
      adminUsername: req.user?.username,
      adjustmentId: id,
      targetUserId: existing.userId,
      deltaPoints: existing.deltaPoints,
      ip: req.ip,
    });
    res.status(200).json({ success: true, message: 'Rregullimi i pikëve u hoq.' });
  } catch (err) {
    console.error('[AdminController] deletePointAdjustment error:', err);
    res.status(500).json({ error: 'Failed to delete point adjustment' });
  }
};

export const listChallengeBlocks = async (req: Request, res: Response): Promise<void> => {
  try {
    const rawStatus = String(req.query.status || 'ALL').trim().toUpperCase();
    const whereClause =
      rawStatus === 'BLOCKED'
        ? { status: ChallengeAccessStatus.BLOCKED }
        : rawStatus === 'NORMAL'
        ? { status: ChallengeAccessStatus.NORMAL }
        : {};

    const [items, blockedCount, unblockedPenaltyCount] = await Promise.all([
      prisma.challengeUserAccess.findMany({
        where: whereClause,
        orderBy: [{ status: 'desc' }, { updatedAt: 'desc' }],
        take: 250,
        include: {
          user: {
            select: { id: true, username: true, displayName: true, email: true, level: true },
          },
          challenge: {
            select: {
              id: true,
              slug: true,
              name: true,
              category: true,
              difficulty: true,
              points: true,
            },
          },
        },
      }),
      prisma.challengeUserAccess.count({
        where: { status: ChallengeAccessStatus.BLOCKED },
      }),
      prisma.challengeUserAccess.count({
        where: { status: ChallengeAccessStatus.NORMAL, penaltyPoints: { gt: 0 } },
      }),
    ]);

    res.status(200).json({
      blockedCount,
      unblockedPenaltyCount,
      items: items.map((item) => ({
        ...item,
        effectiveBasePoints: Math.max(0, (item.challenge?.points ?? 0) - item.penaltyPoints),
      })),
    });
  } catch (err) {
    console.error('[AdminController] listChallengeBlocks error:', err);
    res.status(500).json({ error: 'Failed to list blocked challenges' });
  }
};

/**
 * Resolves an anti-cheat block record: Admin may unblock the challenge (`UNBLOCK`, with >=0
 * challenge penalty) or keep it sealed (`KEEP_BLOCKED`), optionally deduct total points via
 * PointAdjustment, and mark matching internal `ANTICHEAT:*` violation alerts as RESOLVED.
 */
export const unblockChallengeForUser = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { action, penaltyPoints, deductTotalPoints, reason } = req.body as {
      action?: 'UNBLOCK' | 'KEEP_BLOCKED';
      penaltyPoints?: number;
      deductTotalPoints?: number;
      reason?: string;
    };

    const existing = await prisma.challengeUserAccess.findUnique({
      where: { id },
      include: {
        user: { select: { id: true, username: true, displayName: true } },
        challenge: { select: { id: true, name: true, points: true } },
      },
    });

    if (!existing) {
      res.status(404).json({ error: 'Regjistrimi i bllokimit nuk u gjet.' });
      return;
    }

    if (existing.status !== ChallengeAccessStatus.BLOCKED) {
      res.status(400).json({ error: 'Kjo sfidë nuk është e bllokuar aktualisht.' });
      return;
    }

    const resolvedAction = action === 'KEEP_BLOCKED' ? 'KEEP_BLOCKED' : 'UNBLOCK';
    const numericPenalty = penaltyPoints === undefined ? 0 : Number(penaltyPoints);
    if (isNaN(numericPenalty) || !Number.isFinite(numericPenalty) || numericPenalty < 0) {
      res.status(400).json({ error: 'Ju lutem vendosni një penalizim të vlefshëm në pikë (>= 0).' });
      return;
    }

    const numericTotalDeduct = deductTotalPoints === undefined ? 0 : Number(deductTotalPoints);
    if (isNaN(numericTotalDeduct) || !Number.isFinite(numericTotalDeduct) || numericTotalDeduct < 0) {
      res.status(400).json({ error: 'Zbritja nga pikët totale duhet të jetë numër >= 0.' });
      return;
    }

    const roundedPenalty = Math.floor(numericPenalty);
    const roundedTotalDeduct = Math.floor(numericTotalDeduct);
    const cleanNote = reason ? String(reason).trim().slice(0, 400) : '';
    const adminName = req.user?.displayName || req.user?.username || 'Admin';
    const now = new Date();

    let updated: any;
    let effectivePoints = 0;
    let summaryMessage = '';

    if (resolvedAction === 'KEEP_BLOCKED') {
      const decisionText = cleanNote
        ? `Vendim Admini (Mbetet e Bllokuar${roundedTotalDeduct > 0 ? ` · -${roundedTotalDeduct} pikë totale` : ''}): ${cleanNote}`
        : `Vendim Admini: Sfida mbetet e bllokuar me 0 pikë${roundedTotalDeduct > 0 ? ` · -${roundedTotalDeduct} pikë totale` : ''}`;

      updated = await prisma.challengeUserAccess.update({
        where: { id },
        data: {
          unblockedById: req.user?.id ?? null,
          reason: `${existing.reason || 'Bllokuar për mashtrim'} | ${decisionText}`.slice(0, 500),
        },
        include: {
          user: { select: { id: true, username: true, displayName: true, email: true, level: true } },
          challenge: {
            select: { id: true, slug: true, name: true, category: true, difficulty: true, points: true },
          },
        },
      });
      summaryMessage = `Sfida "${existing.challenge.name}" u la e BLLOKUAR për ${existing.user.displayName}${
        roundedTotalDeduct > 0 ? ` dhe iu zbritën -${roundedTotalDeduct} pikë nga totali.` : ' (pa hequr pikë ekstra).'
      }`;
    } else {
      const totalPenalty = Math.min(existing.challenge.points, existing.penaltyPoints + roundedPenalty);
      effectivePoints = Math.max(0, existing.challenge.points - totalPenalty);
      const penaltyTag =
        roundedPenalty > 0 ? `me penalizim -${roundedPenalty} pts` : 'pa penalizim te sfida (0 pts)';

      updated = await prisma.challengeUserAccess.update({
        where: { id },
        data: {
          status: ChallengeAccessStatus.NORMAL,
          penaltyPoints: totalPenalty,
          unblockedAt: now,
          unblockedById: req.user?.id ?? null,
          reason: cleanNote
            ? `${existing.reason || 'Bllokuar për mashtrim'} | Zhbllokuar (${penaltyTag}): ${cleanNote}`.slice(0, 500)
            : `${existing.reason || 'Bllokuar për mashtrim'} | Zhbllokuar ${penaltyTag}`.slice(0, 500),
        },
        include: {
          user: { select: { id: true, username: true, displayName: true, email: true, level: true } },
          challenge: {
            select: { id: true, slug: true, name: true, category: true, difficulty: true, points: true },
          },
        },
      });

      await clearSlidingEvents(`wrongflag:${existing.user.id}:${existing.challenge.id}`).catch(() => null);
      summaryMessage = `Sfida "${existing.challenge.name}" u zhbllokua për ${existing.user.displayName} ${
        roundedPenalty > 0
          ? `me penalizim -${roundedPenalty} pikë (pikët e reja bazë: ${effectivePoints}/${existing.challenge.points} pikë)`
          : `pa zbritur pikë nga sfida (${effectivePoints}/${existing.challenge.points} pikë)`
      }${roundedTotalDeduct > 0 ? ` dhe -${roundedTotalDeduct} pikë nga totali` : ''}.`;
    }

    if (roundedTotalDeduct > 0) {
      await prisma.pointAdjustment.create({
        data: {
          userId: existing.user.id,
          deltaPoints: -roundedTotalDeduct,
          reason: cleanNote
            ? `Penalizim Anti-Cheat (${existing.challenge.name}): ${cleanNote}`.slice(0, 500)
            : `Penalizim Anti-Cheat nga Admini për "${existing.challenge.name}"`.slice(0, 500),
          createdById: req.user?.id ?? null,
        },
      });
    }

    await prisma.bugReport
      .updateMany({
        where: {
          userId: existing.user.id,
          challengeId: existing.challenge.id,
          category: ReportCategory.VIOLATION,
          pageContext: { startsWith: 'ANTICHEAT:' },
          status: { in: [ReportStatus.OPEN, ReportStatus.REVIEWING] },
        },
        data: {
          status: ReportStatus.RESOLVED,
          adminReply: summaryMessage.slice(0, 4000),
          reviewedById: req.user?.id ?? null,
          reviewedByName: adminName,
          reviewedAt: now,
        },
      })
      .catch(() => null);

    auditLog('ADMIN_CHALLENGE_ANTICHEAT_DECISION', {
      adminId: req.user?.id,
      adminUsername: req.user?.username,
      accessId: id,
      action: resolvedAction,
      targetUserId: existing.user.id,
      challengeId: existing.challenge.id,
      penaltyAdded: resolvedAction === 'UNBLOCK' ? roundedPenalty : 0,
      deductTotalPoints: roundedTotalDeduct,
      effectivePoints,
    });

    res.status(200).json({
      success: true,
      item: {
        ...updated,
        effectiveBasePoints: effectivePoints,
      },
      message: summaryMessage,
    });
  } catch (err) {
    console.error('[AdminController] unblockChallengeForUser error:', err);
    res.status(500).json({ error: 'Failed to process anti-cheat decision for challenge' });
  }
};
