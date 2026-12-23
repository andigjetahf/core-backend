import { config } from '../config';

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
  options: RequestInit & { timeoutMs?: number; internalSecret?: string } = {}
): Promise<T> {
  const { timeoutMs = 30000, internalSecret, ...rest } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const mergedHeaders = new Headers(rest.headers || {});
    if (internalSecret) {
      mergedHeaders.set('x-internal-secret', internalSecret);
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
  /** CT 119 — Docker-only challenge execution host */
  private dockerHostUrl: string;
  private dockerHostSecret: string;
  /** CT 131 — Dedicated Proxmox VE orchestrator */
  private proxmoxUrl: string;
  private proxmoxSecret: string;

  constructor() {
    this.dockerHostUrl = config.challengeHostUrl.replace(/\/+$/, '');
    this.dockerHostSecret = config.challengeHostSecret;
    this.proxmoxUrl = config.proxmoxOrchestratorUrl.replace(/\/+$/, '');
    this.proxmoxSecret = config.proxmoxOrchestratorSecret;
  }

  getBaseUrl(): string {
    return this.dockerHostUrl;
  }

  getProxmoxBaseUrl(): string {
    return this.proxmoxUrl;
  }

  private fetchProxmox<T>(path: string, options: RequestInit & { timeoutMs?: number } = {}): Promise<T> {
    return fetchJson<T>(`${this.proxmoxUrl}${path}`, {
      ...options,
      internalSecret: this.proxmoxSecret,
    });
  }

  private fetchDockerHost<T>(path: string, options: RequestInit & { timeoutMs?: number } = {}): Promise<T> {
    return fetchJson<T>(`${this.dockerHostUrl}${path}`, {
      ...options,
      internalSecret: this.dockerHostSecret,
    });
  }

  private isProxmoxTarget(params: {
    vmid?: number | null;
    runtimeType?: string;
    containerId?: string | null;
  }): boolean {
    const rt = String(params.runtimeType || '').toUpperCase();
    if (rt === 'PROXMOX_CT' || rt === 'PROXMOX_VM') return true;
    const cid = String(params.containerId || '');
    if (cid.startsWith('ct-') || cid.startsWith('vm-')) return true;
    if (params.vmid !== null && params.vmid !== undefined && Number(params.vmid) > 0) return true;
    return false;
  }

  async getDiagnostic(): Promise<any> {
    try {
      return await this.fetchProxmox<any>('/api/diagnostic', { timeoutMs: 8000 });
    } catch (err: any) {
      if (err?.response?.data && typeof err.response.data === 'object') {
        return err.response.data;
      }
      return {
        connected: false,
        baseUrl: this.proxmoxUrl,
        error: `Proxmox Orchestrator (${this.proxmoxUrl}) unreachable: ${err?.message}`,
      };
    }
  }

  async getNodeMetrics(): Promise<ProxmoxNodeTelemetry[]> {
    const data = await this.fetchProxmox<ProxmoxNodeTelemetry[]>('/api/nodes/metrics', {
      timeoutMs: 10000,
    });
    return Array.isArray(data) ? data : [];
  }

  async getNodes(): Promise<any[]> {
    const data = await this.fetchProxmox<any[]>('/api/nodes', {
      timeoutMs: 10000,
    });
    return Array.isArray(data) ? data : [];
  }

  async getTemplates(): Promise<any[]> {
    const data = await this.fetchProxmox<any[]>('/api/templates', {
      timeoutMs: 12000,
    });
    return Array.isArray(data) ? data : [];
  }

  async getStorages(): Promise<any[]> {
    const data = await this.fetchProxmox<any[]>('/api/storages', {
      timeoutMs: 10000,
    });
    return Array.isArray(data) ? data : [];
  }

  /**
   * Starts Proxmox provisioning asynchronously on CT 131 (proxmox-orchestrator).
   */
  async startProvisionAsync(
    userId: string,
    username: string,
    challenge: ChallengeProvisionSpec
  ): Promise<AsyncProvisionInitResponse> {
    try {
      console.log(
        `[ChallengeHostService] Routing async Proxmox provision -> CT 131 (${this.proxmoxUrl}), Node: ${challenge.proxmoxNode}, Runtime: ${challenge.runtimeType}...`
      );
      return await this.fetchProxmox<AsyncProvisionInitResponse>('/api/provision/async', {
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
      throw new Error(`Proxmox Orchestrator (CT 131) provisioning error: ${detail}`);
    }
  }

  async getProvisionJobStatus(jobId: string): Promise<ProvisionJobStatus | null> {
    try {
      return await this.fetchProxmox<ProvisionJobStatus>(
        `/api/provision/jobs/${encodeURIComponent(jobId)}`,
        { timeoutMs: 10000 }
      );
    } catch (err: any) {
      if (err?.response?.status === 404) {
        return null;
      }
      throw err;
    }
  }

  async cancelProvisionJob(jobId: string): Promise<void> {
    await this.fetchProxmox<any>(`/api/provision/cancel/${encodeURIComponent(jobId)}`, {
      method: 'POST',
      timeoutMs: 10000,
    }).catch(() => null);
  }

  async getGuestStatus(vmid: number): Promise<GuestRuntimeState | null> {
    try {
      return await this.fetchProxmox<GuestRuntimeState>(`/api/guests/${vmid}/status`, {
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
      return await this.fetchProxmox<any>(`/api/guests/${vmid}/ensure-start-ha`, {
        method: 'POST',
        timeoutMs: 90000,
      });
    } catch {
      return null;
    }
  }

  /**
   * Synchronous provisioning:
   * - DOCKER -> CT 119 (challenge-host)
   * - PROXMOX_CT / PROXMOX_VM -> CT 131 (proxmox-orchestrator)
   */
  async provision(
    userId: string,
    username: string,
    challenge: ChallengeProvisionSpec
  ): Promise<ProvisionResponse> {
    const isProxmox = this.isProxmoxTarget({ runtimeType: challenge.runtimeType });
    if (isProxmox) {
      try {
        console.log(
          `[ChallengeHostService] Routing sync Proxmox provision -> CT 131 (${this.proxmoxUrl}), Runtime: ${challenge.runtimeType}...`
        );
        return await this.fetchProxmox<ProvisionResponse>('/api/provision', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ userId, username, challenge, envVars: challenge.envVars }),
          timeoutMs: 115000,
        });
      } catch (err: any) {
        const detail =
          (typeof err?.response?.data === 'object' &&
            (err.response.data.details || err.response.data.error)) ||
          err?.message;
        throw new Error(`Proxmox Orchestrator (CT 131) provisioning error: ${detail}`);
      }
    }

    try {
      console.log(
        `[ChallengeHostService] Routing DOCKER provision -> CT 119 (${this.dockerHostUrl})...`
      );
      return await this.fetchDockerHost<ProvisionResponse>('/api/provision', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId, username, challenge, envVars: challenge.envVars }),
        timeoutMs: 115000,
      });
    } catch (err: any) {
      // Vala C: nuk ka fallback direkt në Docker socket (TCP:2375); çdo kontejner menaxhohet vetëm nga CT 119.
      const detail =
        (typeof err?.response?.data === 'object' &&
          (err.response.data.details || err.response.data.error)) ||
        err?.message;
      throw new Error(`ChallengeHost (CT 119) provisioning error: ${detail}`);
    }
  }

  async deprovision(params: {
    vmid?: number | null;
    proxmoxNode?: string | null;
    runtimeType?: string;
    containerId?: string | null;
    containerName?: string | null;
  }): Promise<void> {
    const isProxmox = this.isProxmoxTarget(params);
    if (isProxmox) {
      try {
        await this.fetchProxmox<any>('/api/deprovision', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(params),
          timeoutMs: 90000,
        });
      } catch (err: any) {
        console.warn(
          `[ChallengeHostService] Deprovision call to CT 131 failed: ${err?.message}`
        );
        throw err;
      }
      return;
    }

    try {
      await this.fetchDockerHost<any>('/api/deprovision', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
        timeoutMs: 90000,
      });
    } catch (err: any) {
      console.warn(
        `[ChallengeHostService] Deprovision call to CT 119 failed: ${err?.message}`
      );
      throw err;
    }
  }

  async getDockerContainerStats(containerId: string): Promise<{
    cpuPercent: number;
    memoryMB: number;
    memoryLimitMB: number;
  } | null> {
    try {
      return await this.fetchDockerHost<{
        cpuPercent: number;
        memoryMB: number;
        memoryLimitMB: number;
      }>(`/api/docker/${encodeURIComponent(containerId)}/stats`, {
        timeoutMs: 5000,
      });
    } catch {
      return null;
    }
  }

  async execInContainer(
    containerId: string,
    command: string,
    timeoutMs = 10000
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    return this.fetchDockerHost<{ exitCode: number; stdout: string; stderr: string }>(
      `/api/docker/${encodeURIComponent(containerId)}/exec`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command, timeoutMs }),
        timeoutMs: timeoutMs + 5000,
      }
    );
  }

  async execInVm(
    vmid: number,
    command: string,
    timeoutMs = 12000
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    return this.fetchProxmox<{ exitCode: number; stdout: string; stderr: string }>(
      `/api/guests/${vmid}/exec`,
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
