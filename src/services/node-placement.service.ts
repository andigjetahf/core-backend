import { InstanceStatus } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { challengeHostService, ProxmoxNodeTelemetry } from './challenge-host.service';

export interface NodeEvaluation {
  node: string;
  status: 'online' | 'offline';
  eligible: boolean;
  score: number;
  cpuPercent: number;
  maxCpu: number;
  ramUsedMB: number;
  ramTotalMB: number;
  freeRamMB: number;
  diskUsedGB: number;
  diskTotalGB: number;
  freeDiskGB: number;
  activeCtfInstances: number;
  activeGuests: number;
  preAssignedUsers: number;
  reason: string;
  telemetryLive: boolean;
  telemetryError?: string | null;
}

export interface UserPlacementDecision {
  recommendedNode: string;
  preferredNode: string;
  source: 'USER_PINNED' | 'CHALLENGE_CONFIG' | 'SMART_SCHEDULER' | 'FAILOVER' | 'DOCKER';
  reason: string;
  nodes: NodeEvaluation[];
}

export const PROXMOX_NODE_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/;
const CONTROL_PLANE_NODE = (process.env.PROXMOX_CONTROL_PLANE_NODE || 'pms2').trim();

export function isValidProxmoxNodeName(node: string): boolean {
  return PROXMOX_NODE_NAME_REGEX.test(node.trim());
}

const FALLBACK_METRICS: ProxmoxNodeTelemetry[] = [
  {
    node: 'pms1',
    status: 'online',
    cpuPercent: 10,
    maxCpu: 4,
    ramUsedMB: 2048,
    ramTotalMB: 16384,
    freeRamMB: 14336,
    diskUsedGB: 30,
    diskTotalGB: 200,
    freeDiskGB: 170,
    activeGuests: 0,
    uptime: 0,
  },
  {
    node: 'pms2',
    status: 'online',
    cpuPercent: 15,
    maxCpu: 4,
    ramUsedMB: 4096,
    ramTotalMB: 16384,
    freeRamMB: 12288,
    diskUsedGB: 40,
    diskTotalGB: 200,
    freeDiskGB: 160,
    activeGuests: 5,
    uptime: 0,
  },
  {
    node: 'pms3',
    status: 'online',
    cpuPercent: 5,
    maxCpu: 4,
    ramUsedMB: 2048,
    ramTotalMB: 16384,
    freeRamMB: 14336,
    diskUsedGB: 25,
    diskTotalGB: 200,
    freeDiskGB: 175,
    activeGuests: 1,
    uptime: 0,
  },
];

export class NodePlacementService {
  /**
   * Scores every live node reported by Proxmox `/nodes` (and only falls back to static defaults when
   * CT 131 telemetry is unreachable) using RAM/CPU/disk headroom, active CTF instances, and pre-assignments.
   */
  async getClusterEvaluation(requiredRamMB = 1024, requiredDiskGB = 8): Promise<NodeEvaluation[]> {
    let telemetryLive = true;
    let telemetryError: string | null = null;

    const [liveMetrics, activeInstances, assignedUsers] = await Promise.all([
      challengeHostService.getNodeMetrics().catch((err: any) => {
        telemetryLive = false;
        telemetryError = err?.message || 'ChallengeHoste / Proxmox API unreachable';
        console.warn(`[NodePlacementService] Live telemetry unavailable: ${telemetryError}`);
        return FALLBACK_METRICS;
      }),
      prisma.instance.findMany({
        where: {
          status: { in: [InstanceStatus.PROVISIONING, InstanceStatus.RUNNING] },
          proxmoxNode: { not: null },
        },
        select: { proxmoxNode: true },
      }),
      prisma.user.findMany({
        where: { assignedNode: { not: null } },
        select: { assignedNode: true },
      }),
    ]);

    if (liveMetrics.length === 0) {
      telemetryLive = false;
      telemetryError = telemetryError || 'ChallengeHoste returned 0 Proxmox nodes';
    }

    const ctfCountMap = new Map<string, number>();
    for (const row of activeInstances) {
      if (row.proxmoxNode) {
        ctfCountMap.set(row.proxmoxNode, (ctfCountMap.get(row.proxmoxNode) || 0) + 1);
      }
    }

    const userCountMap = new Map<string, number>();
    for (const row of assignedUsers) {
      if (row.assignedNode) {
        userCountMap.set(row.assignedNode, (userCountMap.get(row.assignedNode) || 0) + 1);
      }
    }

    const metricsMap = new Map<string, ProxmoxNodeTelemetry>();
    for (const m of liveMetrics) {
      if (m.node) {
        metricsMap.set(m.node, m);
      }
    }

    // Only use static fallback nodes when Proxmox cluster telemetry itself is unreachable
    if (metricsMap.size === 0) {
      for (const fb of FALLBACK_METRICS) {
        metricsMap.set(fb.node, { ...fb });
      }
    }

    const evaluations: NodeEvaluation[] = [];

    for (const [nodeName, m] of metricsMap.entries()) {
      const isOnline = m.status === 'online';
      const activeCtfInstances = ctfCountMap.get(nodeName) || 0;
      const preAssignedUsers = userCountMap.get(nodeName) || 0;

      if (!isOnline) {
        evaluations.push({
          node: nodeName,
          status: 'offline',
          eligible: false,
          score: 0,
          cpuPercent: m.cpuPercent,
          maxCpu: m.maxCpu,
          ramUsedMB: m.ramUsedMB,
          ramTotalMB: m.ramTotalMB,
          freeRamMB: m.freeRamMB,
          diskUsedGB: m.diskUsedGB,
          diskTotalGB: m.diskTotalGB,
          freeDiskGB: m.freeDiskGB,
          activeCtfInstances,
          activeGuests: m.activeGuests,
          preAssignedUsers,
          reason: `Nyja ${nodeName} është OFFLINE`,
          telemetryLive,
          telemetryError,
        });
        continue;
      }

      const ramSufficient = m.freeRamMB >= requiredRamMB;
      const diskSufficient = m.freeDiskGB >= requiredDiskGB;
      const eligible = ramSufficient;

      const ramRatio = m.ramTotalMB > 0 ? m.freeRamMB / m.ramTotalMB : 0.5;
      const cpuFreeRatio = Math.max(0, 1 - m.cpuPercent / 100);
      const diskRatio = m.diskTotalGB > 0 ? m.freeDiskGB / m.diskTotalGB : 0.5;

      let score = ramRatio * 45 + cpuFreeRatio * 35 + diskRatio * 20;

      // Distribute student labs and pre-assigned users fairly across nodes
      score -= activeCtfInstances * 8;
      score -= preAssignedUsers * 2;

      // Slight headroom offset for control-plane node hosting CyberRange services (default: pms2)
      if (CONTROL_PLANE_NODE && nodeName === CONTROL_PLANE_NODE) {
        score -= 10;
      }

      if (!ramSufficient) {
        score = Math.min(score, 10);
      } else if (!diskSufficient) {
        score -= 15;
      }

      const clampedScore = Math.max(1, Math.min(100, Math.round(score)));
      const freeRamGB = (m.freeRamMB / 1024).toFixed(1);

      evaluations.push({
        node: nodeName,
        status: 'online',
        eligible,
        score: clampedScore,
        cpuPercent: m.cpuPercent,
        maxCpu: m.maxCpu,
        ramUsedMB: m.ramUsedMB,
        ramTotalMB: m.ramTotalMB,
        freeRamMB: m.freeRamMB,
        diskUsedGB: m.diskUsedGB,
        diskTotalGB: m.diskTotalGB,
        freeDiskGB: m.freeDiskGB,
        activeCtfInstances,
        activeGuests: m.activeGuests,
        preAssignedUsers,
        reason: ramSufficient
          ? `${nodeName}: CPU ${m.cpuPercent}%, RAM i lirë ${freeRamGB} GB, ${activeCtfInstances} lab aktive`
          : `${nodeName}: RAM i pamjaftueshëm (${freeRamGB} GB i lirë < ${requiredRamMB} MB kërkuar)`,
        telemetryLive,
        telemetryError,
      });
    }

    return evaluations.sort((a, b) => b.score - a.score);
  }

  /**
   * Pre-determines the optimal Proxmox node (pms1, pms2, or pms3) for a user and saves it in DB.
   */
  async evaluateAndAssignUserNode(
    userId: string,
    requiredRamMB = 1024,
    requiredDiskGB = 8
  ): Promise<UserPlacementDecision> {
    const [user, nodes] = await Promise.all([
      prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, preferredNode: true, assignedNode: true },
      }),
      this.getClusterEvaluation(requiredRamMB, requiredDiskGB),
    ]);

    const preferredNode = user?.preferredNode || 'AUTO';
    const onlineNodes = nodes.filter((n) => n.status === 'online');

    // If Admin explicitly pinned user to a healthy node
    if (preferredNode !== 'AUTO') {
      const pinned = onlineNodes.find((n) => n.node === preferredNode);
      if (pinned) {
        if (user && user.assignedNode !== pinned.node) {
          await prisma.user.update({
            where: { id: userId },
            data: { assignedNode: pinned.node },
          });
        }
        return {
          recommendedNode: pinned.node,
          preferredNode,
          source: 'USER_PINNED',
          reason: `Nyja ${pinned.node} është parapërcaktuar manualisht për këtë përdorues (${pinned.reason})`,
          nodes,
        };
      }
    }

    // Dynamic best node selection
    const best =
      nodes.find((n) => n.status === 'online' && n.eligible) ||
      onlineNodes[0] ||
      nodes[0] || {
        node: 'pms1',
        reason: 'Nyja bazë pms1',
      };

    if (user && user.assignedNode !== best.node) {
      await prisma.user.update({
        where: { id: userId },
        data: { assignedNode: best.node },
      });
    }

    return {
      recommendedNode: best.node,
      preferredNode,
      source: 'SMART_SCHEDULER',
      reason: `Nyja më e mirë e parapërcaktuar: ${best.node} (${best.reason})`,
      nodes,
    };
  }

  /**
   * Resolves the exact Proxmox target node when launching an instance for a user + challenge.
   */
  async resolveTargetNodeForChallenge(
    userId: string,
    challenge: {
      runtimeType: string;
      proxmoxNode: string;
      ramMB: number;
      diskGB: number;
    }
  ): Promise<UserPlacementDecision> {
    if (challenge.runtimeType === 'DOCKER') {
      return {
        recommendedNode: 'docker',
        preferredNode: 'DOCKER',
        source: 'DOCKER',
        reason: 'Sfida përdor Docker runtime lokal në ChallengeHoste (192.168.200.15)',
        nodes: [],
      };
    }

    const userPlacement = await this.evaluateAndAssignUserNode(
      userId,
      challenge.ramMB || 1024,
      challenge.diskGB || 8
    );

    const requestedNode = challenge.proxmoxNode || 'AUTO';

    // If challenge specifies AUTO placement -> use the user's pre-determined optimal node!
    if (requestedNode === 'AUTO') {
      return userPlacement;
    }

    // If challenge targets a specific node (e.g. pms1/pms2/pms3), verify it's online
    const targetEval = userPlacement.nodes.find((n) => n.node === requestedNode);
    if (targetEval && targetEval.status === 'online') {
      return {
        recommendedNode: requestedNode,
        preferredNode: userPlacement.preferredNode,
        source: 'CHALLENGE_CONFIG',
        reason: `Sfida është konfiguruar në ${requestedNode} (${targetEval.reason})`,
        nodes: userPlacement.nodes,
      };
    }

    // Automatic failover if configured challenge node is offline
    return {
      recommendedNode: userPlacement.recommendedNode,
      preferredNode: userPlacement.preferredNode,
      source: 'FAILOVER',
      reason: `Nyja e sfidës (${requestedNode}) është offline — kalim automatik tek nyja më e mirë: ${userPlacement.recommendedNode}`,
      nodes: userPlacement.nodes,
    };
  }

  /**
   * Re-evaluates and updates pre-determined assignedNode across all users in PostgreSQL.
   */
  async rebalanceAllUsers(): Promise<{ updatedCount: number; evaluations: NodeEvaluation[] }> {
    const [users, evaluations] = await Promise.all([
      prisma.user.findMany({ select: { id: true, preferredNode: true, assignedNode: true } }),
      this.getClusterEvaluation(1024, 8),
    ]);

    const onlineEligible = evaluations.filter((n) => n.status === 'online' && n.eligible);
    const pool = onlineEligible.length > 0 ? onlineEligible : evaluations.filter((n) => n.status === 'online');
    if (pool.length === 0) {
      return { updatedCount: 0, evaluations };
    }

    // Distribute AUTO users proportionally according to live node health scores
    const loadTracker = new Map<string, number>();
    for (const n of pool) {
      loadTracker.set(n.node, n.activeCtfInstances);
    }

    let updatedCount = 0;

    for (const user of users) {
      let targetNode: string;
      if (user.preferredNode !== 'AUTO' && pool.some((p) => p.node === user.preferredNode)) {
        targetNode = user.preferredNode;
      } else {
        // Pick candidate with highest (score - assignedHere * 4) so multiple AUTO users spread cleanly
        let bestCandidate = pool[0];
        let bestAdjusted = -Infinity;
        for (const cand of pool) {
          const count = loadTracker.get(cand.node) || 0;
          const adj = cand.score - count * 5;
          if (adj > bestAdjusted) {
            bestAdjusted = adj;
            bestCandidate = cand;
          }
        }
        targetNode = bestCandidate.node;
        loadTracker.set(targetNode, (loadTracker.get(targetNode) || 0) + 1);
      }

      if (user.assignedNode !== targetNode) {
        await prisma.user.update({
          where: { id: user.id },
          data: { assignedNode: targetNode },
        });
        updatedCount++;
      }
    }

    return { updatedCount, evaluations };
  }
}

export const nodePlacementService = new NodePlacementService();
