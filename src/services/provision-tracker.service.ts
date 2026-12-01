import { InstanceStatus } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { config } from '../config';
import { challengeHostService } from './challenge-host.service';

const JOB_URL_PREFIX = 'provisioning://';
const POLL_INTERVAL_MS = 5000;
const INSTANCE_CHALLENGE_SELECT = {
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

const MAX_TRACK_DURATION_MS = 65 * 60 * 1000;

function extractJobId(hostUrl?: string | null): string | null {
  if (!hostUrl || !hostUrl.startsWith(JOB_URL_PREFIX)) return null;
  const id = hostUrl.slice(JOB_URL_PREFIX.length).trim();
  return id || null;
}

function buildUrlFromIp(connectionType: string | undefined, ip: string | null, port: number): {
  hostUrl: string;
  connectionUrl: string;
} {
  const mode = (connectionType || 'HTTP').toUpperCase();
  const host = ip || '192.168.200.15';
  if (mode === 'SSH') {
    return {
      hostUrl: `ssh://${host}:${port || 22}`,
      connectionUrl: port && port !== 22 ? `ssh student@${host} -p ${port}` : `ssh student@${host}`,
    };
  }
  if (mode === 'TCP') {
    return {
      hostUrl: `tcp://${host}:${port}`,
      connectionUrl: `nc ${host} ${port}`,
    };
  }
  return {
    hostUrl: `http://${host}:${port}`,
    connectionUrl: `http://${host}:${port}`,
  };
}

class ProvisionTrackerService {
  private activeTimers = new Map<string, NodeJS.Timeout>();
  private startedAtMap = new Map<string, number>();

  startTracking(instanceId: string, jobId: string): void {
    if (this.activeTimers.has(instanceId)) return;

    this.startedAtMap.set(instanceId, Date.now());
    const timer = setInterval(() => {
      this.tick(instanceId, jobId).catch((err) =>
        console.warn(`[ProvisionTracker] Poll error for instance ${instanceId}:`, err?.message)
      );
    }, POLL_INTERVAL_MS);

    this.activeTimers.set(instanceId, timer);
  }

  stopTracking(instanceId: string): void {
    const timer = this.activeTimers.get(instanceId);
    if (timer) {
      clearInterval(timer);
      this.activeTimers.delete(instanceId);
    }
    this.startedAtMap.delete(instanceId);
  }

  private async tick(instanceId: string, jobId: string): Promise<void> {
    const instance = await prisma.instance.findUnique({
      where: { id: instanceId },
      include: {
        challenge: {
          select: { connectionType: true, internalPort: true },
        },
      },
    });

    if (!instance || instance.status !== InstanceStatus.PROVISIONING) {
      this.stopTracking(instanceId);
      return;
    }

    const startedAt = this.startedAtMap.get(instanceId) || instance.createdAt.getTime();
    if (Date.now() - startedAt > MAX_TRACK_DURATION_MS) {
      this.stopTracking(instanceId);
      await prisma.instance
        .update({
          where: { id: instanceId },
          data: {
            status: InstanceStatus.FAILED,
            stoppedAt: new Date(),
            vmid: null,
            containerId: null,
            connectionUrl: 'Provisioning timed out after 65 minutes on Proxmox',
          },
        })
        .catch(() => null);
      return;
    }

    await this.reconcileInstance(instance, jobId);
  }

  /**
   * Synchronize a PROVISIONING instance with ChallengeHoste job queue (or Proxmox direct state if ChallengeHoste restarted).
   */
  async reconcileInstance(instance: any, explicitJobId?: string | null): Promise<any> {
    if (!instance || instance.status !== InstanceStatus.PROVISIONING) {
      return instance;
    }

    const jobId = explicitJobId || extractJobId(instance.hostUrl);

    if (jobId) {
      const job = await challengeHostService.getProvisionJobStatus(jobId).catch(() => null);
      if (job) {
        if (job.status === 'PROVISIONING') {
          if (!this.activeTimers.has(instance.id)) {
            this.startTracking(instance.id, jobId);
          }
          if (job.stage && job.stage !== instance.connectionUrl) {
            return prisma.instance
              .update({
                where: { id: instance.id },
                data: {
                  connectionUrl: job.stage,
                  proxmoxNode: job.proxmoxNode || instance.proxmoxNode,
                },
                include: { challenge: { select: INSTANCE_CHALLENGE_SELECT } },
              })
              .catch(() => instance);
          }
          return instance;
        }

        if (job.status === 'COMPLETED' && job.result) {
          this.stopTracking(instance.id);
          const r = job.result;
          const freshExpiresAt = new Date(Date.now() + config.instanceTtlMinutes * 60 * 1000);
          console.log(
            `[ProvisionTracker] Instance ${instance.id} ready! VMID=${r.vmid}, Node=${r.proxmoxNode}, IP=${r.ipAddress}, HA=${r.haEnabled}`
          );
          return prisma.instance.update({
            where: { id: instance.id },
            data: {
              status: InstanceStatus.RUNNING,
              vmid: r.vmid ?? instance.vmid,
              proxmoxNode: r.proxmoxNode ?? instance.proxmoxNode,
              ipAddress: r.ipAddress ?? undefined,
              hostUrl: r.hostUrl,
              connectionUrl: r.connectionUrl ?? r.hostUrl,
              remoteNodeIp:
                r.ipAddress || (r.proxmoxNode ? `${r.proxmoxNode}.ctf.local` : '192.168.200.15'),
              internalPort: r.internalPort || instance.internalPort,
              expiresAt: freshExpiresAt,
            },
            include: { challenge: { select: INSTANCE_CHALLENGE_SELECT } },
          });
        }

        if (job.status === 'FAILED' || job.status === 'CANCELLED') {
          this.stopTracking(instance.id);
          const errorReason = job.error || 'Provisioning cancelled or failed on Proxmox';
          console.warn(`[ProvisionTracker] Instance ${instance.id} failed: ${errorReason}`);
          return prisma.instance.update({
            where: { id: instance.id },
            data: {
              status: InstanceStatus.FAILED,
              stoppedAt: new Date(),
              vmid: null,
              containerId: null,
              connectionUrl: errorReason.slice(0, 250),
            },
            include: { challenge: { select: INSTANCE_CHALLENGE_SELECT } },
          });
        }
      }
    }

    // Fallback reconciliation if ChallengeHoste restarted while a slow clone was already running on Proxmox
    if (instance.vmid) {
      const guest = await challengeHostService.getGuestStatus(instance.vmid);
      if (guest && guest.exists && !guest.locked) {
        // Clone finished in Proxmox while tracker was restarted — ensure Started + HA + IP!
        const started = await challengeHostService.ensureGuestStartedAndHa(instance.vmid);
        if (started && started.success) {
          this.stopTracking(instance.id);
          const port = instance.internalPort || instance.challenge?.internalPort || 3000;
          const urls = buildUrlFromIp(
            instance.challenge?.connectionType,
            started.ipAddress || null,
            port
          );
          const freshExpiresAt = new Date(Date.now() + config.instanceTtlMinutes * 60 * 1000);
          return prisma.instance.update({
            where: { id: instance.id },
            data: {
              status: InstanceStatus.RUNNING,
              proxmoxNode: started.node || instance.proxmoxNode,
              ipAddress: started.ipAddress ?? undefined,
              hostUrl: urls.hostUrl,
              connectionUrl: urls.connectionUrl,
              remoteNodeIp: started.ipAddress || `${started.node}.ctf.local`,
              expiresAt: freshExpiresAt,
            },
            include: { challenge: { select: INSTANCE_CHALLENGE_SELECT } },
          });
        }
      }
    }

    return instance;
  }

  /**
   * Called once when Core-Backend starts to resume tracking any PROVISIONING instances left in DB.
   */
  async resumePendingInstances(): Promise<void> {
    try {
      const pending = await prisma.instance.findMany({
        where: { status: InstanceStatus.PROVISIONING },
        include: {
          challenge: {
            select: { connectionType: true, internalPort: true },
          },
        },
      });
      if (pending.length === 0) return;

      console.log(`[ProvisionTracker] Resuming ${pending.length} pending PROVISIONING instance(s)...`);
      for (const inst of pending) {
        const jobId = extractJobId(inst.hostUrl);
        if (jobId) {
          this.startTracking(inst.id, jobId);
        }
        await this.reconcileInstance(inst, jobId).catch(() => null);
      }
    } catch (err: any) {
      console.warn('[ProvisionTracker] Failed to resume pending instances:', err?.message);
    }
  }
}

export const provisionTracker = new ProvisionTrackerService();
