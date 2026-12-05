import fs from 'node:fs/promises';
import path from 'node:path';
import { prisma } from '../lib/prisma';
import { parseChallengesCsv, serializeChallengesToCsv } from '../lib/challenge-csv';

const BACKUP_DIR = process.env.CHALLENGE_BACKUP_DIR || path.resolve(process.cwd(), 'backups');
const MAX_SNAPSHOTS = 25;
const SAFE_FILENAME_RE = /^challenges-[a-zA-Z0-9._-]+\.csv$/;

export interface BackupSnapshotInfo {
  filename: string;
  sizeBytes: number;
  createdAt: string;
  challengeCount: number;
}

async function ensureBackupDir(): Promise<void> {
  await fs.mkdir(BACKUP_DIR, { recursive: true });
}

function buildSnapshotFilename(prefix = 'challenges'): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return `${prefix}-${stamp}.csv`;
}

async function pruneOldSnapshots(): Promise<void> {
  try {
    const entries = await fs.readdir(BACKUP_DIR, { withFileTypes: true });
    const csvFiles = entries
      .filter((e) => e.isFile() && SAFE_FILENAME_RE.test(e.name))
      .map((e) => e.name);

    if (csvFiles.length <= MAX_SNAPSHOTS) return;

    const withStats = await Promise.all(
      csvFiles.map(async (name) => {
        const st = await fs.stat(path.join(BACKUP_DIR, name));
        return { name, mtimeMs: st.mtimeMs };
      })
    );

    withStats.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of withStats.slice(MAX_SNAPSHOTS)) {
      await fs.unlink(path.join(BACKUP_DIR, stale.name)).catch(() => null);
    }
  } catch {
    // non-fatal
  }
}

export async function exportChallengesCsvAndSnapshot(prefix = 'challenges'): Promise<{
  csv: string;
  filename: string;
  count: number;
}> {
  const challenges = await prisma.challenge.findMany({
    orderBy: [{ category: 'asc' }, { name: 'asc' }],
  });

  const csv = serializeChallengesToCsv(challenges);
  const filename = buildSnapshotFilename(prefix);

  try {
    await ensureBackupDir();
    await fs.writeFile(path.join(BACKUP_DIR, filename), csv, 'utf8');
    await pruneOldSnapshots();
  } catch (err) {
    console.warn('[ChallengeBackup] Could not write server snapshot:', err);
  }

  return { csv, filename, count: challenges.length };
}

export async function listServerSnapshots(): Promise<BackupSnapshotInfo[]> {
  try {
    await ensureBackupDir();
    const entries = await fs.readdir(BACKUP_DIR, { withFileTypes: true });
    const csvFiles = entries
      .filter((e) => e.isFile() && SAFE_FILENAME_RE.test(e.name))
      .map((e) => e.name);

    const items = await Promise.all(
      csvFiles.map(async (filename) => {
        const fullPath = path.join(BACKUP_DIR, filename);
        const [stat, content] = await Promise.all([
          fs.stat(fullPath),
          fs.readFile(fullPath, 'utf8'),
        ]);
        const parsed = parseChallengesCsv(content);
        return {
          filename,
          sizeBytes: stat.size,
          createdAt: stat.mtime.toISOString(),
          challengeCount: parsed.rows.length,
        };
      })
    );

    return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  } catch {
    return [];
  }
}

export async function readServerSnapshot(filename: string): Promise<string | null> {
  const cleanName = path.basename(filename || '').trim();
  if (!SAFE_FILENAME_RE.test(cleanName)) {
    return null;
  }

  try {
    return await fs.readFile(path.join(BACKUP_DIR, cleanName), 'utf8');
  } catch {
    return null;
  }
}
