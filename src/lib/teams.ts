import { TeamType } from '@prisma/client';

export const VALID_TEAM_TYPES: readonly TeamType[] = [
  TeamType.RED,
  TeamType.PURPLE,
  TeamType.BLUE,
] as const;

export const TEAM_LABELS_SQ: Record<TeamType, string> = {
  RED: 'Red Team',
  PURPLE: 'Purple Team',
  BLUE: 'Blue Team',
};

export const MAX_TEAM_PDF_BYTES = 10 * 1024 * 1024; // 10 MB

/**
 * Checks whether a user may view, launch, and verify a challenge scoped to `targetTeam`.
 * Purple Team spans both offensive and defensive tracks, so PURPLE members can access RED and BLUE labs.
 */
export function canUserAccessTeamChallenge(
  userRole: string | null | undefined,
  userTeam: TeamType | string | null | undefined,
  targetTeam: TeamType | string | null | undefined
): boolean {
  if (!targetTeam) return true;
  if (userRole === 'ADMIN') return true;
  if (!userTeam) return false;
  if (userTeam === TeamType.PURPLE) return true;
  return userTeam === targetTeam;
}

export function normalizeTeamType(raw: unknown): TeamType | null {
  if (raw === undefined || raw === null) return null;
  const cleaned = String(raw)
    .trim()
    .toUpperCase()
    .replace(/[\s_-]+TEAM$/i, '')
    .replace(/[\s_-]+/g, '');
  if (!cleaned || cleaned === 'NONE' || cleaned === 'NULL' || cleaned === 'UNASSIGNED') {
    return null;
  }
  if (cleaned === 'RED') return TeamType.RED;
  if (cleaned === 'PURPLE' || cleaned === 'PURPULE') return TeamType.PURPLE;
  if (cleaned === 'BLUE') return TeamType.BLUE;
  return null;
}

export function isValidTeamInput(raw: unknown): boolean {
  if (raw === null || raw === undefined || String(raw).trim() === '') return true;
  const cleaned = String(raw).trim().toUpperCase();
  if (cleaned === 'NONE' || cleaned === 'NULL' || cleaned === 'UNASSIGNED') return true;
  return normalizeTeamType(raw) !== null;
}

export function sanitizePdfFileName(raw: unknown): string {
  const base = String(raw || 'projekt-sfida.pdf')
    .replace(/[/\\]/g, '_')
    .replace(/[^\w.\-()\s]/g, '_')
    .trim();
  const safe = base || 'projekt-sfida.pdf';
  return safe.toLowerCase().endsWith('.pdf') ? safe.slice(0, 180) : `${safe.slice(0, 175)}.pdf`;
}

export function decodeAndValidatePdfBase64(
  rawBase64: unknown,
  rawFileName?: unknown
): { buffer?: Buffer; fileName?: string; error?: string } {
  if (typeof rawBase64 !== 'string' || !rawBase64.trim()) {
    return { error: 'Skedari PDF është i detyrueshëm.' };
  }

  let base64Body = rawBase64.trim();
  const dataPrefixMatch = base64Body.match(/^data:([^;]+);base64,(.*)$/i);
  if (dataPrefixMatch) {
    const mime = dataPrefixMatch[1].toLowerCase();
    if (!mime.includes('pdf') && mime !== 'application/octet-stream') {
      return { error: 'Lejohen vetëm skedarë në formatin PDF (.pdf).' };
    }
    base64Body = dataPrefixMatch[2];
  }

  const buffer = Buffer.from(base64Body, 'base64');
  if (!buffer || buffer.length === 0) {
    return { error: 'Skedari PDF është bosh ose i dëmtuar.' };
  }
  if (buffer.length > MAX_TEAM_PDF_BYTES) {
    return { error: 'Skedari PDF tejkalon limitin maksimal prej 10 MB.' };
  }

  // Verify %PDF- header signature
  if (buffer.length < 5 || buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
    return { error: 'Skedari i ngarkuar nuk është një PDF i vlefshëm (%PDF-).' };
  }

  return {
    buffer,
    fileName: sanitizePdfFileName(rawFileName),
  };
}

export function computeTeamPointsSplit(params: {
  totalPoints: number;
  memberCount: number;
  customPointsPerMember?: number;
}): {
  pointsPerMember: number;
  totalPointsAwarded: number;
} {
  const memberCount = Math.max(0, Math.floor(params.memberCount));
  if (memberCount === 0) {
    return { pointsPerMember: 0, totalPointsAwarded: 0 };
  }

  if (
    params.customPointsPerMember !== undefined &&
    Number.isFinite(params.customPointsPerMember) &&
    params.customPointsPerMember >= 0
  ) {
    const perMember = Math.floor(params.customPointsPerMember);
    return {
      pointsPerMember: perMember,
      totalPointsAwarded: perMember * memberCount,
    };
  }

  const cleanTotal = Math.max(0, Math.floor(params.totalPoints));
  const perMember = Math.floor(cleanTotal / memberCount);
  return {
    pointsPerMember: perMember,
    totalPointsAwarded: perMember * memberCount,
  };
}
