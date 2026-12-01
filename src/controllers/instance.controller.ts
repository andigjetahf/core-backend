import { Request, Response } from 'express';
import { InstanceStatus } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { dockerService } from '../services/docker.service';
import { challengeHostService } from '../services/challenge-host.service';
import { nodePlacementService } from '../services/node-placement.service';
import { provisionTracker } from '../services/provision-tracker.service';
import { config } from '../config';

const ACTIVE_STATUSES: InstanceStatus[] = [InstanceStatus.PROVISIONING, InstanceStatus.RUNNING];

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
};

export const getPlacementRecommendation = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  try {
    const decision = await nodePlacementService.evaluateAndAssignUserNode(req.user.id);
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
      stats = await dockerService.getContainerStats(instance.containerId);
    }

    res.status(200).json({ instance, stats });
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

    const challenge = await prisma.challenge.findUnique({
      where: { id: challengeId },
    });

    if (!challenge) {
      res.status(404).json({ error: 'Challenge not found' });
      return;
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
      const provisionalExpiresAt = new Date(Date.now() + 90 * 60 * 1000);

      const instance = await prisma.instance.create({
        data: {
          userId: req.user.id,
          challengeId: challenge.id,
          vmid: init.vmid,
          proxmoxNode: init.proxmoxNode,
          connectionUrl: init.stage,
          containerId: init.containerId,
          containerName: init.containerName,
          subdomain: init.subdomain,
          hostUrl: `provisioning://${init.jobId}`,
          remoteNodeIp: `${init.proxmoxNode}.ctf.local`,
          internalPort: init.internalPort || challenge.internalPort,
          status: InstanceStatus.PROVISIONING,
          expiresAt: provisionalExpiresAt,
        },
        include: {
          challenge: { select: CHALLENGE_SELECT },
        },
      });

      provisionTracker.startTracking(instance.id, init.jobId);
      res.status(202).json({ instance, placement });
      return;
    }

    // =========================================================================
    // PATH B: FAST SYNCHRONOUS DOCKER PROVISIONING
    // =========================================================================
    const spawnResult = await challengeHostService.provision(req.user.id, req.user.username, spec);
    const expiresAt = new Date(Date.now() + config.instanceTtlMinutes * 60 * 1000);
    const resolvedContainerId = spawnResult.containerId || null;
    const remoteIp = spawnResult.ipAddress || '192.168.200.15';

    const instance = await prisma.instance.create({
      data: {
        userId: req.user.id,
        challengeId: challenge.id,
        vmid: spawnResult.vmid ?? undefined,
        proxmoxNode: spawnResult.proxmoxNode ?? undefined,
        ipAddress: spawnResult.ipAddress ?? undefined,
        connectionUrl: spawnResult.connectionUrl ?? spawnResult.hostUrl,
        containerId: resolvedContainerId ?? undefined,
        containerName: spawnResult.containerName,
        subdomain: spawnResult.subdomain,
        hostUrl: spawnResult.hostUrl,
        remoteNodeIp: remoteIp,
        internalPort: spawnResult.internalPort || challenge.internalPort,
        status: InstanceStatus.RUNNING,
        expiresAt,
      },
      include: {
        challenge: { select: CHALLENGE_SELECT },
      },
    });

    res.status(201).json({ instance, placement });
  } catch (err: any) {
    console.error('[InstanceController] startMyInstance error:', err);
    res.status(500).json({ error: 'Failed to start instance', details: err?.message });
  }
};

export const stopMyInstance = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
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

    provisionTracker.stopTracking(instance.id);
    if (instance.hostUrl.startsWith('provisioning://')) {
      const jobId = instance.hostUrl.slice('provisioning://'.length);
      await challengeHostService.cancelProvisionJob(jobId);
    }

    await prisma.instance.update({
      where: { id: instance.id },
      data: { status: InstanceStatus.STOPPING },
    });

    try {
      await challengeHostService.deprovision({
        vmid: instance.vmid,
        proxmoxNode: instance.proxmoxNode,
        runtimeType: instance.challenge?.runtimeType,
        containerId: instance.containerId,
        containerName: instance.containerName,
      });
    } finally {
      await prisma.instance
        .delete({
          where: { id: instance.id },
        })
        .catch(() => null);
    }

    res.status(200).json({ success: true, message: 'Instance stopped and purged from disk' });
  } catch (err) {
    console.error('[InstanceController] stopMyInstance error:', err);
    res.status(500).json({ error: 'Failed to stop instance' });
  }
};

export const extendMyInstance = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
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

    const originalTtlMs = config.instanceTtlMinutes * 60 * 1000;
    const maxExpiresAt = new Date(instance.createdAt.getTime() + originalTtlMs * 2);
    const extensionMs = 30 * 60 * 1000;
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

    const updated = await prisma.instance.update({
      where: { id: instance.id },
      data: { expiresAt: newExpiresAt },
    });

    res.status(200).json({ instance: updated });
  } catch (err) {
    console.error('[InstanceController] extendMyInstance error:', err);
    res.status(500).json({ error: 'Failed to extend instance' });
  }
};
