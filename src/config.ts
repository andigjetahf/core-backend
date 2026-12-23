const getEnv = (key: string, defaultValue?: string): string => {
  const value = process.env[key] ?? defaultValue;
  if (value === undefined) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
};

const getEnvInt = (key: string, defaultValue: number): number => {
  const raw = process.env[key];
  if (!raw) return defaultValue;
  const parsed = parseInt(raw, 10);
  if (isNaN(parsed)) {
    throw new Error(`Environment variable ${key} must be an integer, got: ${raw}`);
  }
  return parsed;
};

export const config = {
  port: getEnvInt('PORT', 5000),
  nodeEnv: getEnv('NODE_ENV', 'development'),
  jwtSharedSecret: getEnv('JWT_SHARED_SECRET'),
  databaseUrl: getEnv('DATABASE_URL'),
  redisUrl: process.env.REDIS_URL?.trim() || '',
  // Vala C: orkestrimi Docker kryhet vetëm përmes CT 119 (challenge-host), pa fallback të pasigurt TCP:2375 / Traefik.
  challengeHostUrl: getEnv('CHALLENGE_HOST_URL', 'http://192.168.200.15:5050'),
  challengeHostSecret: process.env.CHALLENGE_HOST_SECRET?.trim() || '',
  proxmoxOrchestratorUrl: getEnv('PROXMOX_ORCHESTRATOR_URL', 'http://192.168.200.20:5050'),
  proxmoxOrchestratorSecret: process.env.PROXMOX_ORCHESTRATOR_SECRET?.trim() || '',
  bankServiceUrl: getEnv('BANK_SERVICE_URL', 'http://192.168.200.17:5060').replace(/\/+$/, ''),
  bankInternalSecret: process.env.BANK_INTERNAL_SECRET?.trim() || '',
  siaServiceUrl: getEnv('SIA_SERVICE_URL', 'http://192.168.200.16:5070').replace(/\/+$/, ''),
  siaInternalSecret: process.env.SIA_INTERNAL_SECRET?.trim() || '',
  lessonsServiceUrl: getEnv('LESSONS_SERVICE_URL', 'http://192.168.200.22:5080').replace(/\/+$/, ''),
  lessonsInternalSecret: process.env.LESSONS_INTERNAL_SECRET?.trim() || '',
  coreBackendInternalUrl: getEnv('CORE_BACKEND_INTERNAL_URL', 'http://192.168.200.13:5000').replace(/\/+$/, ''),
  ctfDomain: getEnv('CTF_DOMAIN', 'ctf.local'),
  instanceTtlMinutes: getEnvInt('INSTANCE_TTL_MINUTES', 60),
  provisionReadinessTimeoutMs: getEnvInt('PROVISION_READINESS_TIMEOUT_MS', 90_000),
  authServiceUrl: getEnv('AUTH_SERVICE_URL', 'http://192.168.200.11:4000'),
  corsOrigins: getEnv('CORS_ORIGINS', 'http://192.168.200.12:3000,https://ctf.andigjeta.com')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean),
  labProxy: {
    enabled: getEnv('LAB_PROXY_ENABLED', 'true').toLowerCase() === 'true',
    protocol: getEnv('LAB_PROXY_PROTOCOL', 'https'),
    domain: getEnv('LAB_PROXY_DOMAIN', 'ctf.andigjeta.com').trim().toLowerCase(),
    separator: process.env.LAB_PROXY_SEPARATOR?.trim() || '-',
    portalOrigin: getEnv('LAB_PROXY_PORTAL_URL', 'https://ctf.andigjeta.com').replace(/\/+$/, ''),
    strictPublicCheck: getEnv('LAB_PROXY_STRICT_PUBLIC_CHECK', 'false').toLowerCase() === 'true',
    requireAuth: getEnv('LAB_PROXY_REQUIRE_AUTH', 'true').toLowerCase() !== 'false',
  },
} as const;

export type Config = typeof config;
