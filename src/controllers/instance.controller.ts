import { randomBytes } from 'node:crypto';
import { Request, Response } from 'express';
import { ChallengeAccessStatus, InstanceStatus, ReviewStatus } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { challengeHostService } from '../services/challenge-host.service';
import { nodePlacementService } from '../services/node-placement.service';
import { provisionTracker } from '../services/provision-tracker.service';
import { labProxyService } from '../services/lab-proxy.service';
import { waitForBackendTargetReady } from '../services/readiness.service';
import { config } from '../config';
import { canUserAccessChallenge } from '../lib/difficulty';
import { canUserAccessTeamChallenge, TEAM_LABELS_SQ } from '../lib/teams';
import {
  getUserLessonUnlockStatus,
  resolveChallengeLessonGate,
} from '../services/lessons-unlock.service';
import { generateDynamicFlag } from '../lib/challenge-verification';
import { runAutoCheckForInstance } from '../services/verification.service';
import { auditLog } from '../lib/audit-log';
import { setLabSessionCookie } from '../lib/lab-session';
import { acquireDistributedLock } from '../lib/redis';

const ACTIVE_STATUSES: InstanceStatus[] = [InstanceStatus.PROVISIONING, InstanceStatus.RUNNING];
const MAX_INSTANCE_EXTENSIONS = 2;
const EXTENSION_MINUTES = 30;

const CHALLENGE_SELECT = {
  id: true,
  slug: true,
  name: true,
  category: true,
  difficulty: true,
  points: true,
  runtimeType: true,
  proxmoxNode: true,
  cpuCores: true,
  ramMB: true,
  diskGB: true,
  storagePool: true,
  connectionType: true,
  internalPort: true,
  links: true,
  verificationType: true,
  dynamicFlag: true,
  autoCheckType: true,
  manualInstructions: true,
};

function sanitizeChallengeForStudent(challenge: any): any {
  if (!challenge) return challenge;
  const safe = { ...challenge };
  delete safe.flag;
  return safe;
}

function enrichInstancePayload(
  instance: any,
  username?: string | null,
  solveMeta?: {
    submission?: any;
    reviewRequest?: any;
    access?: any;
  },
  userRole: string = 'USER'
): any {
  const decorated = labProxyService.decorateInstance(instance, username);
  if (!decorated) return decorated;

  const isAdmin = userRole === 'ADMIN';
  const submission = solveMeta?.submission ?? null;
  const reviewRequest = solveMeta?.reviewRequest ?? null;
  const access = solveMeta?.access ?? null;
  const isBlocked = access?.status === ChallengeAccessStatus.BLOCKED;
  const penaltyPoints = Math.max(0, access?.penaltyPoints ?? 0);
  const originalPoints = decorated.challenge?.points ?? 0;
  const effectiveBasePoints = Math.max(0, originalPoints - penaltyPoints);
  const hasDynamicFlag = Boolean(decorated.dynamicFlag);

  const safeChallenge = sanitizeChallengeForStudent(decorated.challenge);
  if (safeChallenge) {
    safeChallenge.penaltyPoints = penaltyPoints;
    safeChallenge.effectiveBasePoints = effectiveBasePoints;
    safeChallenge.isBlocked = isBlocked;
    if (!isAdmin) {
      delete safeChallenge.proxmoxNode;
      delete safeChallenge.storagePool;
    }
  }

  const sanitized: any = {
    ...decorated,
    challenge: safeChallenge,
    hasDynamicFlag,
    isSolved: Boolean(submission),
    isBlocked,
    penaltyPoints,
    effectiveBasePoints,
    isSealed: Boolean(submission || reviewRequest?.status === 'PENDING' || isBlocked),
    solvedAt: submission?.solvedAt ?? null,
    earnedPoints: submission?.points ?? null,
    scoreBreakdown: submission?.scoreBreakdown ?? null,
    verificationMethod: submission?.verificationMethod ?? null,
    reviewRequest: reviewRequest
      ? {
          id: reviewRequest.id,
          status: reviewRequest.status,
          submissionUrl: reviewRequest.submissionUrl ?? null,
          notes: reviewRequest.notes,
          reviewerNotes: reviewRequest.reviewerNotes ?? null,
          reviewedAt: reviewRequest.reviewedAt ?? null,
          createdAt: reviewRequest.createdAt,
        }
      : null,
    maxExtensions: MAX_INSTANCE_EXTENSIONS,
    extensionMinutes: EXTENSION_MINUTES,
    ttlMinutes: config.instanceTtlMinutes,
    serverNow: new Date().toISOString(),
  };

  delete sanitized.dynamicFlag;
  delete sanitized.verifyToken;
  if (!isAdmin) {
    delete sanitized.vmid;
    delete sanitized.lastVmid;
    delete sanitized.proxmoxNode;
    delete sanitized.remoteNodeIp;
    delete sanitized.containerId;
    delete sanitized.containerName;
    delete sanitized.subdomain;
  }
  return sanitized;
}

function computeDurationSeconds(inst: {
  startedAt?: Date | null;
  stoppedAt?: Date | null;
  status: InstanceStatus;
}): number | null {
  if (!inst.startedAt) return null;
  const endMs = inst.stoppedAt
    ? inst.stoppedAt.getTime()
    : inst.status === InstanceStatus.RUNNING
    ? Date.now()
    : null;
  if (endMs === null) return null;
  return Math.max(0, Math.round((endMs - inst.startedAt.getTime()) / 1000));
}

export const getPlacementRecommendation = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  try {
    const [decision, dbUser] = await Promise.all([
      nodePlacementService.evaluateAndAssignUserNode(req.user.id),
      req.user.role === 'ADMIN'
        ? prisma.user.findUnique({ where: { id: req.user.id }, select: { role: true } })
        : Promise.resolve(null),
    ]);
    if (dbUser?.role !== 'ADMIN') {
      res.status(200).json({
        recommendedNode: 'auto',
        reason: 'Cluster placement managed automatically',
      });
      return;
    }
    res.status(200).json(decision);
  } catch (err) {
    console.error('[InstanceController] getPlacementRecommendation error:', err);
    res.status(500).json({ error: 'Failed to evaluate cluster node placement' });
  }
};

export const getMyInstance = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  setLabSessionCookie(req, res);

  try {
    let instance: any = await prisma.instance.findFirst({
      where: {
        userId: req.user.id,
        status: { in: ACTIVE_STATUSES },
      },
      include: {
        challenge: { select: CHALLENGE_SELECT },
      },
    });

    if (!instance) {
      // Check if an async provisioning job just failed within the last 2 minutes so UI displays the error
      const recentFailed = await prisma.instance.findFirst({
        where: {
          userId: req.user.id,
          status: InstanceStatus.FAILED,
          stoppedAt: { gte: new Date(Date.now() - 2 * 60 * 1000) },
        },
        orderBy: { stoppedAt: 'desc' },
        select: { id: true, connectionUrl: true, stoppedAt: true },
      });
      res.status(200).json({
        instance: null,
        lastError: recentFailed?.connectionUrl || null,
      });
      return;
    }

    if (instance.status === InstanceStatus.PROVISIONING) {
      instance = await provisionTracker.reconcileInstance(instance).catch(() => instance);
      if (!instance || instance.status === InstanceStatus.FAILED) {
        res.status(200).json({
          instance: null,
          lastError: instance?.connectionUrl || 'Provisioning failed on Proxmox',
        });
        return;
      }
    }

    let stats = null;
    if (
      instance.status === InstanceStatus.RUNNING &&
      instance.containerId &&
      !instance.vmid
    ) {
      stats = await challengeHostService.getDockerContainerStats(instance.containerId);
    }

    let [submission, reviewRequest, challengeAccess, dbUser] = await Promise.all([
      prisma.submission.findUnique({
        where: {
          userId_challengeId: {
            userId: req.user.id,
            challengeId: instance.challengeId,
          },
        },
      }),
      prisma.verificationRequest.findFirst({
        where: {
          userId: req.user.id,
          challengeId: instance.challengeId,
        },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.challengeUserAccess.findUnique({
        where: {
          userId_challengeId: {
            userId: req.user.id,
            challengeId: instance.challengeId,
          },
        },
      }),
      prisma.user.findUnique({
        where: { id: req.user.id },
        select: { role: true },
      }),
    ]);

    if (
      !submission &&
      instance.status === InstanceStatus.RUNNING &&
      instance.challenge?.verificationType === 'AUTO_CHECK' &&
      instance.challenge?.autoCheckType === 'HTTP_API'
    ) {
      const fullChallenge = await prisma.challenge.findUnique({
        where: { id: instance.challengeId },
      });
      if (fullChallenge) {
        const autoRes = await runAutoCheckForInstance(
          { ...instance, challenge: fullChallenge },
          { silent: true }
        ).catch(() => null);
        if (autoRes?.solved && autoRes.submission) {
          submission = autoRes.submission;
        }
      }
    }

    res.status(200).json({
      instance: enrichInstancePayload(
        instance,
        req.user.username,
        {
          submission,
          reviewRequest,
          access: challengeAccess,
        },
        dbUser?.role === 'ADMIN' ? 'ADMIN' : 'USER'
      ),
      stats,
      serverNow: new Date().toISOString(),
    });
  } catch (err) {
    console.error('[InstanceController] getMyInstance error:', err);
    res.status(500).json({ error: 'Failed to retrieve instance' });
  }
};

export const startMyInstance = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  const { challengeId } = req.body as { challengeId?: string };

  if (!challengeId) {
    res.status(400).json({ error: 'Missing required field: challengeId' });
    return;
  }

  const startLock = await acquireDistributedLock(`instance:start:${req.user.id}`, 120_000);
  if (!startLock.acquired) {
    res.status(409).json({
      error: 'Një kërkesë tjetër për nisjen e laboratorit tuaj është duke u procesuar. Prisni disa sekonda.',
    });
    return;
  }

  try {
    const existing = await prisma.instance.findFirst({
      where: {
        userId: req.user.id,
        status: { in: [...ACTIVE_STATUSES, InstanceStatus.STOPPING] },
      },
    });

    if (existing) {
      res.status(409).json({
        error: 'You already have an active instance. Stop it before starting a new one.',
        instanceId: existing.id,
      });
      return;
    }

    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);
    const recentLaunchCount = await prisma.instance.count({
      where: {
        userId: req.user.id,
        createdAt: { gte: tenMinutesAgo },
      },
    });
    if (recentLaunchCount >= 6) {
      const rateLimitUser =
        req.user.role === 'ADMIN'
          ? await prisma.user.findUnique({ where: { id: req.user.id }, select: { role: true } })
          : null;
      if (rateLimitUser?.role !== 'ADMIN') {
        auditLog('INSTANCE_START_RATE_LIMIT', {
          userId: req.user.id,
          username: req.user.username,
          challengeId,
          recentLaunchCount,
          ip: req.ip,
        });
        res.status(429).json({
          error:
            'Keni arritur limitin e nisjeve të shpeshta (max 6 herë në 10 minuta). Prisni disa minuta.',
        });
        return;
      }
    }

    const requestedAt = new Date();
    const [challenge, dbUser, previousAttempts, existingSubmission, pendingReview, challengeAccess] =
      await Promise.all([
        prisma.challenge.findUnique({
          where: { id: challengeId },
        }),
        prisma.user.findUnique({
          where: { id: req.user.id },
          select: { level: true, role: true, team: true, isTester: true },
        }),
        prisma.instance.count({
          where: { userId: req.user.id, challengeId },
        }),
        prisma.submission.findUnique({
          where: {
            userId_challengeId: { userId: req.user.id, challengeId },
          },
        }),
        prisma.verificationRequest.findFirst({
          where: {
            userId: req.user.id,
            challengeId,
            status: ReviewStatus.PENDING,
          },
        }),
        prisma.challengeUserAccess.findUnique({
          where: {
            userId_challengeId: { userId: req.user.id, challengeId },
          },
        }),
      ]);
    const attemptNumber = previousAttempts + 1;

    if (!challenge) {
      res.status(404).json({ error: 'Challenge not found' });
      return;
    }

    if (challengeAccess?.status === ChallengeAccessStatus.BLOCKED) {
      res.status(403).json({
        error:
          'Kjo sfidë është e BLLOKUAR për tentativë mashtrimi (0 pikë). Administratori është njoftuar dhe vendos nëse do ta zhbllokojë ose të heqë pikë.',
      });
      return;
    }

    if (existingSubmission || pendingReview) {
      res.status(409).json({
        error:
          'Këtë sfidë e keni dorëzuar tashmë dhe është vulosur si e Kryer. Nuk mund të hapet më.',
      });
      return;
    }

    if (!challenge.isEnabled) {
      res.status(403).json({
        error: 'Kjo sfidë është aktualisht e çaktivizuar (Disable) dhe në pritje për t’u aktivizuar.',
      });
      return;
    }

    const userRole = dbUser?.role === 'ADMIN' ? 'ADMIN' : 'USER';
    const userLevel = dbUser?.level ?? 'Easy';
    const userTeam = dbUser?.team ?? null;
    const userIsTester = Boolean(dbUser?.isTester || req.user.isTester);
    if (!canUserAccessChallenge(userRole, userLevel, challenge.difficulty, userIsTester)) {
      res.status(403).json({
        error: `Kjo sfidë kërkon kategorinë "${challenge.difficulty}". Kategoria juaj aktuale është "${userLevel}".`,
      });
      return;
    }

    if (!canUserAccessTeamChallenge(userRole, userTeam, challenge.targetTeam)) {
      res.status(403).json({
        error: `Kjo sfidë është e dedikuar vetëm për ${TEAM_LABELS_SQ[challenge.targetTeam!]} (ose Purple Team).`,
      });
      return;
    }

    // Kontrollon nëse studenti ka kaluar mbi 75% të mësimit përkatës (ADMIN & CTFTester e anashkalojnë;
    // fail-open nëse CT 106 nuk është përkohësisht i arritshëm).
    if (userRole !== 'ADMIN' && !userIsTester) {
      const unlockItems = await getUserLessonUnlockStatus({
        userId: req.user.id,
        level: userLevel,
        team: userTeam,
        isAdmin: false,
        isTester: false,
      });
      const gate = resolveChallengeLessonGate({
        challengeSlug: challenge.slug,
        challengeCategory: challenge.category,
        unlockItems,
        bypassLock: false,
      });
      if (gate.isLockedByLesson) {
        res.status(403).json({
          error: `Për të hapur këtë sfidë duhet të kaloni mbi 75% të mësimit "${gate.requiredLessonTitle}" (aktualisht ${gate.lessonProgressPercent ?? 0}%).`,
          requiredLessonId: gate.requiredLessonId,
          lessonProgressPercent: gate.lessonProgressPercent,
        });
        return;
      }
    }

    const runtimeType = challenge.runtimeType || 'PROXMOX_CT';

    // Determine optimal Proxmox node per user & challenge
    let placement: { recommendedNode: string; source: string; reason: string; nodes: any[] };
    try {
      placement = await nodePlacementService.resolveTargetNodeForChallenge(req.user.id, {
        runtimeType,
        proxmoxNode: challenge.proxmoxNode || 'AUTO',
        ramMB: challenge.ramMB || 1024,
        diskGB: challenge.diskGB || 8,
      });
    } catch (placementErr: any) {
      console.warn(
        `[InstanceController] Node placement service failed (${placementErr?.message}) — using challenge default node.`
      );
      const fallbackNode =
        challenge.proxmoxNode && challenge.proxmoxNode !== 'AUTO' ? challenge.proxmoxNode : 'pms1';
      placement = {
        recommendedNode: runtimeType === 'DOCKER' ? 'docker' : fallbackNode,
        source: 'FAILOVER',
        reason: `Placement service unavailable — using configured node: ${fallbackNode}`,
        nodes: [],
      };
    }

    console.log(
      `[InstanceController] Node placement for user ${req.user.username} -> ${placement.recommendedNode} (${placement.source}: ${placement.reason})`
    );

    const isWebhookChallenge =
      challenge.verificationType === 'AUTO_CHECK' &&
      String(challenge.autoCheckType || '').toUpperCase() === 'WEBHOOK';
    const verifyToken = isWebhookChallenge ? randomBytes(16).toString('hex') : null;
    const generatedDynamicFlag = challenge.dynamicFlag
      ? generateDynamicFlag(challenge.flag, req.user.username)
      : null;

    const envVars: Record<string, string> = {
      CTF_USER_NAME: req.user.username,
      CTF_CHALLENGE_SLUG: challenge.slug,
    };
    const dockerImageLower = String(challenge.dockerImage || '').toLowerCase();
    const challengeSlugLower = String(challenge.slug || '').toLowerCase();
    // Force explicit CASINO_MODE for JWTCasino images so even renamed Admin challenges boot in the right Red/SOC mode
    if (dockerImageLower.includes('jwt-casino')) {
      const isBlueMode =
        challenge.targetTeam === 'BLUE' ||
        challengeSlugLower.includes('blue') ||
        challengeSlugLower.includes('soc');
      envVars.CASINO_MODE = isBlueMode ? 'blue' : 'red';
    }
    if (isWebhookChallenge && verifyToken) {
      envVars.CTF_VERIFY_TOKEN = verifyToken;
      envVars.CTF_WEBHOOK_URL = `${config.coreBackendInternalUrl}/api/verify/webhook`;
    }
    if (generatedDynamicFlag) {
      envVars.CTF_FLAG = generatedDynamicFlag;
    }

    const spec = {
      id: challenge.id,
      slug: challenge.slug,
      name: challenge.name,
      runtimeType,
      proxmoxNode: placement.recommendedNode,
      templateNode: challenge.templateNode,
      templateId: challenge.templateId || 101,
      cpuCores: challenge.cpuCores || 1,
      ramMB: challenge.ramMB || 1024,
      diskGB: challenge.diskGB || 8,
      storagePool: challenge.storagePool || 'local-lvm',
      connectionType: challenge.connectionType || 'HTTP',
      dockerImage: challenge.dockerImage,
      internalPort: challenge.internalPort,
      envVars,
    };

    // =========================================================================
    // PATH A: ASYNC PROXMOX PROVISIONING (Never times out even on 25+ min clone)
    // =========================================================================
    if (runtimeType === 'PROXMOX_CT' || runtimeType === 'PROXMOX_VM') {
      const init = await challengeHostService.startProvisionAsync(
        req.user.id,
        req.user.username,
        spec
      );

      // Generous 90-minute provisional TTL while cloning; resets to full lab TTL once RUNNING
      const provisionalExpiresAt = new Date(requestedAt.getTime() + 90 * 60 * 1000);

      const instance = await prisma.instance
        .create({
          data: {
            userId: req.user.id,
            challengeId: challenge.id,
            vmid: init.vmid,
            lastVmid: init.vmid,
            proxmoxNode: init.proxmoxNode,
            connectionUrl: init.stage,
            containerId: init.containerId,
            containerName: init.containerName,
            subdomain: init.subdomain,
            hostUrl: `provisioning://${init.jobId}`,
            remoteNodeIp: `${init.proxmoxNode}.ctf.local`,
            internalPort: init.internalPort || challenge.internalPort,
            status: InstanceStatus.PROVISIONING,
            attemptNumber,
            extensionsCount: 0,
            dynamicFlag: generatedDynamicFlag,
            verifyToken,
            createdAt: requestedAt,
            startedAt: null,
            expiresAt: provisionalExpiresAt,
          },
          include: {
            challenge: { select: CHALLENGE_SELECT },
          },
        })
        .catch(async (dbErr) => {
          await challengeHostService.cancelProvisionJob(init.jobId).catch(() => null);
          await challengeHostService
            .deprovision({
              vmid: init.vmid,
              proxmoxNode: init.proxmoxNode,
              runtimeType,
              containerId: init.containerId,
              containerName: init.containerName,
            })
            .catch(() => null);
          throw dbErr;
        });

      const [existingSub, existingReview] = await Promise.all([
        prisma.submission.findUnique({
          where: { userId_challengeId: { userId: req.user.id, challengeId: challenge.id } },
        }),
        prisma.verificationRequest.findFirst({
          where: { userId: req.user.id, challengeId: challenge.id },
          orderBy: { createdAt: 'desc' },
        }),
      ]);

      setLabSessionCookie(req, res);
      labProxyService.invalidateCache();
      auditLog('INSTANCE_STARTED', {
        userId: req.user.id,
        username: req.user.username,
        challengeId: challenge.id,
        runtimeType: challenge.runtimeType,
        instanceId: instance.id,
        mode: 'ASYNC_PROXMOX',
        ip: req.ip,
      });
      provisionTracker.startTracking(instance.id, init.jobId);
      const effectiveRole = dbUser?.role === 'ADMIN' ? 'ADMIN' : 'USER';
      res.status(202).json({
        instance: enrichInstancePayload(
          instance,
          req.user.username,
          {
            submission: existingSub,
            reviewRequest: existingReview,
            access: challengeAccess,
          },
          effectiveRole
        ),
        ...(effectiveRole === 'ADMIN' ? { placement } : {}),
        serverNow: new Date().toISOString(),
      });
      return;
    }

    // =========================================================================
    // PATH B: FAST SYNCHRONOUS DOCKER PROVISIONING
    // =========================================================================
    const spawnResult = await challengeHostService.provision(req.user.id, req.user.username, spec);
    const resolvedContainerId = spawnResult.containerId || null;
    const remoteIp = spawnResult.ipAddress || '192.168.200.15';
    const resolvedPort = spawnResult.internalPort || challenge.internalPort;

    // Ensure the spawned Docker service is reachable from Core-Backend before marking RUNNING
    await waitForBackendTargetReady({
      host: remoteIp,
      port: resolvedPort,
      connectionType: challenge.connectionType || 'HTTP',
      timeoutMs: 15_000,
      intervalMs: 1000,
    }).catch(() => false);

    const readyAt = new Date();
    const expiresAt = new Date(readyAt.getTime() + config.instanceTtlMinutes * 60 * 1000);

    const instance = await prisma.instance
      .create({
        data: {
          userId: req.user.id,
          challengeId: challenge.id,
          vmid: spawnResult.vmid ?? undefined,
          lastVmid: spawnResult.vmid ?? null,
          proxmoxNode: spawnResult.proxmoxNode ?? undefined,
          ipAddress: spawnResult.ipAddress ?? undefined,
          connectionUrl: spawnResult.connectionUrl ?? spawnResult.hostUrl,
          containerId: resolvedContainerId ?? undefined,
          containerName: spawnResult.containerName,
          subdomain: spawnResult.subdomain,
          hostUrl: spawnResult.hostUrl,
          remoteNodeIp: remoteIp,
          internalPort: resolvedPort,
          status: InstanceStatus.RUNNING,
          attemptNumber,
          extensionsCount: 0,
          dynamicFlag: generatedDynamicFlag,
          verifyToken,
          createdAt: requestedAt,
          startedAt: readyAt,
          expiresAt,
        },
        include: {
          challenge: { select: CHALLENGE_SELECT },
        },
      })
      .catch(async (dbErr) => {
        await challengeHostService
          .deprovision({
            vmid: spawnResult.vmid,
            proxmoxNode: spawnResult.proxmoxNode,
            runtimeType,
            containerId: resolvedContainerId,
            containerName: spawnResult.containerName,
          })
          .catch(() => null);
        throw dbErr;
      });

    const [existingSub, existingReview] = await Promise.all([
      prisma.submission.findUnique({
        where: { userId_challengeId: { userId: req.user.id, challengeId: challenge.id } },
      }),
      prisma.verificationRequest.findFirst({
        where: { userId: req.user.id, challengeId: challenge.id },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    setLabSessionCookie(req, res);
    labProxyService.invalidateCache();
    auditLog('INSTANCE_STARTED', {
      userId: req.user.id,
      username: req.user.username,
      challengeId: challenge.id,
      runtimeType: challenge.runtimeType,
      instanceId: instance.id,
      mode: 'SYNC_DOCKER',
      ip: req.ip,
    });
    const effectiveRole = dbUser?.role === 'ADMIN' ? 'ADMIN' : 'USER';
    res.status(201).json({
      instance: enrichInstancePayload(
        instance,
        req.user.username,
        {
          submission: existingSub,
          reviewRequest: existingReview,
          access: challengeAccess,
        },
        effectiveRole
      ),
      ...(effectiveRole === 'ADMIN' ? { placement } : {}),
      serverNow: new Date().toISOString(),
    });
  } catch (err: any) {
    console.error('[InstanceController] startMyInstance error:', err);
    res.status(500).json({ error: 'Failed to start instance', details: err?.message });
  } finally {
    await startLock.release();
  }
};

export const stopMyInstance = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  const stopLock = await acquireDistributedLock(`instance:stop:${req.user.id}`, 25_000);
  if (!stopLock.acquired) {
    res.status(409).json({
      error: 'Një veprim tjetër për ndalimin e laboratorit është duke u procesuar. Prisni një moment.',
    });
    return;
  }

  try {
    const instance = await prisma.instance.findFirst({
      where: {
        userId: req.user.id,
        status: { in: ACTIVE_STATUSES },
      },
      include: {
        challenge: true,
      },
    });

    if (!instance) {
      res.status(404).json({ error: 'No active instance found' });
      return;
    }

    const wasProvisioning =
      instance.status === InstanceStatus.PROVISIONING ||
      instance.hostUrl.startsWith('provisioning://');

    provisionTracker.stopTracking(instance.id);
    if (instance.hostUrl.startsWith('provisioning://')) {
      const jobId = instance.hostUrl.slice('provisioning://'.length);
      await challengeHostService.cancelProvisionJob(jobId);
    }

    await prisma.instance.update({
      where: { id: instance.id },
      data: { status: InstanceStatus.STOPPING },
    });

    const stoppedAt = new Date();
    let deprovisionError: any = null;
    try {
      await challengeHostService.deprovision({
        vmid: instance.vmid,
        proxmoxNode: instance.proxmoxNode,
        runtimeType: instance.challenge?.runtimeType,
        containerId: instance.containerId,
        containerName: instance.containerName,
      });
    } catch (err) {
      deprovisionError = err;
    }

    if (deprovisionError) {
      // Preserve vmid/containerId so cleanup worker can retry destroying the leaked runtime
      await prisma.instance
        .update({
          where: { id: instance.id },
          data: {
            status: InstanceStatus.FAILED,
            stoppedAt,
            stopReason: 'CLEANUP_FAILED',
            lastVmid: instance.vmid ?? instance.lastVmid ?? null,
          },
        })
        .catch(() => null);
      labProxyService.invalidateCache();
      throw deprovisionError;
    }

    await prisma.instance
      .update({
        where: { id: instance.id },
        data: {
          status: InstanceStatus.STOPPED,
          stoppedAt,
          stopReason: wasProvisioning ? 'USER_CANCELLED' : 'USER_STOPPED',
          lastVmid: instance.vmid ?? instance.lastVmid ?? null,
          vmid: null,
          containerId: null,
        },
      })
      .catch(() => null);
    labProxyService.invalidateCache();

    auditLog('INSTANCE_STOPPED', {
      userId: req.user.id,
      username: req.user.username,
      instanceId: instance.id,
      challengeId: instance.challengeId,
      stopReason: wasProvisioning ? 'USER_CANCELLED' : 'USER_STOPPED',
      ip: req.ip,
    });

    res.status(200).json({
      success: true,
      stoppedAt: stoppedAt.toISOString(),
      message: 'Instance stopped, archived to history, and purged from disk',
    });
  } catch (err) {
    console.error('[InstanceController] stopMyInstance error:', err);
    res.status(500).json({ error: 'Failed to stop instance' });
  } finally {
    await stopLock.release();
  }
};

export const extendMyInstance = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  const extendLock = await acquireDistributedLock(`instance:extend:${req.user.id}`, 15_000);
  if (!extendLock.acquired) {
    res.status(409).json({
      error: 'Kërkesa për zgjatjen e kohës është duke u procesuar. Prisni një moment.',
    });
    return;
  }

  try {
    const instance = await prisma.instance.findFirst({
      where: {
        userId: req.user.id,
        status: { in: ACTIVE_STATUSES },
      },
    });

    if (!instance) {
      res.status(404).json({ error: 'No active instance found' });
      return;
    }

    if (instance.status !== InstanceStatus.RUNNING) {
      res.status(400).json({
        error: 'Laboratori është ende duke u krijuar — zgjatja lejohet pasi sfida të ketë nisur.',
      });
      return;
    }

    if (instance.extensionsCount >= MAX_INSTANCE_EXTENSIONS) {
      res.status(400).json({
        error: `Keni arritur limitin maksimal prej ${MAX_INSTANCE_EXTENSIONS} zgjatjeve (+${EXTENSION_MINUTES} min secila).`,
        expiresAt: instance.expiresAt,
        extensionsCount: instance.extensionsCount,
      });
      return;
    }

    const extensionMs = EXTENSION_MINUTES * 60 * 1000;
    const effectiveStart = instance.startedAt ?? instance.createdAt;
    const maxSessionMs =
      config.instanceTtlMinutes * 60 * 1000 + MAX_INSTANCE_EXTENSIONS * extensionMs;
    const maxExpiresAt = new Date(effectiveStart.getTime() + maxSessionMs);
    const newExpiresAt = new Date(
      Math.min(instance.expiresAt.getTime() + extensionMs, maxExpiresAt.getTime())
    );

    if (newExpiresAt <= instance.expiresAt) {
      res.status(400).json({
        error: 'Cannot extend further — maximum TTL already reached',
        expiresAt: instance.expiresAt,
      });
      return;
    }

    const [updated, existingSub, existingReview, challengeAccess, dbUser] = await Promise.all([
      prisma.instance.update({
        where: { id: instance.id },
        data: {
          expiresAt: newExpiresAt,
          extensionsCount: instance.extensionsCount + 1,
        },
        include: {
          challenge: { select: CHALLENGE_SELECT },
        },
      }),
      prisma.submission.findUnique({
        where: { userId_challengeId: { userId: req.user.id, challengeId: instance.challengeId } },
      }),
      prisma.verificationRequest.findFirst({
        where: { userId: req.user.id, challengeId: instance.challengeId },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.challengeUserAccess.findUnique({
        where: { userId_challengeId: { userId: req.user.id, challengeId: instance.challengeId } },
      }),
      prisma.user.findUnique({
        where: { id: req.user.id },
        select: { role: true },
      }),
    ]);

    res.status(200).json({
      instance: enrichInstancePayload(
        updated,
        req.user.username,
        {
          submission: existingSub,
          reviewRequest: existingReview,
          access: challengeAccess,
        },
        dbUser?.role === 'ADMIN' ? 'ADMIN' : 'USER'
      ),
      serverNow: new Date().toISOString(),
    });
  } catch (err) {
    console.error('[InstanceController] extendMyInstance error:', err);
    res.status(500).json({ error: 'Failed to extend instance' });
  } finally {
    await extendLock.release();
  }
};

export const getMyInstanceHistory = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  try {
    const [instances, totalAttempts, dbUser] = await Promise.all([
      prisma.instance.findMany({
        where: { userId: req.user.id },
        orderBy: { createdAt: 'desc' },
        take: 100,
        include: {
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
      prisma.instance.count({
        where: { userId: req.user.id },
      }),
      prisma.user.findUnique({
        where: { id: req.user.id },
        select: { role: true },
      }),
    ]);

    const attemptsByChallenge: Record<string, number> = {};
    for (const inst of instances) {
      attemptsByChallenge[inst.challengeId] = Math.max(
        attemptsByChallenge[inst.challengeId] || 0,
        inst.attemptNumber || 1
      );
    }

    const isAdmin = dbUser?.role === 'ADMIN';
    const history = instances.map((inst) => ({
      id: inst.id,
      challengeId: inst.challengeId,
      challenge: inst.challenge,
      attemptNumber: inst.attemptNumber,
      ...(isAdmin
        ? {
            vmid: inst.vmid ?? inst.lastVmid,
            proxmoxNode: inst.proxmoxNode,
            ipAddress: inst.ipAddress,
          }
        : {}),
      status: inst.status,
      stopReason: inst.stopReason,
      extensionsCount: inst.extensionsCount,
      maxExtensions: MAX_INSTANCE_EXTENSIONS,
      createdAt: inst.createdAt,
      startedAt: inst.startedAt,
      expiresAt: inst.expiresAt,
      stoppedAt: inst.stoppedAt,
      durationSeconds: computeDurationSeconds(inst),
    }));

    res.status(200).json({
      totalAttempts,
      attemptsByChallenge,
      history,
      serverNow: new Date().toISOString(),
    });
  } catch (err) {
    console.error('[InstanceController] getMyInstanceHistory error:', err);
    res.status(500).json({ error: 'Failed to retrieve instance attempt history' });
  }
};
