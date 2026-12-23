import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Request as ExpressRequest, Response as ExpressResponse } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import { prisma } from './prisma';

export const LAB_SESSION_COOKIE_NAME = 'ctf_lab_session';
const LAB_SESSION_MAX_AGE_SECONDS = 8 * 60 * 60; // 8 hours (matches JWT_EXPIRY)

interface LabJwtPayload {
  id: string;
  username: string;
  email?: string;
  displayName?: string;
  role: 'USER' | 'ADMIN';
}

export type LabAccessResult =
  | {
      ok: true;
      userId: string;
      username: string;
      role: 'USER' | 'ADMIN';
      authSource: 'cookie' | 'bearer';
    }
  | {
      ok: false;
      statusCode: 401 | 403;
      reason: string;
      title: string;
      message: string;
      userId?: string;
      username?: string;
    };

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) return cookies;

  for (const part of cookieHeader.split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    const rawVal = part.slice(eqIndex + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(rawVal);
    } catch {
      cookies[key] = rawVal;
    }
  }
  return cookies;
}

export function stripLabSessionFromCookieHeader(cookieHeader: string | undefined): string | undefined {
  if (!cookieHeader) return undefined;
  const kept = cookieHeader
    .split(';')
    .map((part) => part.trim())
    .filter((part) => {
      if (!part) return false;
      const eqIndex = part.indexOf('=');
      const name = (eqIndex >= 0 ? part.slice(0, eqIndex) : part).trim();
      return name !== LAB_SESSION_COOKIE_NAME;
    });
  return kept.length > 0 ? kept.join('; ') : undefined;
}

function extractHostnameFromHeader(rawValue: string | string[] | undefined): string | null {
  const first = Array.isArray(rawValue) ? rawValue[0] : rawValue;
  if (!first || typeof first !== 'string') return null;
  const candidate = first.split(',')[0].trim();
  if (!candidate) return null;
  try {
    if (candidate.startsWith('http://') || candidate.startsWith('https://')) {
      return new URL(candidate).hostname.toLowerCase();
    }
  } catch {
    // fall through
  }
  return candidate.split(':')[0].trim().toLowerCase() || null;
}

function getCandidatePublicHostnames(req: IncomingMessage | ExpressRequest): string[] {
  const candidates = [
    extractHostnameFromHeader(req.headers['x-forwarded-host']),
    extractHostnameFromHeader(req.headers.origin),
    extractHostnameFromHeader(req.headers.referer),
    extractHostnameFromHeader(req.headers.host),
  ];
  return candidates.filter((h): h is string => Boolean(h));
}

function resolveCookieDomain(req: IncomingMessage | ExpressRequest): string | undefined {
  const proxyDomain = config.labProxy.domain;
  if (!proxyDomain) return undefined;

  const parts = proxyDomain.split('.').filter(Boolean);
  const parentDomain = parts.length >= 3 ? parts.slice(1).join('.') : proxyDomain;

  for (const host of getCandidatePublicHostnames(req)) {
    if (host === 'localhost' || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')) {
      continue;
    }

    if (config.labProxy.separator === '.') {
      if (host === proxyDomain || host.endsWith(`.${proxyDomain}`)) {
        return `.${proxyDomain}`;
      }
      continue;
    }

    if (host === proxyDomain || host === parentDomain || host.endsWith(`.${parentDomain}`)) {
      return `.${parentDomain}`;
    }
  }

  return undefined;
}

function isHttpsRequest(req: IncomingMessage | ExpressRequest): boolean {
  if ('secure' in req && Boolean((req as ExpressRequest).secure)) {
    return true;
  }
  const forwardedProto = req.headers['x-forwarded-proto'];
  if (typeof forwardedProto === 'string') {
    const first = forwardedProto.split(',')[0].trim().toLowerCase();
    if (first === 'https') return true;
  }
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin.toLowerCase() : '';
  const referer = typeof req.headers.referer === 'string' ? req.headers.referer.toLowerCase() : '';
  if (origin.startsWith('https://') || referer.startsWith('https://')) {
    return true;
  }
  return config.labProxy.protocol === 'https' && Boolean(resolveCookieDomain(req));
}

function appendSetCookie(res: ServerResponse | ExpressResponse, cookieValue: string): void {
  const existing = res.getHeader('Set-Cookie');
  if (!existing) {
    res.setHeader('Set-Cookie', cookieValue);
    return;
  }
  if (Array.isArray(existing)) {
    res.setHeader('Set-Cookie', [...existing, cookieValue]);
    return;
  }
  res.setHeader('Set-Cookie', [String(existing), cookieValue]);
}

export function extractBearerToken(req: IncomingMessage | ExpressRequest): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    return token || null;
  }
  return null;
}

export function setLabSessionCookie(
  req: IncomingMessage | ExpressRequest,
  res: ServerResponse | ExpressResponse,
  token?: string | null
): void {
  const resolvedToken = token ?? extractBearerToken(req);
  if (!resolvedToken) return;

  const domain = resolveCookieDomain(req);
  const secure = isHttpsRequest(req);
  const parts = [
    `${LAB_SESSION_COOKIE_NAME}=${encodeURIComponent(resolvedToken)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${LAB_SESSION_MAX_AGE_SECONDS}`,
  ];
  if (domain) {
    parts.push(`Domain=${domain}`);
  }
  if (secure) {
    parts.push('Secure');
  }

  appendSetCookie(res, parts.join('; '));
}

export function clearLabSessionCookie(
  req: IncomingMessage | ExpressRequest,
  res: ServerResponse | ExpressResponse
): void {
  const domain = resolveCookieDomain(req);
  const secure = isHttpsRequest(req);
  const parts = [
    `${LAB_SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
  ];
  if (domain) {
    parts.push(`Domain=${domain}`);
  }
  if (secure) {
    parts.push('Secure');
  }

  appendSetCookie(res, parts.join('; '));
}

export async function verifyLabProxyAccess(
  req: IncomingMessage,
  targetSlug: string,
  sanitizeLabel: (input: string) => string
): Promise<LabAccessResult> {
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[LAB_SESSION_COOKIE_NAME];
  const bearerToken = extractBearerToken(req);

  const candidates: Array<{ token: string; source: 'cookie' | 'bearer' }> = [];
  // Prefer ctf_lab_session cookie so student labs using Authorization: Bearer (e.g. JWT challenges) pass through untouched
  if (cookieToken) {
    candidates.push({ token: cookieToken, source: 'cookie' });
  }
  if (bearerToken) {
    candidates.push({ token: bearerToken, source: 'bearer' });
  }

  if (candidates.length === 0) {
    return {
      ok: false,
      statusCode: 401,
      reason: 'missing_session',
      title: 'Autentikim i nevojshëm',
      message: 'Nuk keni një sesion aktiv. Hyni në portal dhe hapni laboratorin nga paneli juaj.',
    };
  }

  let payload: (LabJwtPayload & { action?: string }) | null = null;
  let authSource: 'cookie' | 'bearer' = candidates[0].source;
  let hadValidClaims = false;

  for (const candidate of candidates) {
    try {
      const verified = jwt.verify(candidate.token, config.jwtSharedSecret, {
        issuer: 'ctf-auth-vm1',
        algorithms: ['HS256'],
      }) as LabJwtPayload & { action?: string };

      payload = verified;
      authSource = candidate.source;
      if (
        verified &&
        !verified.action &&
        typeof verified.id === 'string' &&
        verified.id.trim() &&
        typeof verified.username === 'string' &&
        verified.username.trim() &&
        (verified.role === 'USER' || verified.role === 'ADMIN')
      ) {
        hadValidClaims = true;
        break;
      }
    } catch {
      // Try next candidate
    }
  }

  if (!payload) {
    return {
      ok: false,
      statusCode: 401,
      reason: 'invalid_or_expired_session',
      title: 'Sesioni ka skaduar',
      message: 'Sesioni juaj ka skaduar ose është i pavlefshëm. Hyni përsëri në portal.',
    };
  }

  if (!hadValidClaims) {
    return {
      ok: false,
      statusCode: 401,
      reason: 'invalid_token_claims',
      title: 'Sesion i pavlefshëm',
      message: 'Sesioni nuk mund të verifikohej. Hyni përsëri në portal.',
    };
  }

  const userSlug = sanitizeLabel(payload.username);
  if (userSlug === targetSlug) {
    return {
      ok: true,
      userId: payload.id,
      username: payload.username,
      role: payload.role,
      authSource,
    };
  }

  if (payload.role === 'ADMIN') {
    const dbUser = await prisma.user.findUnique({
      where: { id: payload.id },
      select: { role: true },
    });
    if (dbUser?.role === 'ADMIN') {
      return {
        ok: true,
        userId: payload.id,
        username: payload.username,
        role: 'ADMIN',
        authSource,
      };
    }
  }

  return {
    ok: false,
    statusCode: 403,
    reason: 'owner_mismatch',
    title: 'Akses i ndaluar',
    message: 'Ky laborator i përket një studenti tjetër dhe nuk mund të hapet nga llogaria juaj.',
    userId: payload.id,
    username: payload.username,
  };
}
