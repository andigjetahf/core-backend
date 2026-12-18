import { InstanceStatus } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { config } from '../config';
import { challengeHostService } from './challenge-host.service';
import { labProxyService } from './lab-proxy.service';
import { probePublicLabEndpoint, waitForBackendTargetReady } from './readiness.service';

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
  links: true,
};

const MAX_TRACK_DURATION_MS = 65 * 60 * 1000;

interface FinalizationTarget {
  vmid?: number | null;
  proxmoxNode?: string | null;
  ipAddress?: string | null;
  hostUrl: string;
  connectionUrl: string;
  internalPort: number;
  connectionType?: string;
  runtimeType?: string;
  containerId?: string | null;
  containerName?: string | null;
  haEnabled?: boolean;
}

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
  private verifyingInstances = new Map<string, Promise<void>>();
  private cancelledInstances = new Set<string>();

  startTracking(instanceId: string, jobId: string): void {
    this.cancelledInstances.delete(instanceId);
    if (this.activeTimers.has(instanceId)) return;

    this.startedAtMap.set(instanceId, Date.now());
    const timer = setInterval(() => {
      this.tick(instanceId, jobId).catch((err) =>
        console.warn(`[ProvisionTracker] Poll error for instance ${instanceId}:`, err?.message)
      );
    }, POLL_INTERVAL_MS);

    this.activeTimers.set(instanceId, timer);
  }

  private clearTimer(instanceId: string): void {
    const timer = this.activeTimers.get(instanceId);
    if (timer) {
      clearInterval(timer);
      this.activeTimers.delete(instanceId);
    }
    this.startedAtMap.delete(instanceId);
  }

  stopTracking(instanceId: string): void {
    this.cancelledInstances.add(instanceId);
    this.clearTimer(instanceId);
  }

  private async isVerificationCancelled(instanceId: string): Promise<boolean> {
    if (this.cancelledInstances.has(instanceId)) return true;
    const row = await prisma.instance
      .findUnique({
        where: { id: instanceId },
        select: { status: true },
      })
      .catch(() => null);
    return !row || row.status !== InstanceStatus.PROVISIONING;
  }

  private async updateProvisionStage(instanceId: string, stageMsg: string): Promise<void> {
    if (await this.isVerificationCancelled(instanceId)) return;
    await prisma.instance
      .update({
        where: { id: instanceId },
        data: { connectionUrl: stageMsg },
      })
      .catch(() => null);
  }

  private async beginStep6Verification(
    instance: any,
    target: FinalizationTarget
  ): Promise<any> {
    if (this.verifyingInstances.has(instance.id) || this.cancelledInstances.has(instance.id)) {
      return instance;
    }

    let releaseLock!: () => void;
    const lockPromise = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    this.verifyingInstances.set(instance.id, lockPromise);

    try {
      const connType = (target.connectionType || instance.challenge?.connectionType || 'HTTP').toUpperCase();
      const targetPort =
        target.internalPort || instance.internalPort || instance.challenge?.internalPort || 3000;
      const targetIp = target.ipAddress || null;
      const isHttpWithProxy = connType === 'HTTP' && config.labProxy.enabled;

      let username: string | undefined = instance.user?.username;
      if (!username) {
        const userRow = await prisma.user
          .findUnique({
            where: { id: instance.userId },
            select: { username: true },
          })
          .catch(() => null);
        username = userRow?.username;
      }

      const publicUrl =
        isHttpWithProxy && username ? labProxyService.buildPublicLabUrl(username) : null;

      const initialStage = publicUrl
        ? `6/6 Online për pak — po publikohet në ${publicUrl} dhe po verifikohet gatishmëria...`
        : targetIp
        ? `6/6 Online për pak — po verifikohet gatishmëria e laboratorit (${targetIp}:${targetPort})...`
        : `6/6 Online për pak — po finalizohet publikimi për përdoruesin...`;

      // Persist Step 6 stage & discovered IP while keeping status=PROVISIONING so UI stays on Step 6
      const updated = await prisma.instance
        .update({
          where: { id: instance.id },
          data: {
            vmid: target.vmid ?? instance.vmid,
            proxmoxNode: target.proxmoxNode ?? instance.proxmoxNode,
            ipAddress: targetIp ?? undefined,
            remoteNodeIp:
              targetIp ||
              ((target.proxmoxNode ?? instance.proxmoxNode)
                ? `${target.proxmoxNode ?? instance.proxmoxNode}.ctf.local`
                : '192.168.200.15'),
            internalPort: targetPort,
            connectionUrl: initialStage,
          },
          include: { challenge: { select: INSTANCE_CHALLENGE_SELECT } },
        })
        .catch(() => instance);

      void (async () => {
        try {
          const shouldCancel = () => this.cancelledInstances.has(instance.id);

          // Step 6A: Verify Core-Backend (CT 118) can reach the guest IP:Port directly
          if (targetIp) {
            const directReady = await waitForBackendTargetReady({
              host: targetIp,
              port: targetPort,
              connectionType: connType,
              timeoutMs: config.provisionReadinessTimeoutMs,
              intervalMs: 2000,
              shouldCancel,
            });
            if (!directReady && !shouldCancel()) {
              console.warn(
                `[ProvisionTracker] Step 6 direct check timed out for ${targetIp}:${targetPort} (continuing).`
              );
            }
          }

          if (await this.isVerificationCancelled(instance.id)) return;

          // Step 6B: Verify public LabProxy URL end-to-end when HTTP proxy is enabled
          if (publicUrl && username) {
            await this.updateProvisionStage(
              instance.id,
              `6/6 Online për pak — po verifikohet lidhja publike (${publicUrl})...`
            );

            const proxyMapped = await labProxyService
              .verifyProvisioningProxyMapping(username)
              .catch(() => false);

            const publicProbe = await probePublicLabEndpoint({
              publicUrl,
              probeToken: labProxyService.getReadinessProbeToken(),
              attempts: 5,
              intervalMs: 2000,
              shouldCancel,
            });

            if (!publicProbe.verified) {
              if (config.labProxy.strictPublicCheck) {
                const failReason = `Verifikimi publik në ${publicUrl} dështoi (${publicProbe.error || 'HTTP ' + publicProbe.statusCode})`;
                console.warn(`[ProvisionTracker] ${failReason}`);
                this.clearTimer(instance.id);
                await challengeHostService
                  .deprovision({
                    vmid: target.vmid ?? instance.vmid,
                    proxmoxNode: target.proxmoxNode ?? instance.proxmoxNode,
                    runtimeType: target.runtimeType ?? instance.challenge?.runtimeType,
                    containerId: target.containerId ?? instance.containerId,
                    containerName: target.containerName ?? instance.containerName,
                  })
                  .catch(() => null);
                await prisma.instance
                  .update({
                    where: { id: instance.id },
                    data: {
                      status: InstanceStatus.FAILED,
                      stoppedAt: new Date(),
                      stopReason: 'PROVISION_FAILED',
                      lastVmid: target.vmid ?? instance.vmid ?? instance.lastVmid ?? null,
                      vmid: null,
                      containerId: null,
                      connectionUrl: failReason.slice(0, 250),
                    },
                  })
                  .catch(() => null);
                labProxyService.invalidateCache();
                return;
              }

              console.warn(
                `[ProvisionTracker] Public hairpin probe to ${publicUrl} returned (${publicProbe.error || 'HTTP ' + publicProbe.statusCode}); LabProxy DB mapping=${proxyMapped}, direct target checked.`
              );
            } else {
              console.log(
                `[ProvisionTracker] Step 6 verified public endpoint ${publicUrl} (HTTP ${publicProbe.statusCode}).`
              );
            }
          }

          if (await this.isVerificationCancelled(instance.id)) return;

          // Step 6C: Promote instance to RUNNING with exact startedAt and full fresh TTL
          this.clearTimer(instance.id);
          const readyAt = new Date();
          const freshExpiresAt = new Date(readyAt.getTime() + config.instanceTtlMinutes * 60 * 1000);
          console.log(
            `[ProvisionTracker] Instance ${instance.id} is ONLINE & READY! VMID=${target.vmid ?? instance.vmid}, Node=${target.proxmoxNode ?? instance.proxmoxNode}, IP=${targetIp}, HA=${target.haEnabled ?? 'unknown'}`
          );

          await prisma.instance.update({
            where: { id: instance.id },
            data: {
              status: InstanceStatus.RUNNING,
              startedAt: readyAt,
              vmid: target.vmid ?? instance.vmid,
              lastVmid: target.vmid ?? instance.vmid ?? instance.lastVmid ?? null,
              proxmoxNode: target.proxmoxNode ?? instance.proxmoxNode,
              ipAddress: targetIp ?? undefined,
              hostUrl: target.hostUrl,
              connectionUrl: target.connectionUrl,
              remoteNodeIp:
                targetIp ||
                ((target.proxmoxNode ?? instance.proxmoxNode)
                  ? `${target.proxmoxNode ?? instance.proxmoxNode}.ctf.local`
                  : '192.168.200.15'),
              internalPort: targetPort,
              expiresAt: freshExpiresAt,
            },
          });
          labProxyService.invalidateCache();
        } catch (err: any) {
          console.error(
            `[ProvisionTracker] Step 6 verification error for instance ${instance.id}:`,
            err?.message || err
          );
        } finally {
          this.verifyingInstances.delete(instance.id);
          releaseLock();
        }
      })();

      return updated;
    } catch (err) {
      this.verifyingInstances.delete(instance.id);
      releaseLock();
      throw err;
    }
  }

  private async tick(instanceId: string, jobId: string): Promise<void> {
    const instance = await prisma.instance.findUnique({
      where: { id: instanceId },
      include: {
        user: { select: { username: true } },
        challenge: {
          select: { connectionType: true, internalPort: true, runtimeType: true },
        },
      },
    });

    if (!instance || instance.status !== InstanceStatus.PROVISIONING) {
      this.clearTimer(instanceId);
      return;
    }

    if (this.verifyingInstances.has(instanceId)) {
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
            stopReason: 'PROVISION_TIMEOUT',
            lastVmid: instance.vmid ?? instance.lastVmid ?? null,
            vmid: null,
            containerId: null,
            connectionUrl: 'Provisioning timed out after 65 minutes on Proxmox',
          },
        })
        .catch(() => null);
      labProxyService.invalidateCache();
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

    if (this.verifyingInstances.has(instance.id)) {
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
          const r = job.result;
          return this.beginStep6Verification(instance, {
            vmid: r.vmid ?? instance.vmid,
            proxmoxNode: r.proxmoxNode ?? instance.proxmoxNode,
            ipAddress: r.ipAddress ?? null,
            hostUrl: r.hostUrl,
            connectionUrl: r.connectionUrl ?? r.hostUrl,
            internalPort: r.internalPort || instance.internalPort,
            connectionType: instance.challenge?.connectionType,
            runtimeType: r.runtimeType || instance.challenge?.runtimeType,
            containerId: r.containerId ?? instance.containerId,
            containerName: r.containerName ?? instance.containerName,
            haEnabled: r.haEnabled,
          });
        }

        if (job.status === 'FAILED' || job.status === 'CANCELLED') {
          this.stopTracking(instance.id);
          const isCancelled = job.status === 'CANCELLED';
          const errorReason = job.error || 'Provisioning cancelled or failed on Proxmox';
          console.warn(`[ProvisionTracker] Instance ${instance.id} ${job.status.toLowerCase()}: ${errorReason}`);
          const cancelledInst = await prisma.instance.update({
            where: { id: instance.id },
            data: {
              status: isCancelled ? InstanceStatus.STOPPED : InstanceStatus.FAILED,
              stoppedAt: new Date(),
              stopReason: isCancelled ? 'USER_CANCELLED' : 'PROVISION_FAILED',
              lastVmid: instance.vmid ?? instance.lastVmid ?? null,
              vmid: null,
              containerId: null,
              connectionUrl: errorReason.slice(0, 250),
            },
            include: { challenge: { select: INSTANCE_CHALLENGE_SELECT } },
          });
          labProxyService.invalidateCache();
          return cancelledInst;
        }
      }
    }

    // Fallback reconciliation if ChallengeHoste restarted while a slow clone was already running on Proxmox
    if (instance.vmid) {
      const guest = await challengeHostService.getGuestStatus(instance.vmid);
      if (guest && guest.exists && !guest.locked) {
        // Clone finished in Proxmox while tracker was restarted — ensure Started + HA + IP, then Step 6!
        const started = await challengeHostService.ensureGuestStartedAndHa(instance.vmid);
        if (started && started.success) {
          const port = instance.internalPort || instance.challenge?.internalPort || 3000;
          const urls = buildUrlFromIp(
            instance.challenge?.connectionType,
            started.ipAddress || null,
            port
          );
          return this.beginStep6Verification(instance, {
            vmid: instance.vmid,
            proxmoxNode: started.node || instance.proxmoxNode,
            ipAddress: started.ipAddress ?? null,
            hostUrl: urls.hostUrl,
            connectionUrl: urls.connectionUrl,
            internalPort: port,
            connectionType: instance.challenge?.connectionType,
            runtimeType: instance.challenge?.runtimeType,
            containerId: instance.containerId,
            containerName: instance.containerName,
            haEnabled: started.haEnabled,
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
          user: { select: { username: true } },
          challenge: {
            select: { connectionType: true, internalPort: true, runtimeType: true },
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
