import type { TeamType } from '@prisma/client';

export interface JwtCasinoStarterChallengeSpec {
  slug: string;
  name: string;
  description: string;
  category: string;
  difficulty: 'Medium';
  points: number;
  targetTeam: TeamType;
  runtimeType: 'DOCKER';
  proxmoxNode: 'AUTO';
  connectionType: 'HTTP';
  dockerImage: string;
  internalPort: number;
  cpuCores: number;
  ramMB: number;
  diskGB: number;
  storagePool: string;
  verificationType: 'FLAG';
  flag: string;
  dynamicFlag: true;
  flagCaseSensitive: true;
}

export const JWT_CASINO_DOCKER_IMAGE = 'jwt-casino:v1.0';

export const JWT_CASINO_STARTER_CHALLENGES: JwtCasinoStarterChallengeSpec[] = [
  {
    slug: 'jwt-casino-red',
    name: 'JWTCasino — Red Team (Scavenger Hunt)',
    description:
      'Eksploroni portalin e kazinosë me autentikim JWT (Red Team Scavenger Hunt). Gjeni gjurmët e zhvilluesit dhe njoftimet e brendshme, identifikoni dobësinë e verifikimit të token-it dhe merrni flag-un dinamik nga kasaforta e administratorit.',
    category: 'Web Security',
    difficulty: 'Medium',
    points: 500,
    targetTeam: 'RED',
    runtimeType: 'DOCKER',
    proxmoxNode: 'AUTO',
    connectionType: 'HTTP',
    dockerImage: JWT_CASINO_DOCKER_IMAGE,
    internalPort: 3000,
    cpuCores: 1,
    ramMB: 512,
    diskGB: 8,
    storagePool: 'local-lvm',
    verificationType: 'FLAG',
    flag: 'CTF{jwt_casino_red}',
    dynamicFlag: true,
    flagCaseSensitive: true,
  },
  {
    slug: 'jwt-casino-blue',
    name: 'JWTCasino — Blue Team (SOC Scavenger Hunt)',
    // Përshkrim Anti-Spoiler: heq referencën eksplicite /soc dhe SQLite (edhe për BLOKU 3 të Sia AI).
    description:
      'Hetoni një incident sigurie në portalin SOC të JWTCasino duke korreluar log-et HTTP, token-at e kapur, auditimin e kodit dhe bazën e të dhënave, dhe verifikoni mbrojtjet mbrojtëse për të marrë flag-un dinamik.',
    category: 'Web Security',
    difficulty: 'Medium',
    points: 500,
    targetTeam: 'BLUE',
    runtimeType: 'DOCKER',
    proxmoxNode: 'AUTO',
    connectionType: 'HTTP',
    dockerImage: JWT_CASINO_DOCKER_IMAGE,
    internalPort: 3000,
    cpuCores: 1,
    ramMB: 512,
    diskGB: 8,
    storagePool: 'local-lvm',
    verificationType: 'FLAG',
    flag: 'CTF{jwt_casino_blue}',
    dynamicFlag: true,
    flagCaseSensitive: true,
  },
];
