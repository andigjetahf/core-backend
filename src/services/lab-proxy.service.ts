import http, { IncomingMessage, ServerResponse } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { InstanceStatus } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { config } from '../config';
import { auditLog } from '../lib/audit-log';
import {
  LAB_SESSION_COOKIE_NAME,
  LabAccessResult,
  stripLabSessionFromCookieHeader,
  verifyLabProxyAccess,
} from '../lib/lab-session';

interface UpstreamTarget {
  host: string;
  port: number;
  instanceId: string;
  userId: string;
  username: string;
}

type TargetLookupResult =
  | { ok: true; target: UpstreamTarget }
  | { ok: false; statusCode: number; title: string; message: string };

interface CachedActiveInstance {
  id: string;
  userId: string;
  status: InstanceStatus;
  ipAddress: string | null;
  remoteNodeIp: string;
  internalPort: number;
  username: string;
  connectionType: string;
}

const LAB_TARGET_CACHE_TTL_MS = 2500;

export function sanitizeSubdomainLabel(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'user'
  );
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function sendHtmlStatus(
  res: ServerResponse,
  statusCode: number,
  title: string,
  message: string
): void {
  if (res.headersSent) {
    res.end();
    return;
  }

  const portalUrl = escapeHtml(config.labProxy.portalOrigin);
  const html = `<!doctype html>
<html lang="sq">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0b253a; color: #f8fafc; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 24px; }
    .card { max-width: 480px; width: 100%; background: #132f48; border: 1px solid rgba(255,255,255,0.14); border-radius: 16px; padding: 28px; box-shadow: 0 20px 50px rgba(0,0,0,0.35); }
    h1 { margin: 0 0 10px; font-size: 20px; color: #38bdf8; }
    p { margin: 0 0 20px; font-size: 14px; line-height: 1.6; color: #cbd5e1; }
    a { display: inline-block; background: #007b3d; color: #fff; text-decoration: none; font-weight: 600; font-size: 14px; padding: 10px 18px; border-radius: 10px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
    <a href="${portalUrl}/dashboard">Kthehu te Dashboard</a>
  </div>
</body>
</html>`;

  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(html);
}

class LabProxyService {
  private readonly readinessProbeToken = randomBytes(24).toString('hex');
  private cacheGeneration = 0;
  private activeTargetsCache: {
    bySlug: Map<string, CachedActiveInstance>;
    expiresAt: number;
  } | null = null;
  private inFlightSnapshot: Promise<Map<string, CachedActiveInstance>> | null = null;

  invalidateCache(): void {
    this.cacheGeneration += 1;
    this.activeTargetsCache = null;
    this.inFlightSnapshot = null;
  }

  getReadinessProbeToken(): string {
    return this.readinessProbeToken;
  }

  private getHostSuffix(): string {
    return `${config.labProxy.separator}${config.labProxy.domain}`.toLowerCase();
  }

  private normalizeHostname(rawHost?: string): string {
    if (!rawHost) return '';
    return rawHost.split(':')[0].trim().toLowerCase();
  }

  extractUsernameSlug(rawHost?: string): string | null {
    if (!config.labProxy.enabled) return null;

    const hostname = this.normalizeHostname(rawHost);
    const suffix = this.getHostSuffix();
    if (!hostname || !suffix || !hostname.endsWith(suffix)) {
      return null;
    }

    const prefix = hostname.slice(0, hostname.length - suffix.length);
    if (!prefix || !/^[a-z0-9-]+$/.test(prefix)) {
      return null;
    }

    return prefix;
  }

  shouldProxyHost(rawHost?: string): boolean {
    return this.extractUsernameSlug(rawHost) !== null;
  }

  buildPublicLabUrl(username: string): string {
    const label = sanitizeSubdomainLabel(username);
    return `${config.labProxy.protocol}://${label}${config.labProxy.separator}${config.labProxy.domain}`;
  }

  /**
   * Rewrites HTTP instance hostUrl/connectionUrl to the public wildcard URL when enabled,
   * while leaving SSH/TCP commands and non-running instances untouched.
   */
  decorateInstance<T extends Record<string, any> | null | undefined>(
    instance: T,
    username?: string | null
  ): T {
    if (!instance || !config.labProxy.enabled || !username) {
      return instance;
    }

    if (instance.status !== InstanceStatus.RUNNING) {
      return instance;
    }

    const mode = String(instance.challenge?.connectionType || 'HTTP').toUpperCase();
    if (mode !== 'HTTP') {
      return instance;
    }

    const publicUrl = this.buildPublicLabUrl(username);
    return {
      ...instance,
      hostUrl: publicUrl,
      connectionUrl: publicUrl,
    } as T;
  }

  private async loadActiveTargetsMap(forceFresh = false): Promise<Map<string, CachedActiveInstance>> {
    const now = Date.now();
    if (!forceFresh && this.activeTargetsCache && now < this.activeTargetsCache.expiresAt) {
      return this.activeTargetsCache.bySlug;
    }
    if (!forceFresh && this.inFlightSnapshot) {
      return this.inFlightSnapshot;
    }

    const startGeneration = this.cacheGeneration;
    const queryPromise = prisma.instance
      .findMany({
        where: {
          status: { in: [InstanceStatus.RUNNING, InstanceStatus.PROVISIONING] },
        },
        select: {
          id: true,
          userId: true,
          status: true,
          ipAddress: true,
          remoteNodeIp: true,
          internalPort: true,
          user: { select: { username: true } },
          challenge: { select: { connectionType: true } },
        },
        orderBy: { createdAt: 'desc' },
      })
      .then((activeInstances) => {
        const bySlug = new Map<string, CachedActiveInstance>();
        for (const inst of activeInstances) {
          const username = inst.user?.username;
          if (!username) continue;
          const slug = sanitizeSubdomainLabel(username);
          if (!bySlug.has(slug)) {
            bySlug.set(slug, {
              id: inst.id,
              userId: inst.userId,
              status: inst.status,
              ipAddress: inst.ipAddress,
              remoteNodeIp: inst.remoteNodeIp,
              internalPort: inst.internalPort,
              username,
              connectionType: inst.challenge?.connectionType || 'HTTP',
            });
          }
        }
        if (this.cacheGeneration === startGeneration) {
          this.activeTargetsCache = {
            bySlug,
            expiresAt: Date.now() + LAB_TARGET_CACHE_TTL_MS,
          };
        }
        return bySlug;
      });

    if (forceFresh) {
      return queryPromise;
    }

    this.inFlightSnapshot = queryPromise.finally(() => {
      this.inFlightSnapshot = null;
    });
    return this.inFlightSnapshot;
  }

  private async resolveActiveHttpTarget(
    usernameSlug: string,
    allowProvisioningWithIp = false
  ): Promise<TargetLookupResult> {
    const targetsBySlug = await this.loadActiveTargetsMap(allowProvisioningWithIp);
    const matched = targetsBySlug.get(usernameSlug);

    if (!matched) {
      return {
        ok: false,
        statusCode: 404,
        title: 'Laboratori nuk është aktiv',
        message: `Nuk u gjet asnjë instancë aktive për përdoruesin "${usernameSlug}". Nise sfidën nga Dashboard-i.`,
      };
    }

    if (matched.status === InstanceStatus.PROVISIONING && (!allowProvisioningWithIp || !matched.ipAddress)) {
      return {
        ok: false,
        statusCode: 503,
        title: 'Laboratori po përgatitet...',
        message: 'Makina virtuale është duke u klonuar/nisur në Proxmox. Provo ta rifreskosh faqen pas disa sekondash.',
      };
    }

    const connType = (matched.connectionType || 'HTTP').toUpperCase();
    if (connType !== 'HTTP') {
      return {
        ok: false,
        statusCode: 400,
        title: 'Ky laborator nuk është HTTP',
        message: `Ky laborator përdor protokollin ${connType}. Përdor komandën e lidhjes të shfaqur te Dashboard-i.`,
      };
    }

    const targetHost =
      matched.ipAddress ||
      (matched.remoteNodeIp && !matched.remoteNodeIp.endsWith('.ctf.local')
        ? matched.remoteNodeIp
        : null);
    const targetPort = matched.internalPort || 3000;

    if (!targetHost) {
      return {
        ok: false,
        statusCode: 503,
        title: 'IP-ja e laboratorit ende nuk është gati',
        message: 'Kontejneri po merr IP nga DHCP. Provo përsëri pas pak sekondash.',
      };
    }

    return {
      ok: true,
      target: {
        host: targetHost,
        port: targetPort,
        instanceId: matched.id,
        userId: matched.userId,
        username: matched.username,
      },
    };
  }

  async verifyProvisioningProxyMapping(username: string): Promise<boolean> {
    const slug = sanitizeSubdomainLabel(username);
    const lookup = await this.resolveActiveHttpTarget(slug, true);
    return lookup.ok;
  }

  private rewriteLocationHeader(
    locationHeader: string | undefined,
    target: UpstreamTarget,
    publicHost: string
  ): string | undefined {
    if (!locationHeader) return locationHeader;
    const targetOrigin = `http://${target.host}:${target.port}`;
    const targetDefaultPortOrigin = target.port === 80 ? `http://${target.host}` : null;
    const publicOrigin = `${config.labProxy.protocol}://${publicHost}`;

    if (locationHeader.startsWith(targetOrigin)) {
      return publicOrigin + locationHeader.slice(targetOrigin.length);
    }
    if (targetDefaultPortOrigin && locationHeader.startsWith(targetDefaultPortOrigin)) {
      return publicOrigin + locationHeader.slice(targetDefaultPortOrigin.length);
    }
    return locationHeader;
  }

  private stripCookieDomain(setCookieHeader: string[] | string | undefined): string[] | undefined {
    if (!setCookieHeader) return undefined;
    const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
    const cookiePrefix = `${LAB_SESSION_COOKIE_NAME.toLowerCase()}=`;
    const filtered = list
      .filter((cookie) => !cookie.trim().toLowerCase().startsWith(cookiePrefix))
      .map((cookie) => cookie.replace(/;\s*Domain=[^;]+/gi, ''));
    return filtered.length > 0 ? filtered : undefined;
  }

  async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    req.pause();
    const slug = this.extractUsernameSlug(req.headers.host);
    if (!slug) {
      sendHtmlStatus(res, 404, 'Nëndomain i pavlefshëm', 'Kërkesa nuk përputhet me asnjë laborator.');
      return;
    }

    const probeHeader = req.headers['x-ctf-readiness-probe'];
    const isReadinessProbe =
      typeof probeHeader === 'string' &&
      Boolean(this.readinessProbeToken) &&
      timingSafeEqual(
        createHash('sha256').update(probeHeader, 'utf8').digest(),
        createHash('sha256').update(this.readinessProbeToken, 'utf8').digest()
      );

    let accessResult: Extract<LabAccessResult, { ok: true }> | null = null;
    if (!isReadinessProbe && config.labProxy.requireAuth) {
      const access = await verifyLabProxyAccess(req, slug, sanitizeSubdomainLabel);
      if (!access.ok) {
        auditLog('LAB_PROXY_ACCESS_DENIED', {
          slug,
          reason: access.reason,
          statusCode: access.statusCode,
          userId: access.userId,
          username: access.username,
          host: req.headers.host,
          path: req.url,
          ip: req.socket.remoteAddress,
        });
        sendHtmlStatus(res, access.statusCode, access.title, access.message);
        return;
      }
      accessResult = access;
    }

    let lookup: TargetLookupResult;
    try {
      lookup = await this.resolveActiveHttpTarget(slug, isReadinessProbe);
    } catch (err: any) {
      console.error('[LabProxy] DB lookup error:', err?.message || err);
      sendHtmlStatus(res, 502, 'Gabim i brendshëm', 'Nuk u verifikua dot gjendja e laboratorit.');
      return;
    }

    if (!lookup.ok) {
      sendHtmlStatus(res, lookup.statusCode, lookup.title, lookup.message);
      return;
    }

    const { target } = lookup;
    if (accessResult && accessResult.role !== 'ADMIN' && target.userId !== accessResult.userId) {
      auditLog('LAB_PROXY_OWNER_ID_MISMATCH', {
        slug,
        tokenUserId: accessResult.userId,
        targetUserId: target.userId,
        ip: req.socket.remoteAddress,
      });
      sendHtmlStatus(
        res,
        403,
        'Akses i ndaluar',
        'Ky laborator i përket një studenti tjetër dhe nuk mund të hapet nga llogaria juaj.'
      );
      return;
    }

    const originalHost = req.headers.host || `${slug}${this.getHostSuffix()}`;
    const forwardHeaders: http.OutgoingHttpHeaders = {
      ...req.headers,
      host: `${target.host}:${target.port}`,
      'x-forwarded-host': originalHost,
      'x-forwarded-proto': config.labProxy.protocol,
    };
    delete forwardHeaders['proxy-connection'];
    delete forwardHeaders['x-ctf-readiness-probe'];
    // Never forward CyberRange platform Bearer JWT into untrusted student labs
    if (accessResult?.authSource === 'bearer') {
      delete forwardHeaders.authorization;
    }
    const sanitizedCookie = stripLabSessionFromCookieHeader(req.headers.cookie);
    if (sanitizedCookie) {
      forwardHeaders.cookie = sanitizedCookie;
    } else {
      delete forwardHeaders.cookie;
    }

    const proxyReq = http.request(
      {
        hostname: target.host,
        port: target.port,
        path: req.url || '/',
        method: req.method || 'GET',
        headers: forwardHeaders,
      },
      (proxyRes) => {
        const responseHeaders: http.OutgoingHttpHeaders = { ...proxyRes.headers };
        if (proxyRes.headers.location) {
          responseHeaders.location = this.rewriteLocationHeader(
            proxyRes.headers.location,
            target,
            originalHost
          );
        }
        if (proxyRes.headers['set-cookie']) {
          const cleanedCookies = this.stripCookieDomain(proxyRes.headers['set-cookie']);
          if (cleanedCookies) {
            responseHeaders['set-cookie'] = cleanedCookies;
          } else {
            delete responseHeaders['set-cookie'];
          }
        }
        if (isReadinessProbe) {
          responseHeaders['x-ctf-lab-proxy'] = 'verified';
        }

        res.writeHead(proxyRes.statusCode || 502, proxyRes.statusMessage, responseHeaders);
        proxyRes.pipe(res);
      }
    );

    proxyReq.setTimeout(60_000, () => {
      proxyReq.destroy(new Error('Upstream lab timeout'));
    });

    proxyReq.on('error', (err) => {
      console.warn(
        `[LabProxy] Upstream error for ${slug} -> ${target.host}:${target.port}: ${err.message}`
      );
      sendHtmlStatus(
        res,
        502,
        'Laboratori po ngarkohet ose nuk përgjigjet',
        // Siguri: mos ekspozoni IP-në/portin e brendshëm të kontejnerit në faqen 502 për studentët.
        'Aplikacioni brenda laboratorit ende nuk po përgjigjet. Provo pas disa sekondash.'
      );
    });

    res.on('close', () => {
      if (!res.writableFinished && !proxyReq.destroyed) {
        proxyReq.destroy();
      }
    });

    req.on('error', () => {
      if (!proxyReq.destroyed) {
        proxyReq.destroy();
      }
    });

    req.pipe(proxyReq);
  }

  async handleUpgradeRequest(
    req: IncomingMessage,
    clientSocket: Duplex,
    head: Buffer
  ): Promise<void> {
    const slug = this.extractUsernameSlug(req.headers.host);
    if (!slug) {
      clientSocket.destroy();
      return;
    }

    let accessResult: Extract<LabAccessResult, { ok: true }> | null = null;
    if (config.labProxy.requireAuth) {
      const access = await verifyLabProxyAccess(req, slug, sanitizeSubdomainLabel);
      if (!access.ok) {
        auditLog('LAB_PROXY_WS_ACCESS_DENIED', {
          slug,
          reason: access.reason,
          statusCode: access.statusCode,
          userId: access.userId,
          username: access.username,
          host: req.headers.host,
          path: req.url,
          ip: req.socket.remoteAddress,
        });
        clientSocket.write(
          `HTTP/1.1 ${access.statusCode} ${access.statusCode === 401 ? 'Unauthorized' : 'Forbidden'}\r\nConnection: close\r\n\r\n`
        );
        clientSocket.destroy();
        return;
      }
      accessResult = access;
    }

    let lookup: TargetLookupResult;
    try {
      lookup = await this.resolveActiveHttpTarget(slug);
    } catch {
      clientSocket.destroy();
      return;
    }

    if (!lookup.ok) {
      clientSocket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      clientSocket.destroy();
      return;
    }

    const { target } = lookup;
    if (accessResult && accessResult.role !== 'ADMIN' && target.userId !== accessResult.userId) {
      clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      clientSocket.destroy();
      return;
    }
    const originalHost = req.headers.host || `${slug}${this.getHostSuffix()}`;

    const upstreamSocket = net.connect({ host: target.host, port: target.port }, () => {
      const headerLines: string[] = [
        `${req.method || 'GET'} ${req.url || '/'} HTTP/${req.httpVersion || '1.1'}`,
      ];

      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i];
        const value = req.rawHeaders[i + 1];
        const lower = name.toLowerCase();
        if (lower === 'host') {
          headerLines.push(`${name}: ${target.host}:${target.port}`);
        } else if (
          lower === 'x-forwarded-host' ||
          lower === 'x-forwarded-proto' ||
          lower === 'x-ctf-readiness-probe' ||
          (accessResult?.authSource === 'bearer' && lower === 'authorization')
        ) {
          continue;
        } else if (lower === 'cookie') {
          const sanitizedCookie = stripLabSessionFromCookieHeader(value);
          if (sanitizedCookie) {
            headerLines.push(`${name}: ${sanitizedCookie}`);
          }
        } else {
          headerLines.push(`${name}: ${value}`);
        }
      }

      headerLines.push(`X-Forwarded-Host: ${originalHost}`);
      headerLines.push(`X-Forwarded-Proto: ${config.labProxy.protocol}`);

      upstreamSocket.write(`${headerLines.join('\r\n')}\r\n\r\n`);
      if (head && head.length > 0) {
        upstreamSocket.write(head);
      }

      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });

    upstreamSocket.setTimeout(120_000, () => {
      upstreamSocket.destroy();
      clientSocket.destroy();
    });

    upstreamSocket.on('error', () => {
      clientSocket.destroy();
    });

    upstreamSocket.on('close', () => {
      clientSocket.destroy();
    });

    clientSocket.on('error', () => {
      upstreamSocket.destroy();
    });

    clientSocket.on('close', () => {
      upstreamSocket.destroy();
    });
  }
}

export const labProxyService = new LabProxyService();
