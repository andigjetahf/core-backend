import { Request, Response } from 'express';
import {
  exportFullPlatformAndSnapshot,
  listPlatformSnapshots,
  PlatformRestoreMode,
  readPlatformSnapshot,
  restoreFullPlatform,
  validatePlatformBackupPayload,
} from '../services/platform-backup.service';
import { auditLog } from '../lib/audit-log';

export const backupPlatformTotal = async (req: Request, res: Response): Promise<void> => {
  try {
    const actor = req.user?.displayName || req.user?.username || 'Admin';
    const { json, filename, document } = await exportFullPlatformAndSnapshot(actor, 'platform');

    auditLog('ADMIN_PLATFORM_BACKUP_EXPORTED', {
      adminId: req.user?.id,
      filename,
      bankIncluded: document.bankIncluded,
      counts: document.counts,
    });

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).send(json);
  } catch (err) {
    console.error('[PlatformBackupController] backupPlatformTotal error:', err);
    res.status(500).json({ error: 'Dështoi gjenerimi i BackUp-it Total të platformës.' });
  }
};

export const listPlatformBackupSnapshots = async (_req: Request, res: Response): Promise<void> => {
  try {
    const snapshots = await listPlatformSnapshots();
    res.status(200).json(snapshots);
  } catch (err) {
    console.error('[PlatformBackupController] listPlatformBackupSnapshots error:', err);
    res.status(500).json({ error: 'Dështoi leximi i snapshot-eve të platformës.' });
  }
};

export const downloadPlatformBackupSnapshot = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { filename } = req.params;
    const json = await readPlatformSnapshot(filename);
    if (!json) {
      res.status(404).json({ error: 'Snapshot-i i platformës nuk u gjet.' });
      return;
    }

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${filename.replace(/[^a-zA-Z0-9._-]/g, '_')}"`
    );
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).send(json);
  } catch (err) {
    console.error('[PlatformBackupController] downloadPlatformBackupSnapshot error:', err);
    res.status(500).json({ error: 'Dështoi shkarkimi i snapshot-it të platformës.' });
  }
};

export const restorePlatformTotal = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      backupJson,
      backupData,
      backupFilename,
      mode: rawMode,
      dryRun,
      restoreBank,
      restoreSia,
      restoreLessons,
    } = (req.body || {}) as {
      backupJson?: string;
      backupData?: unknown;
      backupFilename?: string;
      mode?: string;
      dryRun?: boolean;
      restoreBank?: boolean;
      restoreSia?: boolean;
      restoreLessons?: boolean;
    };

    const mode: PlatformRestoreMode = rawMode === 'replace_all' ? 'replace_all' : 'merge';

    let rawInput: unknown = backupData ?? backupJson;
    if (!rawInput && backupFilename) {
      const snapshotJson = await readPlatformSnapshot(backupFilename);
      if (!snapshotJson) {
        res.status(404).json({ error: 'Snapshot-i i platformës nuk u gjet në server.' });
        return;
      }
      rawInput = snapshotJson;
    }

    if (!rawInput) {
      res.status(400).json({
        error: 'Ju lutem ngarkoni një skedar JSON të backup-it ose zgjidhni një snapshot.',
      });
      return;
    }

    const parsed = validatePlatformBackupPayload(rawInput);
    if (parsed.error || !parsed.document) {
      res.status(400).json({ error: parsed.error || 'Skedar i pavlefshëm backup-i.' });
      return;
    }

    const actor = req.user?.displayName || req.user?.username || 'Admin';
    const result = await restoreFullPlatform({
      document: parsed.document,
      mode,
      dryRun: Boolean(dryRun),
      restoreBank: restoreBank !== false,
      restoreSia: restoreSia !== false,
      restoreLessons: restoreLessons !== false,
      actor,
    });

    if (!dryRun) {
      auditLog('ADMIN_PLATFORM_RESTORED', {
        adminId: req.user?.id,
        mode,
        bankRestored: (result as any).bankRestored,
        siaRestored: (result as any).siaRestored,
        lessonsRestored: (result as any).lessonsRestored,
        safetyBackupFile: (result as any).safetyBackupFile,
      });
    }

    res.status(200).json(result);
  } catch (err: any) {
    console.error('[PlatformBackupController] restorePlatformTotal error:', err);
    res.status(500).json({
      error: 'Dështoi rikthimi (Restore Total) i platformës.',
      details: err?.message,
    });
  }
};
