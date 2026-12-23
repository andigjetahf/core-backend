import { Request, Response } from 'express';
import { ReportCategory, ReportStatus } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { decodeAndValidatePdfBase64 } from '../lib/teams';
import { auditLog } from '../lib/audit-log';

const VALID_CATEGORIES = new Set<ReportCategory>([
  ReportCategory.VIOLATION,
  ReportCategory.BUG,
]);

const VALID_STATUSES = new Set<ReportStatus>([
  ReportStatus.OPEN,
  ReportStatus.REVIEWING,
  ReportStatus.RESOLVED,
  ReportStatus.DISMISSED,
]);

const REPORT_BASE_SELECT = {
  id: true,
  userId: true,
  category: true,
  title: true,
  description: true,
  challengeId: true,
  pageContext: true,
  pdfFileName: true,
  pdfMimeType: true,
  pdfSizeBytes: true,
  status: true,
  adminReply: true,
  reviewedById: true,
  reviewedByName: true,
  reviewedAt: true,
  createdAt: true,
  updatedAt: true,
  challenge: {
    select: { id: true, name: true, slug: true },
  },
} as const;

function formatReportDto<
  T extends { pdfFileName?: string | null; pdfSizeBytes?: number | null }
>(r: T) {
  return {
    ...r,
    hasPdf: Boolean(r.pdfFileName && r.pdfSizeBytes),
  };
}

export const getMyReports = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  try {
    const reports = await prisma.bugReport.findMany({
      where: {
        userId: req.user.id,
        // Hide internal ANTICHEAT:* violation alerts from the student's personal report history
        OR: [
          { pageContext: null },
          { NOT: { pageContext: { startsWith: 'ANTICHEAT:' } } },
        ],
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: REPORT_BASE_SELECT,
    });
    res.status(200).json(reports.map(formatReportDto));
  } catch (err) {
    console.error('[ReportController] getMyReports error:', err);
    res.status(500).json({ error: 'Failed to load your reports' });
  }
};

export const createReport = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  try {
    const {
      category,
      title,
      description,
      challengeId,
      pageContext,
      fileName,
      fileBase64,
    } = (req.body || {}) as {
      category?: string;
      title?: string;
      description?: string;
      challengeId?: string | null;
      pageContext?: string | null;
      fileName?: string;
      fileBase64?: string;
    };

    const resolvedCategory = String(category || 'BUG').toUpperCase() as ReportCategory;
    if (!VALID_CATEGORIES.has(resolvedCategory)) {
      res.status(400).json({ error: 'category must be VIOLATION or BUG' });
      return;
    }

    const cleanTitle = String(title || '').trim();
    const cleanDescription = String(description || '').trim();
    if (cleanTitle.length < 3 || cleanTitle.length > 200) {
      res.status(400).json({ error: 'Titulli i raportimit duhet të ketë 3 deri 200 karaktere.' });
      return;
    }
    if (cleanDescription.length < 5 || cleanDescription.length > 4000) {
      res.status(400).json({ error: 'Përshkrimi duhet të ketë 5 deri 4000 karaktere.' });
      return;
    }

    let validChallengeId: string | null = null;
    if (challengeId && String(challengeId).trim()) {
      const ch = await prisma.challenge.findUnique({
        where: { id: String(challengeId).trim() },
        select: { id: true },
      });
      if (!ch) {
        res.status(400).json({ error: 'Sfida e zgjedhur nuk ekziston.' });
        return;
      }
      validChallengeId = ch.id;
    }

    let pdfPayload: {
      pdfFileName?: string;
      pdfMimeType?: string;
      pdfSizeBytes?: number;
      pdfData?: Buffer;
    } = {};

    if (typeof fileBase64 === 'string' && fileBase64.trim()) {
      const parsedPdf = decodeAndValidatePdfBase64(fileBase64, fileName || 'argument-prove.pdf');
      if (parsedPdf.error || !parsedPdf.buffer || !parsedPdf.fileName) {
        res.status(400).json({ error: parsedPdf.error || 'Skedari PDF nuk është i vlefshëm.' });
        return;
      }
      pdfPayload = {
        pdfFileName: parsedPdf.fileName,
        pdfMimeType: 'application/pdf',
        pdfSizeBytes: parsedPdf.buffer.length,
        pdfData: parsedPdf.buffer,
      };
    }

    // Heq prefiksin e rezervuar ANTICHEAT: (case-insensitive) që klientët të mos falsifikojnë sinjalet anti-cheat.
    const rawPageContext = pageContext ? String(pageContext).trim().slice(0, 240) : '';
    const sanitizedPageContext = rawPageContext.replace(/^(?:ANTICHEAT:\s*)+/i, '').trim() || null;

    const created = await prisma.bugReport.create({
      data: {
        userId: req.user.id,
        category: resolvedCategory,
        title: cleanTitle,
        description: cleanDescription,
        challengeId: validChallengeId,
        pageContext: sanitizedPageContext,
        ...pdfPayload,
        status: ReportStatus.OPEN,
      },
      select: REPORT_BASE_SELECT,
    });

    auditLog('USER_SUBMITTED_REPORT', {
      userId: req.user.id,
      username: req.user.username,
      reportId: created.id,
      category: created.category,
      challengeId: validChallengeId,
      hasPdf: Boolean(created.pdfFileName),
    });

    res.status(201).json({
      success: true,
      message: 'Raportimi u dërgua direkt te Administratori.',
      report: formatReportDto(created),
    });
  } catch (err) {
    console.error('[ReportController] createReport error:', err);
    res.status(500).json({ error: 'Failed to submit report' });
  }
};

export const downloadReportPdf = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  try {
    const { id } = req.params;
    const [report, dbUser] = await Promise.all([
      prisma.bugReport.findUnique({
        where: { id },
        select: {
          id: true,
          userId: true,
          pdfFileName: true,
          pdfMimeType: true,
          pdfData: true,
        },
      }),
      prisma.user.findUnique({
        where: { id: req.user.id },
        select: { role: true },
      }),
    ]);

    if (!report || !report.pdfData || !report.pdfFileName) {
      res.status(404).json({ error: 'Ky raportim nuk ka dokument PDF të bashkangjitur.' });
      return;
    }

    const isAdmin = dbUser?.role === 'ADMIN';
    if (!dbUser || (!isAdmin && report.userId !== req.user.id)) {
      res.status(403).json({ error: 'Nuk keni leje ta hapni këtë dokument.' });
      return;
    }

    const forceDownload = String(req.query.download || '').toLowerCase() === 'true';
    const disposition = forceDownload ? 'attachment' : 'inline';

    // Vala C (Siguri XSS): forco gjithmonë application/pdf — mos beso pdfMimeType të ruajtur në DB.
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `${disposition}; filename="${report.pdfFileName.replace(/"/g, '')}"`
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).send(Buffer.from(report.pdfData));
  } catch (err) {
    console.error('[ReportController] downloadReportPdf error:', err);
    res.status(500).json({ error: 'Failed to serve report PDF' });
  }
};

export const listAdminReports = async (req: Request, res: Response): Promise<void> => {
  try {
    const rawStatus = String(req.query.status || 'ALL').toUpperCase();
    const rawCategory = String(req.query.category || 'ALL').toUpperCase();

    const where: Record<string, unknown> = {};
    if (VALID_STATUSES.has(rawStatus as ReportStatus)) {
      where.status = rawStatus;
    }
    if (VALID_CATEGORIES.has(rawCategory as ReportCategory)) {
      where.category = rawCategory;
    }

    const [reports, openCount, reviewingCount, resolvedCount, dismissedCount] = await Promise.all([
      prisma.bugReport.findMany({
        where,
        orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
        take: 250,
        select: {
          ...REPORT_BASE_SELECT,
          user: {
            select: { id: true, username: true, displayName: true, email: true, level: true, team: true },
          },
        },
      }),
      prisma.bugReport.count({ where: { status: ReportStatus.OPEN } }),
      prisma.bugReport.count({ where: { status: ReportStatus.REVIEWING } }),
      prisma.bugReport.count({ where: { status: ReportStatus.RESOLVED } }),
      prisma.bugReport.count({ where: { status: ReportStatus.DISMISSED } }),
    ]);

    res.status(200).json({
      reports: reports.map(formatReportDto),
      counts: {
        open: openCount,
        reviewing: reviewingCount,
        resolved: resolvedCount,
        dismissed: dismissedCount,
        total: openCount + reviewingCount + resolvedCount + dismissedCount,
      },
    });
  } catch (err) {
    console.error('[ReportController] listAdminReports error:', err);
    res.status(500).json({ error: 'Failed to load reports' });
  }
};

export const updateAdminReport = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { status, adminReply } = (req.body || {}) as {
      status?: string;
      adminReply?: string | null;
    };

    const existing = await prisma.bugReport.findUnique({ where: { id }, select: { id: true, status: true } });
    if (!existing) {
      res.status(404).json({ error: 'Raportimi nuk u gjet.' });
      return;
    }

    let nextStatus = existing.status;
    if (status !== undefined) {
      const normalized = String(status).toUpperCase() as ReportStatus;
      if (!VALID_STATUSES.has(normalized)) {
        res.status(400).json({ error: 'status must be OPEN, REVIEWING, RESOLVED, or DISMISSED' });
        return;
      }
      nextStatus = normalized;
    }

    const updated = await prisma.bugReport.update({
      where: { id },
      data: {
        status: nextStatus,
        ...(adminReply !== undefined
          ? { adminReply: adminReply ? String(adminReply).trim().slice(0, 4000) : null }
          : {}),
        reviewedById: req.user?.id ?? null,
        reviewedByName: req.user?.displayName || req.user?.username || 'Admin',
        reviewedAt: new Date(),
      },
      select: {
        ...REPORT_BASE_SELECT,
        user: {
          select: { id: true, username: true, displayName: true, email: true, level: true, team: true },
        },
      },
    });

    auditLog('ADMIN_UPDATED_REPORT', {
      adminId: req.user?.id,
      reportId: updated.id,
      status: updated.status,
    });

    res.status(200).json({ success: true, report: formatReportDto(updated) });
  } catch (err) {
    console.error('[ReportController] updateAdminReport error:', err);
    res.status(500).json({ error: 'Failed to update report' });
  }
};

export const deleteAdminReport = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const existing = await prisma.bugReport.findUnique({ where: { id }, select: { id: true } });
    if (!existing) {
      res.status(404).json({ error: 'Raportimi nuk u gjet.' });
      return;
    }

    await prisma.bugReport.delete({ where: { id } });
    res.status(200).json({ success: true, message: 'Raportimi u fshi.' });
  } catch (err) {
    console.error('[ReportController] deleteAdminReport error:', err);
    res.status(500).json({ error: 'Failed to delete report' });
  }
};
