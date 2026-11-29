import { Request, Response } from 'express';
import { InstanceStatus } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { dockerService } from '../services/docker.service';
import { challengeHostService } from '../services/challenge-host.service';
import { nodePlacementService } from '../services/node-placement.service';
import { config } from '../config';

const ACTIVE_STATUSES: InstanceStatus[] = [InstanceStatus.PROVISIONING, InstanceStatus.RUNNING];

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
    const instance = await prisma.instance.findFirst({
      where: {
        userId: req.user.id,
        status: { in: ACTIVE_STATUSES },
      },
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
            proxmoxNode: true,
            cpuCores: true,
            ramMB: true,
            diskGB: true,
            storagePool: true,
            connectionType: true,
            internalPort: true,
          },
        },
      },
    });

    if (!instance) {
      res.status(200).json({ instance: null });
      return;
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

    // Core-Backend pre-determines / resolves the optimal Proxmox node (pms1, pms2, pms3) for this user & challenge
    // Wrapped in try-catch so a DB schema mismatch (missing columns) or ChallengeHoste connectivity issue
    // never hard-crashes the whole /start endpoint before we even attempt provisioning.
    let placement: { recommendedNode: string; source: string; reason: string; nodes: any[] };
    try {
      placement = await nodePlacementService.resolveTargetNodeForChallenge(req.user.id, {
        runtimeType: challenge.runtimeType || 'PROXMOX_CT',
        proxmoxNode: challenge.proxmoxNode || 'AUTO',
        ramMB: challenge.ramMB || 1024,
        diskGB: challenge.diskGB || 8,
      });
    } catch (placementErr: any) {
      console.warn(
        `[InstanceController] Node placement service failed (${placementErr?.message}) — using challenge default node.`
      );
      // Graceful fallback: use whatever the challenge has configured
      const fallbackNode =
        challenge.proxmoxNode && challenge.proxmoxNode !== 'AUTO'
          ? challenge.proxmoxNode
          : 'pms1';
      placement = {
        recommendedNode: challenge.runtimeType === 'DOCKER' ? 'docker' : fallbackNode,
        source: 'FAILOVER',
        reason: `Placement service unavailable — using configured node: ${fallbackNode}`,
        nodes: [],
      };
    }

    console.log(
      `[InstanceController] Node placement for user ${req.user.username} -> ${placement.recommendedNode} (${placement.source}: ${placement.reason})`
    );

    const spawnResult = await challengeHostService.provision(req.user.id, req.user.username, {
      id: challenge.id,
      slug: challenge.slug,
      name: challenge.name,
      runtimeType: challenge.runtimeType || 'PROXMOX_CT',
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
    });

    const expiresAt = new Date(Date.now() + config.instanceTtlMinutes * 60 * 1000);
    const resolvedContainerId = spawnResult.containerId || null;

    // Build the full data payload (requires DB migration with Proxmox columns)
    const remoteIp =
      spawnResult.ipAddress ||
      (spawnResult.proxmoxNode ? `${spawnResult.proxmoxNode}.ctf.local` : '192.168.200.15');

    // Try the full Prisma write (needs new columns); if DB is not migrated yet fall back to base columns only
    let instance: any;
    try {
      instance = await prisma.instance.create({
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
          challenge: {
            select: {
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
            },
          },
        },
      });
    } catch (dbErr: any) {
      // If DB column is missing (not yet migrated), try without Proxmox-specific columns
      const isColumnMissing =
        dbErr?.message?.includes('column') ||
        dbErr?.code === 'P2022' ||
        dbErr?.code === 'P2009';
      if (!isColumnMissing) throw dbErr;

      console.warn(
        `[InstanceController] DB missing Proxmox columns (run prisma db push). Writing with base columns only. Error: ${dbErr?.message}`
      );
      instance = await prisma.instance.create({
        data: {
          userId: req.user.id,
          challengeId: challenge.id,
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
          challenge: {
            select: {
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
            },
          },
        },
      });
    }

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

    // Transition status to STOPPING while ChallengeHoste stops & purges Proxmox/Docker resources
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
      // Remove record so user can immediately relaunch cleanly without hitting unique constraints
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
