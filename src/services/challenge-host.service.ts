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
  haEnabled?: boolean;
  haError?: string | null;
}

export interface AsyncProvisionInitResponse {
  accepted: boolean;
  jobId: string;
  status: 'PROVISIONING';
  stage: string;
  runtimeType: string;
  vmid: number;
  proxmoxNode: string;
  containerId: string;
  containerName: string;
  subdomain: string;
  internalPort: number;
}

export interface ProvisionJobStatus {
  jobId: string;
  status: 'PROVISIONING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
  stage: string;
  runtimeType: string;
  vmid: number;
  proxmoxNode: string;
  containerId: string;
  containerName: string;
  subdomain: string;
  internalPort: number;
  error?: string;
  result?: ProvisionResponse;
}

export interface GuestRuntimeState {
  exists: boolean;
  vmid: number;
  node?: string;
  type?: 'lxc' | 'qemu';
  status?: string;
  locked?: boolean;
  lock?: string;
  ipAddress?: string;
  haManaged?: boolean;
  haState?: string;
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

export interface ChallengeProvisionSpec {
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
  envVars?: Record<string, string>;
}

async function fetchJson<T>(
  url: string,
  options: RequestInit & { timeoutMs?: number } = {}
): Promise<T> {
  const { timeoutMs = 30000, ...rest } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const mergedHeaders = new Headers(rest.headers || {});
    if (config.challengeHostSecret) {
      mergedHeaders.set('x-internal-secret', config.challengeHostSecret);
    }
    const res = await fetch(url, { ...rest, headers: mergedHeaders, signal: controller.signal });
    const text = await res.text().catch(() => '');
    let parsed: any = text;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }

    if (!res.ok) {
      const errMsg =
        typeof parsed === 'object' && parsed !== null
          ? parsed.details || parsed.error || `HTTP ${res.status}`
          : text || `HTTP ${res.status}`;
      throw Object.assign(new Error(`HTTP ${res.status}: ${errMsg}`), {
        response: { status: res.status, data: parsed },
      });
    }

    return parsed as T;
  } finally {
    clearTimeout(timer);
  }
}

export class ChallengeHostService {
  private baseUrl: string;

  constructor() {
    this.baseUrl = config.challengeHostUrl.replace(/\/+$/, '');
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  async getDiagnostic(): Promise<any> {
    try {
      return await fetchJson<any>(`${this.baseUrl}/api/diagnostic`, { timeoutMs: 8000 });
    } catch (err: any) {
      if (err?.response?.data && typeof err.response.data === 'object') {
        return err.response.data;
      }
      return {
        connected: false,
        baseUrl: this.baseUrl,
        error: `ChallengeHoste (${this.baseUrl}) unreachable: ${err?.message}`,
      };
    }
  }

  async getNodeMetrics(): Promise<ProxmoxNodeTelemetry[]> {
    const data = await fetchJson<ProxmoxNodeTelemetry[]>(
      `${this.baseUrl}/api/nodes/metrics`,
      { timeoutMs: 10000 }
    );
    return Array.isArray(data) ? data : [];
  }

  async getNodes(): Promise<any[]> {
    const data = await fetchJson<any[]>(`${this.baseUrl}/api/nodes`, {
      timeoutMs: 10000,
    });
    return Array.isArray(data) ? data : [];
  }

  async getTemplates(): Promise<any[]> {
    const data = await fetchJson<any[]>(`${this.baseUrl}/api/templates`, {
      timeoutMs: 12000,
    });
    return Array.isArray(data) ? data : [];
  }

  async getStorages(): Promise<any[]> {
    const data = await fetchJson<any[]>(`${this.baseUrl}/api/storages`, {
      timeoutMs: 10000,
    });
    return Array.isArray(data) ? data : [];
  }

  /**
   * Starts Proxmox provisioning asynchronously on ChallengeHoste (~1-3s response).
   * Safe for slow/low-performance Proxmox servers taking 25+ minutes to clone.
   */
  async startProvisionAsync(
    userId: string,
    username: string,
    challenge: ChallengeProvisionSpec
  ): Promise<AsyncProvisionInitResponse> {
    try {
      console.log(
        `[ChallengeHostService] Starting async Proxmox provision (${this.baseUrl}) -> Node: ${challenge.proxmoxNode}, Runtime: ${challenge.runtimeType}...`
      );
      return await fetchJson<AsyncProvisionInitResponse>(`${this.baseUrl}/api/provision/async`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId, username, challenge, envVars: challenge.envVars }),
        timeoutMs: 30000,
      });
    } catch (err: any) {
      const detail =
        (typeof err?.response?.data === 'object' &&
          (err.response.data.details || err.response.data.error)) ||
        err?.message;
      throw new Error(`ChallengeHoste provisioning error: ${detail}`);
    }
  }

  async getProvisionJobStatus(jobId: string): Promise<ProvisionJobStatus | null> {
    try {
      return await fetchJson<ProvisionJobStatus>(`${this.baseUrl}/api/provision/jobs/${encodeURIComponent(jobId)}`, {
        timeoutMs: 10000,
      });
    } catch (err: any) {
      if (err?.response?.status === 404) {
        return null;
      }
      throw err;
    }
  }

  async cancelProvisionJob(jobId: string): Promise<void> {
    await fetchJson<any>(`${this.baseUrl}/api/provision/cancel/${encodeURIComponent(jobId)}`, {
      method: 'POST',
      timeoutMs: 10000,
    }).catch(() => null);
  }

  async getGuestStatus(vmid: number): Promise<GuestRuntimeState | null> {
    try {
      return await fetchJson<GuestRuntimeState>(`${this.baseUrl}/api/guests/${vmid}/status`, {
        timeoutMs: 12000,
      });
    } catch {
      return null;
    }
  }

  async ensureGuestStartedAndHa(vmid: number): Promise<{
    success: boolean;
    vmid: number;
    node: string;
    type: 'lxc' | 'qemu';
    ipAddress?: string | null;
    haEnabled: boolean;
  } | null> {
    try {
      return await fetchJson<any>(`${this.baseUrl}/api/guests/${vmid}/ensure-start-ha`, {
        method: 'POST',
        timeoutMs: 90000,
      });
    } catch {
      return null;
    }
  }

  /**
   * Synchronous provisioning (used for fast DOCKER runtime).
   */
  async provision(
    userId: string,
    username: string,
    challenge: ChallengeProvisionSpec
  ): Promise<ProvisionResponse> {
    try {
      console.log(
        `[ChallengeHostService] Forwarding sync provision request to ChallengeHoste (${this.baseUrl}) -> Runtime: ${challenge.runtimeType}...`
      );

      return await fetchJson<ProvisionResponse>(`${this.baseUrl}/api/provision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId, username, challenge, envVars: challenge.envVars }),
        timeoutMs: 115000,
      });
    } catch (err: any) {
      const isPureDocker = !challenge.runtimeType || challenge.runtimeType === 'DOCKER';
      if (config.allowDirectDockerFallback && isPureDocker && challenge.dockerImage) {
        console.warn(
          `[ChallengeHostService] ChallengeHoste unavailable for DOCKER runtime (${err?.message}). Falling back to direct VM5 Docker socket...`
        );
        const fallback = await dockerService.spawnInstance(
          userId,
          username,
          challenge.id,
          challenge.dockerImage,
          challenge.internalPort,
          challenge.envVars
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
          internalPort: fallback.hostPort,
          runtimeType: 'DOCKER',
        };
      }

      const detail =
        (typeof err?.response?.data === 'object' &&
          (err.response.data.details || err.response.data.error)) ||
        err?.message;
      throw new Error(`ChallengeHoste provisioning error: ${detail}`);
    }
  }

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
        timeoutMs: 90000,
      });
    } catch (err: any) {
      console.warn(
        `[ChallengeHostService] Deprovision call to ChallengeHoste failed: ${err?.message}`
      );
      if (config.allowDirectDockerFallback && params.containerId && !params.vmid) {
        try {
          await dockerService.destroyInstance(params.containerId);
        } catch {
          // ignore secondary failure
        }
      }
    }
  }

  async execInContainer(
    containerId: string,
    command: string,
    timeoutMs = 10000
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    try {
      return await fetchJson<{ exitCode: number; stdout: string; stderr: string }>(
        `${this.baseUrl}/api/docker/${encodeURIComponent(containerId)}/exec`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ command, timeoutMs }),
          timeoutMs: timeoutMs + 5000,
        }
      );
    } catch (err: any) {
      if (config.allowDirectDockerFallback && (err?.response?.status === 404 || !err?.response)) {
        return dockerService.execCommand(containerId, command, timeoutMs);
      }
      throw err;
    }
  }

  async execInVm(
    vmid: number,
    command: string,
    timeoutMs = 12000
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    return fetchJson<{ exitCode: number; stdout: string; stderr: string }>(
      `${this.baseUrl}/api/guests/${vmid}/exec`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command, timeoutMs }),
        timeoutMs: timeoutMs + 6000,
      }
    );
  }
}

export const challengeHostService = new ChallengeHostService();
