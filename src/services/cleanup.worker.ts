import cron from 'node-cron';
import { InstanceStatus } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { challengeHostService } from './challenge-host.service';
import { provisionTracker } from './provision-tracker.service';
import { labProxyService } from './lab-proxy.service';
import { runPassiveAutoChecksForActiveInstances } from './verification.service';
import { acquireDistributedLock } from '../lib/redis';

async function runCleanup(): Promise<void> {
  const lock = await acquireDistributedLock('cleanup:worker', 55_000);
  if (!lock.acquired) {
    return;
  }

  try {
    const now = new Date();

  const expiredInstances = await prisma.instance.findMany({
    where: {
      OR: [
        {
          status: { in: [InstanceStatus.PROVISIONING, InstanceStatus.RUNNING] },
          expiresAt: { lte: now },
        },
        {
          status: InstanceStatus.FAILED,
          stopReason: 'CLEANUP_FAILED',
          OR: [{ vmid: { not: null } }, { containerId: { not: null } }],
        },
      ],
    },
    select: {
      id: true,
      status: true,
      vmid: true,
      lastVmid: true,
      proxmoxNode: true,
      containerId: true,
      containerName: true,
      subdomain: true,
      challenge: {
        select: { runtimeType: true },
      },
    },
  });

  if (expiredInstances.length === 0) {
    return;
  }

  console.log(`[CleanupWorker] Found ${expiredInstances.length} expired/leaked instance(s) to clean up.`);

  const results = await Promise.allSettled(
    expiredInstances.map(async (instance) => {
      try {
        provisionTracker.stopTracking(instance.id);
        await challengeHostService.deprovision({
          vmid: instance.vmid,
          proxmoxNode: instance.proxmoxNode,
          runtimeType: instance.challenge?.runtimeType,
          containerId: instance.containerId,
          containerName: instance.containerName,
        });

        console.log(
          `[CleanupWorker] Deprovisioned instance ${instance.id} (VMID: ${instance.vmid ?? 'N/A'}, Node: ${instance.proxmoxNode ?? 'Docker'})`
        );

        // Clear vmid & containerId only after deprovision succeeds so Proxmox can safely reuse VMIDs
        await prisma.instance.update({
          where: { id: instance.id },
          data: {
            status: InstanceStatus.EXPIRED,
            stoppedAt: now,
            stopReason:
              instance.status === InstanceStatus.FAILED
                ? 'CLEANUP_RETRY_SUCCEEDED'
                : instance.status === InstanceStatus.PROVISIONING
                ? 'PROVISION_TIMEOUT'
                : 'TTL_EXPIRED',
            lastVmid: instance.vmid ?? instance.lastVmid ?? null,
            vmid: null,
            containerId: null,
          },
        });

        console.log(`[CleanupWorker] Marked instance ${instance.id} as EXPIRED.`);
      } catch (err) {
        console.error(`[CleanupWorker] Failed to clean up instance ${instance.id}:`, err);
        await prisma.instance
          .update({
            where: { id: instance.id },
            data: {
              status: InstanceStatus.FAILED,
              stoppedAt: now,
              stopReason: 'CLEANUP_FAILED',
              lastVmid: instance.vmid ?? instance.lastVmid ?? null,
            },
          })
          .catch((updateErr) =>
            console.error(
              `[CleanupWorker] Also failed to mark instance ${instance.id} as FAILED:`,
              updateErr
            )
          );
        throw err;
      }
    })
  );

    const succeeded = results.filter((r) => r.status === 'fulfilled').length;
    const failed = results.filter((r) => r.status === 'rejected').length;
    labProxyService.invalidateCache();
    console.log(`[CleanupWorker] Cleanup complete. Succeeded: ${succeeded}, Failed: ${failed}`);
  } finally {
    await lock.release();
  }
}

export function startCleanupWorker(): void {
  console.log('[CleanupWorker] Starting cleanup worker (runs every minute).');

  runCleanup().catch((err) => console.error('[CleanupWorker] Initial cleanup run failed:', err));

  cron.schedule('* * * * *', () => {
    runCleanup().catch((err) => console.error('[CleanupWorker] Scheduled cleanup run failed:', err));
    runPassiveAutoChecksForActiveInstances().catch((err) =>
      console.warn('[CleanupWorker] Passive auto-check warning:', err?.message)
    );
  });
}
