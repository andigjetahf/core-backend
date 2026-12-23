import fs from 'node:fs/promises';
import path from 'node:path';
import {
  ChallengeAccessStatus,
  InstanceStatus,
  NotificationSeverity,
  NotificationTargetType,
  Prisma,
  ReportCategory,
  ReportStatus,
  ReviewStatus,
  Role,
  TeamType,
  TeamVerdictStatus,
} from '@prisma/client';
import { config } from '../config';
import { prisma } from '../lib/prisma';
import { deprovisionTrackedInstance } from '../lib/deprovision';
import { decodeAndValidatePdfBase64 } from '../lib/teams';
import { labProxyService } from './lab-proxy.service';

const BACKUP_DIR = process.env.CHALLENGE_BACKUP_DIR || path.resolve(process.cwd(), 'backups');
const MAX_PLATFORM_SNAPSHOTS = 20;
const SAFE_PLATFORM_FILENAME_RE = /^platform-[a-zA-Z0-9._-]+\.json$/;

export type PlatformRestoreMode = 'merge' | 'replace_all';

export interface PlatformBackupSnapshotInfo {
  filename: string;
  sizeBytes: number;
  createdAt: string;
  exportedAt: string | null;
  exportedBy: string | null;
  bankIncluded: boolean;
  siaIncluded?: boolean;
  lessonsIncluded?: boolean;
  counts: Record<string, number>;
}

export interface PlatformBackupDocument {
  format: 'cyberrange-platform-backup';
  version: number;
  exportedAt: string;
  exportedBy: string;
  bankIncluded: boolean;
  bankError?: string | null;
  siaIncluded?: boolean;
  siaError?: string | null;
  lessonsIncluded?: boolean;
  lessonsError?: string | null;
  counts: Record<string, number>;
  core: {
    systemSettings: any[];
    users: any[];
    challenges: any[];
    submissions: any[];
    pointAdjustments: any[];
    pointConversions: any[];
    verificationRequests: any[];
    challengeUserAccesses: any[];
    teamChallengeProjects: any[];
    teamPointAwards: any[];
    notifications: any[];
    notificationReads: any[];
    bugReports: any[];
    closedInstances: any[];
  };
  bank: {
    accounts: any[];
    dailyRates: any[];
    transactions: any[];
    creditRequests: any[];
    settlementLogs: any[];
  } | null;
  sia?: {
    configs: any[];
    knowledge: any[];
    conversations: any[];
    messages: any[];
  } | null;
  lessons?: {
    lessons: any[];
    progress: any[];
    wikiEntries?: any[];
    tutorials?: any[];
    exercises?: any[];
    exerciseAttempts?: any[];
    quizQuestions?: any[];
    quizAttempts?: any[];
  } | null;
}

async function ensureBackupDir(): Promise<void> {
  await fs.mkdir(BACKUP_DIR, { recursive: true });
}

function buildSnapshotFilename(prefix = 'platform'): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return `${prefix}-${stamp}.json`;
}

async function pruneOldPlatformSnapshots(): Promise<void> {
  try {
    const entries = await fs.readdir(BACKUP_DIR, { withFileTypes: true });
    const files = entries
      .filter((e) => e.isFile() && SAFE_PLATFORM_FILENAME_RE.test(e.name))
      .map((e) => e.name);

    if (files.length <= MAX_PLATFORM_SNAPSHOTS) return;

    const withStats = await Promise.all(
      files.map(async (name) => {
        const st = await fs.stat(path.join(BACKUP_DIR, name));
        return { name, mtimeMs: st.mtimeMs };
      })
    );
    withStats.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of withStats.slice(MAX_PLATFORM_SNAPSHOTS)) {
      await fs.unlink(path.join(BACKUP_DIR, stale.name)).catch(() => null);
    }
  } catch {
    // non-fatal
  }
}

async function exportBankDatabase(): Promise<{
  included: boolean;
  error: string | null;
  data: PlatformBackupDocument['bank'];
}> {
  if (!config.bankInternalSecret) {
    return {
      included: false,
      error: 'BANK_INTERNAL_SECRET nuk është konfiguruar te core-backend.',
      data: null,
    };
  }

  try {
    const res = await fetch(`${config.bankServiceUrl}/api/internal/bank/export`, {
      method: 'GET',
      headers: {
        'X-Internal-Secret': config.bankInternalSecret,
      },
      signal: AbortSignal.timeout(10000),
    });

    if (!res.ok) {
      const errBody = (await res.json().catch(() => null)) as { error?: string } | null;
      return {
        included: false,
        error: errBody?.error || `Bank HTTP ${res.status}`,
        data: null,
      };
    }

    const body = (await res.json()) as { bank?: PlatformBackupDocument['bank'] };
    if (!body?.bank) {
      return { included: false, error: 'Përgjigje e zbrazët nga shërbimi i Bankës.', data: null };
    }
    return { included: true, error: null, data: body.bank };
  } catch (err: any) {
    return {
      included: false,
      error: err?.message || 'Shërbimi i Bankës nuk u arrit.',
      data: null,
    };
  }
}

async function restoreBankDatabase(
  mode: PlatformRestoreMode,
  bankData: NonNullable<PlatformBackupDocument['bank']>
): Promise<{ restored: boolean; error: string | null; counts?: Record<string, number> }> {
  if (!config.bankInternalSecret) {
    return {
      restored: false,
      error: 'BANK_INTERNAL_SECRET nuk është konfiguruar te core-backend.',
    };
  }

  try {
    const res = await fetch(`${config.bankServiceUrl}/api/internal/bank/restore`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Secret': config.bankInternalSecret,
      },
      body: JSON.stringify({ mode, bank: bankData }),
      signal: AbortSignal.timeout(30000),
    });

    const data = (await res.json().catch(() => null)) as {
      success?: boolean;
      error?: string;
      counts?: Record<string, number>;
    } | null;

    if (!res.ok || !data?.success) {
      return {
        restored: false,
        error: data?.error || `Bank restore HTTP ${res.status}`,
      };
    }
    return { restored: true, error: null, counts: data.counts };
  } catch (err: any) {
    return {
      restored: false,
      error: err?.message || 'Bank restore failed',
    };
  }
}

async function exportSiaDatabase(): Promise<{
  included: boolean;
  error: string | null;
  data: NonNullable<PlatformBackupDocument['sia']> | null;
}> {
  if (!config.siaInternalSecret) {
    return {
      included: false,
      error: 'SIA_INTERNAL_SECRET nuk është konfiguruar te core-backend.',
      data: null,
    };
  }

  try {
    const res = await fetch(`${config.siaServiceUrl}/api/internal/sia/export`, {
      method: 'GET',
      headers: {
        'X-Internal-Secret': config.siaInternalSecret,
      },
      signal: AbortSignal.timeout(10000),
    });

    if (!res.ok) {
      const errBody = (await res.json().catch(() => null)) as { error?: string } | null;
      return {
        included: false,
        error: errBody?.error || `Sia HTTP ${res.status}`,
        data: null,
      };
    }

    const body = (await res.json()) as { sia?: NonNullable<PlatformBackupDocument['sia']> };
    if (!body?.sia) {
      return { included: false, error: 'Përgjigje e zbrazët nga shërbimi i Sia AI.', data: null };
    }
    return { included: true, error: null, data: body.sia };
  } catch (err: any) {
    return {
      included: false,
      error: err?.message || 'Shërbimi i Sia AI nuk u arrit.',
      data: null,
    };
  }
}

async function restoreSiaDatabase(
  mode: PlatformRestoreMode,
  siaData: NonNullable<PlatformBackupDocument['sia']>
): Promise<{ restored: boolean; error: string | null; counts?: Record<string, number> }> {
  if (!config.siaInternalSecret) {
    return {
      restored: false,
      error: 'SIA_INTERNAL_SECRET nuk është konfiguruar te core-backend.',
    };
  }

  try {
    const res = await fetch(`${config.siaServiceUrl}/api/internal/sia/restore`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Secret': config.siaInternalSecret,
      },
      body: JSON.stringify({ mode, sia: siaData }),
      signal: AbortSignal.timeout(30000),
    });

    const data = (await res.json().catch(() => null)) as {
      success?: boolean;
      error?: string;
      counts?: Record<string, number>;
    } | null;

    if (!res.ok || !data?.success) {
      return {
        restored: false,
        error: data?.error || `Sia restore HTTP ${res.status}`,
      };
    }
    return { restored: true, error: null, counts: data.counts };
  } catch (err: any) {
    return {
      restored: false,
      error: err?.message || 'Sia restore failed',
    };
  }
}

async function exportLessonsDatabase(): Promise<{
  included: boolean;
  error: string | null;
  data: NonNullable<PlatformBackupDocument['lessons']> | null;
}> {
  if (!config.lessonsInternalSecret) {
    return {
      included: false,
      error: 'LESSONS_INTERNAL_SECRET nuk është konfiguruar te core-backend.',
      data: null,
    };
  }

  try {
    const res = await fetch(`${config.lessonsServiceUrl}/api/internal/lessons/export`, {
      method: 'GET',
      headers: {
        'X-Internal-Secret': config.lessonsInternalSecret,
      },
      signal: AbortSignal.timeout(15000),
    });

    if (!res.ok) {
      const errBody = (await res.json().catch(() => null)) as { error?: string } | null;
      return {
        included: false,
        error: errBody?.error || `Lessons HTTP ${res.status}`,
        data: null,
      };
    }

    const body = (await res.json()) as {
      lessons?: NonNullable<PlatformBackupDocument['lessons']>;
    };
    if (!body?.lessons) {
      return { included: false, error: 'Përgjigje e zbrazët nga shërbimi i Mësimeve.', data: null };
    }
    return { included: true, error: null, data: body.lessons };
  } catch (err: any) {
    return {
      included: false,
      error: err?.message || 'Shërbimi i Mësimeve (CT 106) nuk u arrit.',
      data: null,
    };
  }
}

async function restoreLessonsDatabase(
  mode: PlatformRestoreMode,
  lessonsData: NonNullable<PlatformBackupDocument['lessons']>
): Promise<{ restored: boolean; error: string | null }> {
  if (!config.lessonsInternalSecret) {
    return {
      restored: false,
      error: 'LESSONS_INTERNAL_SECRET nuk është konfiguruar te core-backend.',
    };
  }

  try {
    const res = await fetch(`${config.lessonsServiceUrl}/api/internal/lessons/restore`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Secret': config.lessonsInternalSecret,
      },
      body: JSON.stringify({ mode, data: lessonsData }),
      signal: AbortSignal.timeout(60000),
    });

    const data = (await res.json().catch(() => null)) as {
      success?: boolean;
      error?: string;
    } | null;

    if (!res.ok || !data?.success) {
      return {
        restored: false,
        error: data?.error || `Lessons restore HTTP ${res.status}`,
      };
    }
    return { restored: true, error: null };
  } catch (err: any) {
    return {
      restored: false,
      error: err?.message || 'Lessons restore failed',
    };
  }
}

export async function exportFullPlatformAndSnapshot(
  exportedBy: string,
  prefix = 'platform'
): Promise<{
  document: PlatformBackupDocument;
  json: string;
  filename: string;
}> {
  const [
    systemSettings,
    users,
    challenges,
    submissions,
    pointAdjustments,
    pointConversions,
    verificationRequests,
    challengeUserAccesses,
    teamChallengeProjects,
    teamPointAwards,
    notifications,
    notificationReads,
    bugReports,
    closedInstances,
    bankExport,
    siaExport,
    lessonsExport,
  ] = await Promise.all([
    prisma.systemSetting.findMany(),
    prisma.user.findMany({ orderBy: { createdAt: 'asc' } }),
    prisma.challenge.findMany({ orderBy: [{ category: 'asc' }, { name: 'asc' }] }),
    prisma.submission.findMany({ orderBy: { solvedAt: 'asc' } }),
    prisma.pointAdjustment.findMany({ orderBy: { createdAt: 'asc' } }),
    prisma.pointConversion.findMany({ orderBy: { createdAt: 'asc' } }),
    prisma.verificationRequest.findMany({ orderBy: { createdAt: 'asc' } }),
    prisma.challengeUserAccess.findMany({ orderBy: { createdAt: 'asc' } }),
    prisma.teamChallengeProject.findMany({ orderBy: { createdAt: 'asc' } }),
    prisma.teamPointAward.findMany({ orderBy: { createdAt: 'asc' } }),
    prisma.notification.findMany({ orderBy: { createdAt: 'asc' } }),
    prisma.notificationRead.findMany({ orderBy: { readAt: 'asc' } }),
    prisma.bugReport.findMany({ orderBy: { createdAt: 'asc' } }),
    prisma.instance.findMany({
      where: {
        status: {
          notIn: [InstanceStatus.PROVISIONING, InstanceStatus.RUNNING, InstanceStatus.STOPPING],
        },
      },
      orderBy: { createdAt: 'asc' },
    }),
    exportBankDatabase(),
    exportSiaDatabase(),
    exportLessonsDatabase(),
  ]);

  const serializedTeamProjects = teamChallengeProjects.map((p) => ({
    id: p.id,
    team: p.team,
    title: p.title,
    description: p.description,
    challengeId: p.challengeId,
    uploadedById: p.uploadedById,
    pdfFileName: p.pdfFileName,
    pdfMimeType: p.pdfMimeType,
    pdfSizeBytes: p.pdfSizeBytes,
    pdfDataBase64: Buffer.from(p.pdfData).toString('base64'),
    status: p.status,
    totalPointsAwarded: p.totalPointsAwarded,
    pointsPerMember: p.pointsPerMember,
    memberCountAtVerdict: p.memberCountAtVerdict,
    adminNotes: p.adminNotes,
    reviewedById: p.reviewedById,
    reviewedAt: p.reviewedAt,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  }));

  const serializedBugReports = bugReports.map((br) => ({
    id: br.id,
    userId: br.userId,
    category: br.category,
    title: br.title,
    description: br.description,
    challengeId: br.challengeId,
    pageContext: br.pageContext,
    pdfFileName: br.pdfFileName,
    pdfMimeType: br.pdfMimeType,
    pdfSizeBytes: br.pdfSizeBytes,
    pdfDataBase64: br.pdfData ? Buffer.from(br.pdfData).toString('base64') : null,
    status: br.status,
    adminReply: br.adminReply,
    reviewedById: br.reviewedById,
    reviewedByName: br.reviewedByName,
    reviewedAt: br.reviewedAt,
    createdAt: br.createdAt,
    updatedAt: br.updatedAt,
  }));

  const bankData = bankExport.data;
  const siaData = siaExport.data;
  const lessonsData = lessonsExport.data;
  const counts: Record<string, number> = {
    users: users.length,
    challenges: challenges.length,
    submissions: submissions.length,
    pointAdjustments: pointAdjustments.length,
    pointConversions: pointConversions.length,
    verificationRequests: verificationRequests.length,
    challengeUserAccesses: challengeUserAccesses.length,
    teamChallengeProjects: teamChallengeProjects.length,
    teamPointAwards: teamPointAwards.length,
    notifications: notifications.length,
    notificationReads: notificationReads.length,
    bugReports: bugReports.length,
    closedInstances: closedInstances.length,
    bankAccounts: bankData?.accounts?.length ?? 0,
    bankDailyRates: bankData?.dailyRates?.length ?? 0,
    bankTransactions: bankData?.transactions?.length ?? 0,
    bankCreditRequests: bankData?.creditRequests?.length ?? 0,
    bankSettlementLogs: bankData?.settlementLogs?.length ?? 0,
    siaKnowledge: siaData?.knowledge?.length ?? 0,
    siaConversations: siaData?.conversations?.length ?? 0,
    siaMessages: siaData?.messages?.length ?? 0,
    lessonsItems: lessonsData?.lessons?.length ?? 0,
    lessonsProgress: lessonsData?.progress?.length ?? 0,
    lessonsWiki: lessonsData?.wikiEntries?.length ?? 0,
    lessonsTutorials: lessonsData?.tutorials?.length ?? 0,
    lessonsExercises: lessonsData?.exercises?.length ?? 0,
    lessonsQuizQuestions: lessonsData?.quizQuestions?.length ?? 0,
  };

  const document: PlatformBackupDocument = {
    format: 'cyberrange-platform-backup',
    version: 1,
    exportedAt: new Date().toISOString(),
    exportedBy,
    bankIncluded: bankExport.included,
    bankError: bankExport.error,
    siaIncluded: siaExport.included,
    siaError: siaExport.error,
    lessonsIncluded: lessonsExport.included,
    lessonsError: lessonsExport.error,
    counts,
    core: {
      systemSettings,
      users,
      challenges,
      submissions,
      pointAdjustments,
      pointConversions,
      verificationRequests,
      challengeUserAccesses,
      teamChallengeProjects: serializedTeamProjects,
      teamPointAwards,
      notifications,
      notificationReads,
      bugReports: serializedBugReports,
      closedInstances,
    },
    bank: bankData,
    sia: siaData,
    lessons: lessonsData,
  };

  const json = JSON.stringify(document, null, 2);
  const filename = buildSnapshotFilename(prefix);

  try {
    await ensureBackupDir();
    await fs.writeFile(path.join(BACKUP_DIR, filename), json, 'utf8');
    await pruneOldPlatformSnapshots();
  } catch (err) {
    console.warn('[PlatformBackup] Could not write server snapshot:', err);
  }

  return { document, json, filename };
}

export async function listPlatformSnapshots(): Promise<PlatformBackupSnapshotInfo[]> {
  try {
    await ensureBackupDir();
    const entries = await fs.readdir(BACKUP_DIR, { withFileTypes: true });
    const files = entries
      .filter((e) => e.isFile() && SAFE_PLATFORM_FILENAME_RE.test(e.name))
      .map((e) => e.name);

    const items = await Promise.all(
      files.map(async (filename) => {
        const fullPath = path.join(BACKUP_DIR, filename);
        const [stat, content] = await Promise.all([
          fs.stat(fullPath),
          fs.readFile(fullPath, 'utf8'),
        ]);

        let parsed: Partial<PlatformBackupDocument> | null = null;
        try {
          parsed = JSON.parse(content);
        } catch {
          parsed = null;
        }

        return {
          filename,
          sizeBytes: stat.size,
          createdAt: stat.mtime.toISOString(),
          exportedAt: parsed?.exportedAt ?? null,
          exportedBy: parsed?.exportedBy ?? null,
          bankIncluded: Boolean(parsed?.bankIncluded),
          siaIncluded: Boolean(parsed?.siaIncluded),
          lessonsIncluded: Boolean(parsed?.lessonsIncluded),
          counts: parsed?.counts ?? {},
        };
      })
    );

    return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  } catch {
    return [];
  }
}

export async function readPlatformSnapshot(filename: string): Promise<string | null> {
  const cleanName = path.basename(filename || '').trim();
  if (!SAFE_PLATFORM_FILENAME_RE.test(cleanName)) {
    return null;
  }

  try {
    return await fs.readFile(path.join(BACKUP_DIR, cleanName), 'utf8');
  } catch {
    return null;
  }
}

export function validatePlatformBackupPayload(raw: unknown): {
  document?: PlatformBackupDocument;
  error?: string;
} {
  let obj: any = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return { error: 'Skedari JSON i backup-it nuk është i vlefshëm (JSON parse error).' };
    }
  }

  if (!obj || typeof obj !== 'object') {
    return { error: 'Struktura e backup-it mungon ose është e pavlefshme.' };
  }
  if (obj.format !== 'cyberrange-platform-backup' || obj.version !== 1) {
    return { error: 'Ky skedar nuk është një backup zyrtar i CyberRange Platform (v1).' };
  }
  if (!obj.core || typeof obj.core !== 'object') {
    return { error: 'Seksioni `core` mungon në skedarin e backup-it.' };
  }

  const requiredArrays = ['users', 'challenges'] as const;
  for (const key of requiredArrays) {
    if (!Array.isArray(obj.core[key])) {
      return { error: `Fusha core.${key} mungon ose nuk është listë.` };
    }
  }

  return { document: obj as PlatformBackupDocument };
}

function asDateOrNow(val: unknown): Date {
  if (val instanceof Date) return val;
  if (typeof val === 'string' || typeof val === 'number') {
    const d = new Date(val);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return new Date();
}

function asNullableDate(val: unknown): Date | null {
  if (!val) return null;
  const d = new Date(val as string);
  return Number.isNaN(d.getTime()) ? null : d;
}

export async function restoreFullPlatform(opts: {
  document: PlatformBackupDocument;
  mode: PlatformRestoreMode;
  dryRun: boolean;
  restoreBank: boolean;
  restoreSia?: boolean;
  restoreLessons?: boolean;
  actor: string;
}) {
  const { document, mode, dryRun, restoreBank, actor } = opts;
  const restoreSia = opts.restoreSia !== false;
  const restoreLessons = opts.restoreLessons !== false;
  const core = document.core;

  const incomingCounts: Record<string, number> = {
    users: core.users?.length ?? 0,
    challenges: core.challenges?.length ?? 0,
    submissions: core.submissions?.length ?? 0,
    pointAdjustments: core.pointAdjustments?.length ?? 0,
    pointConversions: core.pointConversions?.length ?? 0,
    verificationRequests: core.verificationRequests?.length ?? 0,
    challengeUserAccesses: core.challengeUserAccesses?.length ?? 0,
    teamChallengeProjects: core.teamChallengeProjects?.length ?? 0,
    teamPointAwards: core.teamPointAwards?.length ?? 0,
    notifications: core.notifications?.length ?? 0,
    notificationReads: core.notificationReads?.length ?? 0,
    bugReports: core.bugReports?.length ?? 0,
    closedInstances: core.closedInstances?.length ?? 0,
    bankAccounts: document.bank?.accounts?.length ?? 0,
    bankDailyRates: document.bank?.dailyRates?.length ?? 0,
    bankTransactions: document.bank?.transactions?.length ?? 0,
    bankCreditRequests: document.bank?.creditRequests?.length ?? 0,
    bankSettlementLogs: document.bank?.settlementLogs?.length ?? 0,
    siaKnowledge: document.sia?.knowledge?.length ?? 0,
    siaConversations: document.sia?.conversations?.length ?? 0,
    siaMessages: document.sia?.messages?.length ?? 0,
    lessonsItems: document.lessons?.lessons?.length ?? 0,
    lessonsProgress: document.lessons?.progress?.length ?? 0,
    lessonsWiki: document.lessons?.wikiEntries?.length ?? 0,
    // Përfshin edhe tutorialet dhe tentativat e ushtrimeve/kuizeve në dry-run për përputhje të plotë me eksportin.
    lessonsTutorials: document.lessons?.tutorials?.length ?? 0,
    lessonsExercises: document.lessons?.exercises?.length ?? 0,
    lessonsExerciseAttempts: document.lessons?.exerciseAttempts?.length ?? 0,
    lessonsQuizQuestions: document.lessons?.quizQuestions?.length ?? 0,
    lessonsQuizAttempts: document.lessons?.quizAttempts?.length ?? 0,
  };

  if (dryRun) {
    const [curUsers, curChallenges, curSubmissions] = await Promise.all([
      prisma.user.count(),
      prisma.challenge.count(),
      prisma.submission.count(),
    ]);
    return {
      dryRun: true,
      mode,
      exportedAt: document.exportedAt,
      exportedBy: document.exportedBy,
      bankIncludedInBackup: Boolean(document.bank),
      willRestoreBank: Boolean(restoreBank && document.bank),
      siaIncludedInBackup: Boolean(document.sia),
      willRestoreSia: Boolean(restoreSia && document.sia),
      lessonsIncludedInBackup: Boolean(document.lessons),
      willRestoreLessons: Boolean(restoreLessons && document.lessons),
      incomingCounts,
      currentCounts: {
        users: curUsers,
        challenges: curChallenges,
        submissions: curSubmissions,
      },
    };
  }

  // Always create pre-restore safety snapshot before mutating live database
  const safety = await exportFullPlatformAndSnapshot(actor, 'platform-pre-restore').catch(
    () => null
  );

  if (mode === 'replace_all') {
    const activeInstances = await prisma.instance.findMany({
      where: {
        status: {
          in: [InstanceStatus.PROVISIONING, InstanceStatus.RUNNING, InstanceStatus.STOPPING],
        },
      },
      include: { challenge: { select: { runtimeType: true } } },
    });

    for (const inst of activeInstances) {
      await deprovisionTrackedInstance(inst, inst.challenge?.runtimeType).catch((err) => {
        console.warn('[PlatformBackup] Deprovision warning before replace_all restore:', err);
      });
    }
  }

  await prisma.$transaction(
    async (tx) => {
      if (mode === 'replace_all') {
        await tx.notificationRead.deleteMany({});
        await tx.notification.deleteMany({});
        await tx.bugReport.deleteMany({});
        await tx.teamPointAward.deleteMany({});
        await tx.teamChallengeProject.deleteMany({});
        await tx.challengeUserAccess.deleteMany({});
        await tx.verificationRequest.deleteMany({});
        await tx.pointConversion.deleteMany({});
        await tx.pointAdjustment.deleteMany({});
        await tx.submission.deleteMany({});
        await tx.instance.deleteMany({});
        await tx.session.deleteMany({});
        await tx.challenge.deleteMany({});
        await tx.user.deleteMany({});
        await tx.systemSetting.deleteMany({});
      }

      // 1. System Settings
      for (const s of core.systemSettings || []) {
        await tx.systemSetting.upsert({
          where: { id: String(s.id || 'default') },
          create: {
            id: String(s.id || 'default'),
            maintenanceEnabled: Boolean(s.maintenanceEnabled),
            maintenanceMessage: s.maintenanceMessage ?? null,
            maintenanceUpdatedBy: s.maintenanceUpdatedBy ?? null,
            maintenanceUpdatedAt: asNullableDate(s.maintenanceUpdatedAt),
          },
          update: {
            maintenanceEnabled: Boolean(s.maintenanceEnabled),
            maintenanceMessage: s.maintenanceMessage ?? null,
            maintenanceUpdatedBy: s.maintenanceUpdatedBy ?? null,
            maintenanceUpdatedAt: asNullableDate(s.maintenanceUpdatedAt),
          },
        });
      }

      // 2. Users (track live ID mapping in merge mode cleanly)
      const userIdMap = new Map<string, string>();
      const validUserIds = new Set<string>();
      if (mode === 'merge') {
        const existingUsers = await tx.user.findMany({ select: { id: true } });
        existingUsers.forEach((u) => validUserIds.add(u.id));
      }

      for (const u of core.users || []) {
        const origId = String(u.id);
        const username = String(u.username);
        const email = String(u.email);
        const targetTeam: TeamType | null =
          u.team === 'RED' || u.team === 'PURPLE' || u.team === 'BLUE' ? u.team : null;
        const role: Role = u.role === 'ADMIN' ? Role.ADMIN : Role.USER;

        const existingMatch =
          mode === 'merge'
            ? await tx.user.findFirst({
                where: { OR: [{ id: origId }, { username }, { email }] },
              })
            : null;

        if (existingMatch) {
          const updated = await tx.user.update({
            where: { id: existingMatch.id },
            data: {
              displayName: String(u.displayName || existingMatch.displayName),
              role,
              level: String(u.level || 'Easy'),
              preferredNode: String(u.preferredNode || 'AUTO'),
              assignedNode: u.assignedNode ?? null,
              team: targetTeam,
              isTester: Boolean(u.isTester),
              convertedPoints: Number(u.convertedPoints) || 0,
            },
          });
          userIdMap.set(origId, updated.id);
          validUserIds.add(updated.id);
        } else {
          const created = await tx.user.create({
            data: {
              id: origId,
              username,
              email,
              displayName: String(u.displayName || username),
              role,
              level: String(u.level || 'Easy'),
              preferredNode: String(u.preferredNode || 'AUTO'),
              assignedNode: u.assignedNode ?? null,
              team: targetTeam,
              isTester: Boolean(u.isTester),
              convertedPoints: Number(u.convertedPoints) || 0,
              createdAt: asDateOrNow(u.createdAt),
            },
          });
          userIdMap.set(origId, created.id);
          validUserIds.add(created.id);
        }
      }

      // 3. Challenges
      const challengeIdMap = new Map<string, string>();
      const validChallengeIds = new Set<string>();
      if (mode === 'merge') {
        const existingChallenges = await tx.challenge.findMany({ select: { id: true } });
        existingChallenges.forEach((c) => validChallengeIds.add(c.id));
      }

      for (const c of core.challenges || []) {
        const origId = String(c.id);
        const slug = String(c.slug);
        const targetTeam: TeamType | null =
          c.targetTeam === 'RED' || c.targetTeam === 'PURPLE' || c.targetTeam === 'BLUE'
            ? c.targetTeam
            : null;

        const existingCh =
          mode === 'merge'
            ? await tx.challenge.findFirst({ where: { OR: [{ id: origId }, { slug }] } })
            : null;

        const chData = {
          slug,
          name: String(c.name),
          description: String(c.description || ''),
          category: String(c.category || 'Web Security'),
          difficulty: String(c.difficulty || 'Medium'),
          points: Number(c.points) || 500,
          isEnabled: c.isEnabled !== false,
          targetTeam,
          runtimeType: String(c.runtimeType || 'PROXMOX_CT'),
          proxmoxNode: String(c.proxmoxNode || 'AUTO'),
          templateNode: c.templateNode ?? null,
          templateId: Number(c.templateId) || 101,
          cpuCores: Number(c.cpuCores) || 1,
          ramMB: Number(c.ramMB) || 1024,
          diskGB: Number(c.diskGB) || 8,
          storagePool: String(c.storagePool || 'local-lvm'),
          connectionType: String(c.connectionType || 'HTTP'),
          dockerImage: String(c.dockerImage || 'bkimminich/juice-shop:v16.0.0'),
          internalPort: Number(c.internalPort) || 3000,
          links: (c.links ?? []) as Prisma.InputJsonValue,
          verificationType: String(c.verificationType || 'FLAG'),
          flag: c.flag ?? null,
          dynamicFlag: Boolean(c.dynamicFlag),
          flagCaseSensitive: c.flagCaseSensitive !== false,
          autoCheckType: String(c.autoCheckType || 'HTTP_API'),
          autoCheckConfig: (c.autoCheckConfig ?? {}) as Prisma.InputJsonValue,
          manualInstructions: c.manualInstructions ?? null,
        };

        if (existingCh) {
          const updated = await tx.challenge.update({
            where: { id: existingCh.id },
            data: chData,
          });
          challengeIdMap.set(origId, updated.id);
          validChallengeIds.add(updated.id);
        } else {
          const created = await tx.challenge.create({
            data: {
              id: origId,
              ...chData,
              createdAt: asDateOrNow(c.createdAt),
            },
          });
          challengeIdMap.set(origId, created.id);
          validChallengeIds.add(created.id);
        }
      }

      const mapUserId = (orig: string): string | null => {
        const mapped = userIdMap.get(orig) ?? orig;
        return validUserIds.has(mapped) ? mapped : null;
      };
      const mapChallengeId = (orig: string | null | undefined): string | null => {
        if (!orig) return null;
        const mapped = challengeIdMap.get(orig) ?? orig;
        return validChallengeIds.has(mapped) ? mapped : null;
      };

      // 4. Submissions
      for (const s of core.submissions || []) {
        const userId = mapUserId(String(s.userId));
        const challengeId = mapChallengeId(String(s.challengeId));
        if (!userId || !challengeId) continue;
        await tx.submission.upsert({
          where: { userId_challengeId: { userId, challengeId } },
          create: {
            id: String(s.id),
            userId,
            challengeId,
            instanceId: s.instanceId ?? null,
            flag: String(s.flag || ''),
            verificationMethod: String(s.verificationMethod || 'FLAG'),
            points: Number(s.points) || 0,
            scoreBreakdown: (s.scoreBreakdown ?? {}) as Prisma.InputJsonValue,
            notes: s.notes ?? null,
            reviewedById: s.reviewedById ?? null,
            solvedAt: asDateOrNow(s.solvedAt),
          },
          update: {
            points: Number(s.points) || 0,
            verificationMethod: String(s.verificationMethod || 'FLAG'),
            scoreBreakdown: (s.scoreBreakdown ?? {}) as Prisma.InputJsonValue,
            notes: s.notes ?? null,
          },
        });
      }

      // 5. Point Adjustments
      for (const a of core.pointAdjustments || []) {
        const userId = mapUserId(String(a.userId));
        if (!userId) continue;
        await tx.pointAdjustment.upsert({
          where: { id: String(a.id) },
          create: {
            id: String(a.id),
            userId,
            deltaPoints: Number(a.deltaPoints) || 0,
            reason: String(a.reason || ''),
            createdById: a.createdById ?? null,
            createdAt: asDateOrNow(a.createdAt),
          },
          update: {
            deltaPoints: Number(a.deltaPoints) || 0,
            reason: String(a.reason || ''),
          },
        });
      }

      // 6. Point Conversions
      for (const pc of core.pointConversions || []) {
        const userId = mapUserId(String(pc.userId));
        if (!userId) continue;
        await tx.pointConversion.upsert({
          where: {
            userId_settlementDate: {
              userId,
              settlementDate: String(pc.settlementDate),
            },
          },
          create: {
            id: String(pc.id),
            userId,
            settlementDate: String(pc.settlementDate),
            pointsConverted: Number(pc.pointsConverted) || 0,
            copperAwarded: Number(pc.copperAwarded) || 0,
            createdAt: asDateOrNow(pc.createdAt),
          },
          update: {
            pointsConverted: Number(pc.pointsConverted) || 0,
            copperAwarded: Number(pc.copperAwarded) || 0,
          },
        });
      }

      // 7. Verification Requests
      for (const vr of core.verificationRequests || []) {
        const userId = mapUserId(String(vr.userId));
        const challengeId = mapChallengeId(String(vr.challengeId));
        if (!userId || !challengeId) continue;
        const status: ReviewStatus =
          vr.status === 'APPROVED' || vr.status === 'REJECTED' ? vr.status : ReviewStatus.PENDING;
        await tx.verificationRequest.upsert({
          where: { id: String(vr.id) },
          create: {
            id: String(vr.id),
            userId,
            challengeId,
            instanceId: vr.instanceId ?? null,
            status,
            submissionUrl: vr.submissionUrl ?? null,
            notes: String(vr.notes || ''),
            reviewerNotes: vr.reviewerNotes ?? null,
            reviewedById: vr.reviewedById ?? null,
            reviewedAt: asNullableDate(vr.reviewedAt),
            createdAt: asDateOrNow(vr.createdAt),
          },
          update: {
            status,
            reviewerNotes: vr.reviewerNotes ?? null,
            reviewedById: vr.reviewedById ?? null,
            reviewedAt: asNullableDate(vr.reviewedAt),
          },
        });
      }

      // 8. Challenge User Access / Cheat Blocks
      for (const acc of core.challengeUserAccesses || []) {
        const userId = mapUserId(String(acc.userId));
        const challengeId = mapChallengeId(String(acc.challengeId));
        if (!userId || !challengeId) continue;
        const status: ChallengeAccessStatus =
          acc.status === 'BLOCKED' ? ChallengeAccessStatus.BLOCKED : ChallengeAccessStatus.NORMAL;
        await tx.challengeUserAccess.upsert({
          where: { userId_challengeId: { userId, challengeId } },
          create: {
            id: String(acc.id),
            userId,
            challengeId,
            status,
            penaltyPoints: Number(acc.penaltyPoints) || 0,
            reason: acc.reason ?? null,
            blockedAt: asNullableDate(acc.blockedAt),
            unblockedAt: asNullableDate(acc.unblockedAt),
            unblockedById: acc.unblockedById ?? null,
            createdAt: asDateOrNow(acc.createdAt),
          },
          update: {
            status,
            penaltyPoints: Number(acc.penaltyPoints) || 0,
            reason: acc.reason ?? null,
            blockedAt: asNullableDate(acc.blockedAt),
            unblockedAt: asNullableDate(acc.unblockedAt),
            unblockedById: acc.unblockedById ?? null,
          },
        });
      }

      // 9. Team Challenge Projects (with binary PDF)
      const validProjectIds = new Set<string>();
      for (const p of core.teamChallengeProjects || []) {
        const uploadedById = mapUserId(String(p.uploadedById));
        if (!uploadedById) continue;
        const team: TeamType =
          p.team === 'PURPLE' ? TeamType.PURPLE : p.team === 'BLUE' ? TeamType.BLUE : TeamType.RED;
        const status: TeamVerdictStatus =
          p.status === 'WON'
            ? TeamVerdictStatus.WON
            : p.status === 'LOST'
            ? TeamVerdictStatus.LOST
            : TeamVerdictStatus.PENDING;
        // Siguri & Graceful Degradation: validojmë PDF-në (%PDF- + max 10 MB) para ruajtjes në DB.
        // Për teamChallengeProjects, pdfData është NOT NULL ndaj anashkalojmë rreshtin e korruptuar.
        const parsedPdf = decodeAndValidatePdfBase64(p.pdfDataBase64, p.pdfFileName || 'project.pdf');
        if (parsedPdf.error || !parsedPdf.buffer || !parsedPdf.fileName) {
          console.warn(
            `[PlatformBackup] Skipping teamChallengeProject id=${String(p.id)} due to invalid PDF: ${parsedPdf.error || 'invalid PDF'}`
          );
          continue;
        }
        const pdfBuffer = parsedPdf.buffer;
        const challengeId = mapChallengeId(p.challengeId);

        const row = await tx.teamChallengeProject.upsert({
          where: { id: String(p.id) },
          create: {
            id: String(p.id),
            team,
            title: String(p.title),
            description: p.description ?? null,
            challengeId,
            uploadedById,
            pdfFileName: parsedPdf.fileName,
            pdfMimeType: 'application/pdf',
            pdfSizeBytes: pdfBuffer.length,
            pdfData: pdfBuffer,
            status,
            totalPointsAwarded: Number(p.totalPointsAwarded) || 0,
            pointsPerMember: Number(p.pointsPerMember) || 0,
            memberCountAtVerdict: Number(p.memberCountAtVerdict) || 0,
            adminNotes: p.adminNotes ?? null,
            reviewedById: p.reviewedById ?? null,
            reviewedAt: asNullableDate(p.reviewedAt),
            createdAt: asDateOrNow(p.createdAt),
          },
          update: {
            challengeId,
            status,
            totalPointsAwarded: Number(p.totalPointsAwarded) || 0,
            pointsPerMember: Number(p.pointsPerMember) || 0,
            memberCountAtVerdict: Number(p.memberCountAtVerdict) || 0,
            adminNotes: p.adminNotes ?? null,
            reviewedById: p.reviewedById ?? null,
            reviewedAt: asNullableDate(p.reviewedAt),
          },
        });
        validProjectIds.add(row.id);
      }

      // 10. Team Point Awards
      for (const aw of core.teamPointAwards || []) {
        const projectId = String(aw.projectId);
        const userId = mapUserId(String(aw.userId));
        if (!userId || !validProjectIds.has(projectId)) continue;
        const team: TeamType =
          aw.team === 'PURPLE' ? TeamType.PURPLE : aw.team === 'BLUE' ? TeamType.BLUE : TeamType.RED;
        await tx.teamPointAward.upsert({
          where: { projectId_userId: { projectId, userId } },
          create: {
            id: String(aw.id),
            projectId,
            userId,
            team,
            challengeId: mapChallengeId(aw.challengeId),
            points: Number(aw.points) || 0,
            note: aw.note ?? null,
            awardedById: aw.awardedById ?? null,
            createdAt: asDateOrNow(aw.createdAt),
          },
          update: {
            points: Number(aw.points) || 0,
            note: aw.note ?? null,
          },
        });
      }

      // 11. Notifications & Reads
      const validNotificationIds = new Set<string>();
      for (const n of core.notifications || []) {
        const severity: NotificationSeverity =
          n.severity === 'SUCCESS' || n.severity === 'WARNING' || n.severity === 'URGENT'
            ? n.severity
            : NotificationSeverity.INFO;
        const targetType: NotificationTargetType =
          n.targetType === 'LEVEL' ||
          n.targetType === 'CHALLENGE' ||
          n.targetType === 'TEAM'
            ? n.targetType
            : NotificationTargetType.ALL;
        const targetTeam: TeamType | null =
          n.targetTeam === 'RED' || n.targetTeam === 'PURPLE' || n.targetTeam === 'BLUE'
            ? n.targetTeam
            : null;
        const row = await tx.notification.upsert({
          where: { id: String(n.id) },
          create: {
            id: String(n.id),
            title: String(n.title),
            message: String(n.message || ''),
            severity,
            targetType,
            targetLevel: n.targetLevel ?? null,
            targetChallengeId: mapChallengeId(n.targetChallengeId),
            targetTeam,
            isActive: n.isActive !== false,
            expiresAt: asNullableDate(n.expiresAt),
            createdById: String(n.createdById || 'admin'),
            createdByName: String(n.createdByName || 'Admin'),
            createdAt: asDateOrNow(n.createdAt),
          },
          update: {
            title: String(n.title),
            message: String(n.message || ''),
            isActive: n.isActive !== false,
            expiresAt: asNullableDate(n.expiresAt),
          },
        });
        validNotificationIds.add(row.id);
      }

      for (const r of core.notificationReads || []) {
        const notificationId = String(r.notificationId);
        const userId = mapUserId(String(r.userId));
        if (!userId || !validNotificationIds.has(notificationId)) continue;
        await tx.notificationRead.upsert({
          where: { notificationId_userId: { notificationId, userId } },
          create: {
            id: String(r.id),
            notificationId,
            userId,
            readAt: asDateOrNow(r.readAt),
          },
          update: {},
        });
      }

      // 12. Bug & Violation Reports
      for (const br of core.bugReports || []) {
        const userId = mapUserId(String(br.userId));
        if (!userId) continue;
        const category: ReportCategory =
          br.category === 'VIOLATION' ? ReportCategory.VIOLATION : ReportCategory.BUG;
        const status: ReportStatus =
          br.status === 'REVIEWING' || br.status === 'RESOLVED' || br.status === 'DISMISSED'
            ? br.status
            : ReportStatus.OPEN;
        // Siguri & Graceful Degradation: valido PDF-në (%PDF- + max 10 MB); nëse dështon, ruaj raportin pa PDF.
        let pdfBuffer: Buffer | null = null;
        let pdfFileName: string | null = null;
        let pdfMimeType: string | null = null;
        let pdfSizeBytes: number | null = null;
        if (typeof br.pdfDataBase64 === 'string' && br.pdfDataBase64.trim()) {
          const parsedPdf = decodeAndValidatePdfBase64(br.pdfDataBase64, br.pdfFileName || 'report.pdf');
          if (parsedPdf.error || !parsedPdf.buffer || !parsedPdf.fileName) {
            console.warn(
              `[PlatformBackup] Skipping invalid PDF during restore for bugReport id=${String(br.id)}: ${parsedPdf.error || 'invalid PDF'}`
            );
          } else {
            pdfBuffer = parsedPdf.buffer;
            pdfFileName = parsedPdf.fileName;
            pdfMimeType = 'application/pdf';
            pdfSizeBytes = pdfBuffer.length;
          }
        }
        await tx.bugReport.upsert({
          where: { id: String(br.id) },
          create: {
            id: String(br.id),
            userId,
            category,
            title: String(br.title),
            description: String(br.description || ''),
            challengeId: mapChallengeId(br.challengeId),
            pageContext: br.pageContext ?? null,
            pdfFileName,
            pdfMimeType,
            pdfSizeBytes,
            pdfData: pdfBuffer,
            status,
            adminReply: br.adminReply ?? null,
            reviewedById: br.reviewedById ?? null,
            reviewedByName: br.reviewedByName ?? null,
            reviewedAt: asNullableDate(br.reviewedAt),
            createdAt: asDateOrNow(br.createdAt),
          },
          update: {
            status,
            adminReply: br.adminReply ?? null,
            reviewedById: br.reviewedById ?? null,
            reviewedByName: br.reviewedByName ?? null,
            reviewedAt: asNullableDate(br.reviewedAt),
            // Vala C: përdor metadata-n e sanitizuar nga decodeAndValidatePdfBase64 (jo vlerat raw nga JSON).
            ...(pdfBuffer && pdfFileName
              ? {
                  pdfFileName,
                  pdfMimeType: 'application/pdf',
                  pdfSizeBytes: pdfBuffer.length,
                  pdfData: pdfBuffer,
                }
              : {}),
          },
        });
      }

      // 13. Closed historical Instances (skip unique runtime conflicts cleanly)
      for (const inst of core.closedInstances || []) {
        const userId = mapUserId(String(inst.userId));
        const challengeId = mapChallengeId(String(inst.challengeId));
        if (!userId || !challengeId) continue;
        const existingInst = await tx.instance.findUnique({ where: { id: String(inst.id) } });
        if (existingInst) continue;
        const status: InstanceStatus =
          inst.status === 'EXPIRED'
            ? InstanceStatus.EXPIRED
            : inst.status === 'FAILED'
            ? InstanceStatus.FAILED
            : InstanceStatus.STOPPED;
        await tx.instance
          .create({
            data: {
              id: String(inst.id),
              userId,
              challengeId,
              vmid: null,
              lastVmid: inst.lastVmid ?? null,
              proxmoxNode: inst.proxmoxNode ?? null,
              ipAddress: inst.ipAddress ?? null,
              connectionUrl: inst.connectionUrl ?? null,
              containerId: null,
              containerName: String(inst.containerName || `restored-${inst.id.slice(0, 8)}`),
              subdomain: String(inst.subdomain || `restored-${inst.id.slice(0, 8)}`),
              hostUrl: String(inst.hostUrl || ''),
              remoteNodeIp: String(inst.remoteNodeIp || ''),
              internalPort: Number(inst.internalPort) || 3000,
              status,
              attemptNumber: Number(inst.attemptNumber) || 1,
              extensionsCount: Number(inst.extensionsCount) || 0,
              stopReason: inst.stopReason ?? null,
              dynamicFlag: inst.dynamicFlag ?? null,
              verifyToken: null,
              createdAt: asDateOrNow(inst.createdAt),
              startedAt: asNullableDate(inst.startedAt),
              expiresAt: asDateOrNow(inst.expiresAt),
              stoppedAt: asNullableDate(inst.stoppedAt),
            },
          })
          .catch(() => null);
      }
    },
    { timeout: 60_000 }
  );

  labProxyService.invalidateCache();

  let bankResult: { restored: boolean; error: string | null; counts?: Record<string, number> } = {
    restored: false,
    error: null,
  };

  if (restoreBank && document.bank) {
    bankResult = await restoreBankDatabase(mode, document.bank);
  }

  let siaResult: { restored: boolean; error: string | null; counts?: Record<string, number> } = {
    restored: false,
    error: null,
  };

  if (restoreSia && document.sia) {
    siaResult = await restoreSiaDatabase(mode, document.sia);
  }

  let lessonsResult: { restored: boolean; error: string | null } = {
    restored: false,
    error: null,
  };

  if (restoreLessons && document.lessons) {
    lessonsResult = await restoreLessonsDatabase(mode, document.lessons);
  }

  const hasSubsystemError = Boolean(bankResult.error || siaResult.error || lessonsResult.error);

  return {
    success: !hasSubsystemError,
    partialFailure: hasSubsystemError,
    dryRun: false,
    mode,
    safetyBackupFile: safety?.filename ?? null,
    incomingCounts,
    bankRequested: Boolean(restoreBank && document.bank),
    bankRestored: bankResult.restored,
    bankError: bankResult.error,
    siaRequested: Boolean(restoreSia && document.sia),
    siaRestored: siaResult.restored,
    siaError: siaResult.error,
    lessonsRequested: Boolean(restoreLessons && document.lessons),
    lessonsRestored: lessonsResult.restored,
    lessonsError: lessonsResult.error,
  };
}
