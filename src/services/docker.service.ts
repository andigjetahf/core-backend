import Docker from 'dockerode';
import { PassThrough } from 'node:stream';
import { config } from '../config';

interface ParsedDockerHost {
  host: string;
  port: number;
  protocol: 'http' | 'https';
}

function parseDockerHost(hostStr: string): ParsedDockerHost {
  // e.g. tcp://192.168.200.15:2375
  const url = new URL(hostStr.replace('tcp://', 'http://'));
  return {
    host: url.hostname,
    port: parseInt(url.port, 10) || 2375,
    protocol: 'http',
  };
}

interface SpawnResult {
  containerId: string;
  containerName: string;
  subdomain: string;
  hostUrl: string;
  hostPort: number;
}

interface ContainerStats {
  cpuPercent: number;
  memoryMB: number;
  memoryLimitMB: number;
}

class DockerService {
  private docker: Docker;
  private remoteHostIp: string;

  constructor() {
    const { host, port, protocol } = parseDockerHost(config.vm5DockerHost);
    this.remoteHostIp = host;
    this.docker = new Docker({ host, port, protocol });
  }

  /**
   * Sanitize a string to be a valid subdomain label (lowercase alphanumeric and dash).
   */
  private sanitizeSubdomain(input: string): string {
    return input
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 63);
  }

  private async pickFreeRemotePort(start = 20000, end = 29999): Promise<number> {
    const used = new Set<number>([80, 443, 2375, 5050, 8080]);
    try {
      const containers = await this.docker.listContainers({ all: true });
      for (const c of containers) {
        if (Array.isArray(c.Ports)) {
          for (const p of c.Ports) {
            if (typeof p.PublicPort === 'number') used.add(p.PublicPort);
          }
        }
      }
    } catch {
      // ignore
    }
    for (let i = 0; i < 40; i++) {
      const candidate = Math.floor(Math.random() * (end - start + 1)) + start;
      if (!used.has(candidate)) return candidate;
    }
    let port = start;
    while (used.has(port) && port < end) port++;
    return port;
  }

  async spawnInstance(
    userId: string,
    username: string,
    challengeId: string,
    challengeImage: string,
    internalPort: number,
    envVars?: Record<string, string>,
  ): Promise<SpawnResult> {
    const randomSuffix = Math.random().toString(36).substring(2, 6);
    const rawSubdomain = `${username}-${challengeId.slice(0, 8)}-${randomSuffix}`;
    const subdomain = this.sanitizeSubdomain(rawSubdomain);
    const containerName = `ctf-${subdomain}`;
    const { ctfDomain, vm5TraefikNetwork } = config;
    const hostPort = await this.pickFreeRemotePort(20000, 29999);
    const hostUrl = `http://${this.remoteHostIp}:${hostPort}`;

    const labels: Record<string, string> = {
      'traefik.enable': 'true',
      [`traefik.http.routers.${containerName}.rule`]: `Host(\`${subdomain}.${ctfDomain}\`)`,
      [`traefik.http.routers.${containerName}.entrypoints`]: 'web',
      [`traefik.http.services.${containerName}.loadbalancer.server.port`]: String(internalPort),
      'traefik.docker.network': vm5TraefikNetwork,
    };

    const envList = envVars
      ? Object.entries(envVars)
          .filter(([k, v]) => k && v !== undefined && v !== null)
          .map(([k, v]) => `${k}=${v}`)
      : undefined;

    const container = await this.docker.createContainer({
      Image: challengeImage,
      name: containerName,
      ...(envList && envList.length > 0 ? { Env: envList } : {}),
      Labels: labels,
      ExposedPorts: {
        [`${internalPort}/tcp`]: {},
      },
      HostConfig: {
        RestartPolicy: { Name: 'unless-stopped' },
        Memory: 512 * 1024 * 1024, // 512 MB
        CpuQuota: 50000, // 50% of one core (period default is 100000)
        PortBindings: {
          [`${internalPort}/tcp`]: [{ HostIp: '0.0.0.0', HostPort: String(hostPort) }],
        },
        NetworkMode: vm5TraefikNetwork,
      },
      NetworkingConfig: {
        EndpointsConfig: {
          [vm5TraefikNetwork]: {},
        },
      },
    });

    await container.start();

    const info = await container.inspect();
    const containerId = info.Id;

    return { containerId, containerName, subdomain, hostUrl, hostPort };
  }

  async destroyInstance(containerId: string): Promise<void> {
    try {
      const container = this.docker.getContainer(containerId);
      try {
        await container.stop({ t: 10 });
      } catch (stopErr: unknown) {
        const msg = stopErr instanceof Error ? stopErr.message : String(stopErr);
        // Ignore "already stopped" and "no such container" errors
        if (!msg.includes('container already stopped') && !msg.includes('No such container')) {
          console.warn(`[DockerService] Warning stopping container ${containerId}:`, msg);
        }
      }
      await container.remove({ force: true });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('No such container') || msg.includes('no such container')) {
        // Container is already gone — that's fine
        return;
      }
      throw err;
    }
  }

  async getContainerStats(containerId: string): Promise<ContainerStats | null> {
    try {
      const container = this.docker.getContainer(containerId);
      const stats = (await container.stats({ stream: false })) as Docker.ContainerStats;

      // CPU percentage calculation
      const cpuDelta =
        stats.cpu_stats.cpu_usage.total_usage - stats.precpu_stats.cpu_usage.total_usage;
      const systemDelta =
        stats.cpu_stats.system_cpu_usage - stats.precpu_stats.system_cpu_usage;
      const numCpus = stats.cpu_stats.online_cpus ?? stats.cpu_stats.cpu_usage.percpu_usage?.length ?? 1;
      const cpuPercent = systemDelta > 0 ? (cpuDelta / systemDelta) * numCpus * 100 : 0;

      const memoryMB = stats.memory_stats.usage / (1024 * 1024);
      const memoryLimitMB = stats.memory_stats.limit / (1024 * 1024);

      return {
        cpuPercent: Math.round(cpuPercent * 100) / 100,
        memoryMB: Math.round(memoryMB * 100) / 100,
        memoryLimitMB: Math.round(memoryLimitMB * 100) / 100,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        msg.includes('No such container') ||
        msg.includes('no such container') ||
        msg.includes('is not running')
      ) {
        return null;
      }
      console.error(`[DockerService] Error getting stats for ${containerId}:`, err);
      return null;
    }
  }

  async ensureImage(image: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.docker.pull(image, (err: Error | null, stream: NodeJS.ReadableStream) => {
        if (err) {
          reject(err);
          return;
        }
        this.docker.modem.followProgress(stream, (followErr: Error | null) => {
          if (followErr) {
            reject(followErr);
          } else {
            resolve();
          }
        });
      });
    });
  }

  async listRunningContainers(): Promise<Docker.ContainerInfo[]> {
    return this.docker.listContainers({ all: false });
  }

  async execCommand(
    containerId: string,
    command: string,
    timeoutMs = 10000
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const container = this.docker.getContainer(containerId);
    const info = await container.inspect();
    const isTty = Boolean(info?.Config?.Tty);

    const exec = await container.exec({
      Cmd: ['/bin/sh', '-c', command],
      AttachStdout: true,
      AttachStderr: true,
      Tty: isTty,
    });

    const stream = await exec.start({ hijack: true, stdin: false });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        try {
          (stream as any).destroy?.();
        } catch {
          // ignore
        }
        reject(new Error(`Docker exec timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      const finish = () => {
        clearTimeout(timer);
        resolve();
      };

      stream.on('error', (err: Error) => {
        clearTimeout(timer);
        reject(err);
      });

      if (isTty) {
        stream.on('data', (chunk: Buffer) => outChunks.push(Buffer.from(chunk)));
        stream.on('end', finish);
        stream.on('close', finish);
      } else {
        const outStream = new PassThrough();
        const errStream = new PassThrough();
        outStream.on('data', (chunk: Buffer) => outChunks.push(Buffer.from(chunk)));
        errStream.on('data', (chunk: Buffer) => errChunks.push(Buffer.from(chunk)));
        this.docker.modem.demuxStream(stream, outStream, errStream);
        stream.on('end', finish);
        stream.on('close', finish);
      }
    });

    const inspectData = await exec.inspect();
    return {
      exitCode: typeof inspectData.ExitCode === 'number' ? inspectData.ExitCode : -1,
      stdout: Buffer.concat(outChunks).toString('utf8').slice(0, 4000),
      stderr: Buffer.concat(errChunks).toString('utf8').slice(0, 2000),
    };
  }
}

export const dockerService = new DockerService();
