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

// ---------------------------------------------------------------------------
// Minimal fetch helper (Node 20 has global fetch, no axios needed)
// ---------------------------------------------------------------------------
async function fetchJson<T>(
  url: string,
  options: RequestInit & { timeoutMs?: number } = {}
): Promise<T> {
  const { timeoutMs = 30000, ...rest } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...rest, signal: controller.signal });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw Object.assign(new Error(`HTTP ${res.status}: ${body}`), {
        response: { status: res.status, data: body },
      });
    }
    return res.json() as Promise<T>;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Error shape helpers (mirrors axios error codes)
// ---------------------------------------------------------------------------
function isNetworkError(err: any): boolean {
  const msg: string = (err?.message ?? '').toLowerCase();
  return (
    err?.name === 'AbortError' ||
    msg.includes('fetch failed') ||
    msg.includes('econnrefused') ||
    msg.includes('enotfound') ||
    msg.includes('etimedout') ||
    (typeof err?.response?.status === 'number' && err.response.status >= 500)
  );
}

// ---------------------------------------------------------------------------
export class ChallengeHostService {
  private baseUrl: string;

  constructor() {
    this.baseUrl = config.challengeHostUrl.replace(/\/+$/, '');
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  async getNodeMetrics(): Promise<ProxmoxNodeTelemetry[]> {
    const data = await fetchJson<ProxmoxNodeTelemetry[]>(
      `${this.baseUrl}/api/nodes/metrics`,
      { timeoutMs: 8000 }
    );
    return Array.isArray(data) ? data : [];
  }

  async getNodes(): Promise<any[]> {
    const data = await fetchJson<any[]>(`${this.baseUrl}/api/nodes`, {
      timeoutMs: 8000,
    });
    return Array.isArray(data) ? data : [];
  }

  async getTemplates(): Promise<any[]> {
    const data = await fetchJson<any[]>(`${this.baseUrl}/api/templates`, {
      timeoutMs: 10000,
    });
    return Array.isArray(data) ? data : [];
  }

  async getStorages(): Promise<any[]> {
    const data = await fetchJson<any[]>(`${this.baseUrl}/api/storages`, {
      timeoutMs: 8000,
    });
    return Array.isArray(data) ? data : [];
  }

  /**
   * Delegates provisioning of Proxmox CT/VM or Docker container to ChallengeHoste
   * (Container 119, 192.168.200.15:5050)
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

      const data = await fetchJson<ProvisionResponse>(
        `${this.baseUrl}/api/provision`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ userId, username, challenge }),
          timeoutMs: 115000,
        }
      );

      return data;
    } catch (err: any) {
      console.warn(
        `[ChallengeHostService] ChallengeHoste API call failed (${err?.message}). Attempting Docker fallback if applicable...`
      );

      const isDockerFallback =
        challenge.runtimeType === 'DOCKER' ||
        !challenge.runtimeType ||
        (isNetworkError(err) &&
          Boolean(challenge.dockerImage) &&
          challenge.runtimeType === 'DOCKER');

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

      const detail =
        err?.response?.data?.details ||
        err?.response?.data?.error ||
        err?.message;
      throw new Error(`ChallengeHoste provisioning error: ${detail}`);
    }
  }

  /**
   * Delegates deprovisioning of an instance to ChallengeHoste
   * (stops & purges VM/CT from disk, or removes Docker container)
   */
  async deprovision(params: {
    vmid?: number | null;
    proxmoxNode?: string | null;
    runtimeType?: string;
    containerId?: string | null;
    containerName?: string | null;
  }): Promise<void> {
    try {
      await fetchJson<any>(`${this.baseUrl}/api/deprovision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
        timeoutMs: 45000,
      });
    } catch (err: any) {
      console.warn(
        `[ChallengeHostService] Deprovision call to ChallengeHoste failed: ${err?.message}`
      );
      // Fallback: direct Docker destroy only if no Proxmox VMID (pure Docker instance)
      if (params.containerId && !params.vmid) {
        try {
          await dockerService.destroyInstance(params.containerId);
        } catch {
          // ignore secondary failure
        }
      }
    }
  }
}

export const challengeHostService = new ChallengeHostService();
