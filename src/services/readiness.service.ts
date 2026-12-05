import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

export interface PublicProbeResult {
  verified: boolean;
  proxyReached: boolean;
  statusCode?: number;
  error?: string;
}

function probeHttpOnce(
  protocol: 'http' | 'https',
  host: string,
  port: number,
  timeoutMs = 3500
): Promise<boolean> {
  return new Promise((resolve) => {
    const mod = protocol === 'https' ? https : http;
    const req = mod.request(
      {
        hostname: host,
        port,
        path: '/',
        method: 'GET',
        timeout: timeoutMs,
        ...(protocol === 'https' ? { rejectUnauthorized: false } : {}),
      },
      (res) => {
        res.resume();
        const code = res.statusCode ?? 0;
        resolve((code >= 100 && code < 500) || code === 501);
      }
    );

    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => {
      resolve(false);
    });
    req.end();
  });
}

function probeTcpOnce(
  host: string,
  port: number,
  requireSshBanner: boolean,
  timeoutMs = 3500
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };

    const socket = net.createConnection({ host, port });
    socket.setTimeout(timeoutMs);

    if (!requireSshBanner) {
      socket.on('connect', () => done(true));
    } else {
      let bannerTimer: NodeJS.Timeout | null = null;
      socket.on('connect', () => {
        bannerTimer = setTimeout(() => done(true), 1200);
      });
      socket.on('data', (chunk) => {
        if (bannerTimer) clearTimeout(bannerTimer);
        const text = chunk.toString('utf8');
        done(text.startsWith('SSH-') || text.length > 0);
      });
    }

    socket.on('timeout', () => done(false));
    socket.on('error', () => done(false));
  });
}

async function checkTargetOnce(host: string, port: number, mode: string): Promise<boolean> {
  if (mode === 'HTTP') {
    const httpOk = await probeHttpOnce('http', host, port);
    if (httpOk) return true;
    if (port === 443 || port === 8443) {
      return probeHttpOnce('https', host, port);
    }
    return false;
  }
  return probeTcpOnce(host, port, mode === 'SSH');
}

/**
 * Waits until Core-Backend (CT 118) can reach the target guest ip:port directly.
 */
export async function waitForBackendTargetReady(opts: {
  host: string;
  port: number;
  connectionType?: string;
  timeoutMs?: number;
  intervalMs?: number;
  shouldCancel?: () => boolean;
}): Promise<boolean> {
  const host = opts.host.trim();
  if (!host || !opts.port || opts.port <= 0) return false;

  const mode = (opts.connectionType || 'HTTP').toUpperCase();
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const intervalMs = opts.intervalMs ?? 2_000;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (opts.shouldCancel?.()) return false;

    const ok = await checkTargetOnce(host, opts.port, mode);
    if (ok) return true;

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((r) => setTimeout(r, Math.min(intervalMs, remaining)));
  }

  return false;
}

/**
 * Sends a readiness probe through the public LabProxy URL (e.g. https://<user>-ctf.andigjeta.com)
 * to confirm external DNS/tunnel + LabProxy + upstream guest all respond cleanly end-to-end.
 */
export async function probePublicLabEndpoint(opts: {
  publicUrl: string;
  probeToken: string;
  attempts?: number;
  intervalMs?: number;
  shouldCancel?: () => boolean;
}): Promise<PublicProbeResult> {
  const attempts = opts.attempts ?? 5;
  const intervalMs = opts.intervalMs ?? 2000;

  let lastResult: PublicProbeResult = {
    verified: false,
    proxyReached: false,
    error: 'Probe not run',
  };

  for (let i = 0; i < attempts; i++) {
    if (opts.shouldCancel?.()) {
      return { verified: false, proxyReached: false, error: 'Cancelled' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const res = await fetch(opts.publicUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'x-ctf-readiness-probe': opts.probeToken,
        },
        signal: controller.signal,
      });
      await res.body?.cancel().catch(() => null);

      const proxyVerified = res.headers.get('x-ctf-lab-proxy') === 'verified';
      if (proxyVerified && ((res.status >= 100 && res.status < 500) || res.status === 501)) {
        return {
          verified: true,
          proxyReached: true,
          statusCode: res.status,
        };
      }

      lastResult = {
        verified: false,
        proxyReached: proxyVerified,
        statusCode: res.status,
        error: `HTTP ${res.status}`,
      };
    } catch (err: any) {
      lastResult = {
        verified: false,
        proxyReached: false,
        error: err?.cause?.code || err?.message || 'Network error',
      };
    } finally {
      clearTimeout(timer);
    }

    if (i < attempts - 1) {
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  }

  return lastResult;
}
