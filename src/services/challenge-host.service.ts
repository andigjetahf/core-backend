import axios from 'axios';
import { config } from '../config';
import { dockerService } from './docker.service';

export interface ProvisionResponse {
  vmid?: number | null;
  proxmoxNode?: string | null;
  ipAddress?: string | null;
  hostUrl: string;
  connectionUrl?: string | null;
  containerId: string;
  containerName: string;
  subdomain: string;
  internalPort: number;
  runtimeType: string;
}

export interface ProxmoxNodeTelemetry {
  node: string;
  status: string;
  cpuPercent: number;
  maxCpu: number;
  ramUsedMB: number;
  ramTotalMB: number;
  freeRamMB: number;
  diskUsedGB: number;
  diskTotalGB: number;
  freeDiskGB: number;
  activeGuests: number;
  uptime: number;
}

export class ChallengeHostService {
  private baseUrl: string;

  constructor() {
    this.baseUrl = config.challengeHostUrl.replace(/\/+$/, '');
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  async getNodeMetrics(): Promise<ProxmoxNodeTelemetry[]> {
    const response = await axios.get<ProxmoxNodeTelemetry[]>(`${this.baseUrl}/api/nodes/metrics`, {
      timeout: 8000,
    });
    return Array.isArray(response.data) ? response.data : [];
  }

  async getNodes(): Promise<any[]> {
    const response = await axios.get<any[]>(`${this.baseUrl}/api/nodes`, {
      timeout: 8000,
    });
    return Array.isArray(response.data) ? response.data : [];
  }

  async getTemplates(): Promise<any[]> {
    const response = await axios.get<any[]>(`${this.baseUrl}/api/templates`, {
      timeout: 10000,
    });
    return Array.isArray(response.data) ? response.data : [];
  }

  async getStorages(): Promise<any[]> {
    const response = await axios.get<any[]>(`${this.baseUrl}/api/storages`, {
      timeout: 8000,
    });
    return Array.isArray(response.data) ? response.data : [];
  }

  /**
   * Delegates provisioning of Proxmox CT/VM or Docker container to ChallengeHoste (Container 119, 192.168.200.15:5050)
   */
  async provision(
    userId: string,
    username: string,
    challenge: {
      id: string;
      slug: string;
      name: string;
      runtimeType: string;
      proxmoxNode: string;
      templateNode?: string | null;
      templateId: number;
      cpuCores: number;
      ramMB: number;
      diskGB: number;
      storagePool: string;
      connectionType: string;
      dockerImage: string;
      internalPort: number;
    }
  ): Promise<ProvisionResponse> {
    try {
      console.log(
        `[ChallengeHostService] Forwarding provision request to ChallengeHoste (${this.baseUrl}) -> TargetNode: ${challenge.proxmoxNode}, Runtime: ${challenge.runtimeType}...`
      );
      const response = await axios.post<ProvisionResponse>(
        `${this.baseUrl}/api/provision`,
        {
          userId,
          username,
          challenge,
        },
        { timeout: 115000 }
      );

      return response.data;
    } catch (err: any) {
      console.warn(
        `[ChallengeHostService] ChallengeHoste API call failed (${err?.message}). Attempting Docker fallback if applicable...`
      );

      const isNetworkOrServerError =
        err?.code === 'ECONNREFUSED' ||
        err?.code === 'ETIMEDOUT' ||
        err?.code === 'ENOTFOUND' ||
        (err?.response?.status != null && err.response.status >= 500);

      const isDockerFallback =
        challenge.runtimeType === 'DOCKER' ||
        !challenge.runtimeType ||
        (isNetworkOrServerError && Boolean(challenge.dockerImage) && challenge.runtimeType === 'DOCKER');

      if (isDockerFallback && challenge.dockerImage) {
        console.warn('[ChallengeHostService] Falling back to direct Docker provisioning...');
        const fallback = await dockerService.spawnInstance(
          userId,
          username,
          challenge.id,
          challenge.dockerImage,
          challenge.internalPort
        );

        return {
          vmid: null,
          proxmoxNode: null,
          ipAddress: '192.168.200.15',
          hostUrl: fallback.hostUrl,
          connectionUrl: fallback.hostUrl,
          containerId: fallback.containerId,
          containerName: fallback.containerName,
          subdomain: fallback.subdomain,
          internalPort: challenge.internalPort,
          runtimeType: 'DOCKER',
        };
      }

      throw new Error(
        `ChallengeHoste provisioning error: ${err?.response?.data?.details || err?.response?.data?.error || err?.message}`
      );
    }
  }

  /**
   * Delegates deprovisioning of an instance to ChallengeHoste (stops & purges VM/CT from disk or Docker container)
   */
  async deprovision(params: {
    vmid?: number | null;
    proxmoxNode?: string | null;
    runtimeType?: string;
    containerId?: string | null;
    containerName?: string | null;
  }): Promise<void> {
    try {
      await axios.post(`${this.baseUrl}/api/deprovision`, params, { timeout: 45000 });
    } catch (err: any) {
      console.warn(`[ChallengeHostService] Deprovision call to ChallengeHoste failed: ${err?.message}`);
      if (params.containerId && !params.vmid) {
        try {
          await dockerService.destroyInstance(params.containerId);
        } catch {
          // ignore
        }
      }
    }
  }
}

export const challengeHostService = new ChallengeHostService();
