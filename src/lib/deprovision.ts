import { challengeHostService } from '../services/challenge-host.service';
import { provisionTracker } from '../services/provision-tracker.service';

export async function deprovisionTrackedInstance(
  inst: {
    id: string;
    vmid?: number | null;
    proxmoxNode?: string | null;
    containerId?: string | null;
    containerName?: string | null;
    hostUrl?: string | null;
  },
  runtimeType?: string
): Promise<void> {
  provisionTracker.stopTracking(inst.id);
  if (inst.hostUrl?.startsWith('provisioning://')) {
    const jobId = inst.hostUrl.slice('provisioning://'.length);
    await challengeHostService.cancelProvisionJob(jobId);
  }
  if (inst.containerId || inst.vmid) {
    await challengeHostService.deprovision({
      vmid: inst.vmid,
      proxmoxNode: inst.proxmoxNode,
      runtimeType,
      containerId: inst.containerId,
      containerName: inst.containerName,
    });
  }
}
