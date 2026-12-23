import { createHash } from 'node:crypto';
import { Request, Response } from 'express';
import { prisma } from '../lib/prisma';

const LESSON_REWARD_POINTS_MAX = 100;
export const WIKI_APPROVAL_REWARD_POINTS = 200;

// Gjeneron një ID deterministe në format UUID (saktësisht 36 karaktere, e sigurt për VARCHAR(36) në init.sql)
// që të garantohet idempotencë absolute (+100 pikë vetëm një herë për çdo çift user + lesson).
function buildLessonRewardAdjustmentId(userId: string, lessonId: string): string {
  const hex = createHash('sha256')
    .update(`lesson-reward:${userId}:${lessonId}`, 'utf8')
    .digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(
    17,
    20
  )}-${hex.slice(20, 32)}`;
}

// ID deterministe UUID (36 karaktere) për shpërblimin idempotent +200 pikë të miratimit Wiki.
export function buildWikiRewardAdjustmentId(userId: string, wikiEntryId: string): string {
  const hex = createHash('sha256')
    .update(`wiki-reward:${userId}:${wikiEntryId}`, 'utf8')
    .digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(
    17,
    20
  )}-${hex.slice(20, 32)}`;
}

// POST /api/internal/lessons/award-points — shton +100 pikë (një herë të vetme për mësim)
// përmes tabelës ekzistuese `PointAdjustment`, që pikët të hyjnë automatikisht në Scoreboard & Bankë.
export const awardLessonCompletionPoints = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = String(req.body?.userId || '').trim();
    const lessonId = String(req.body?.lessonId || '').trim();
    const lessonTitle = String(req.body?.lessonTitle || 'Mësim').trim().slice(0, 180);
    const requestedPoints = Number(req.body?.points);

    if (!userId || !lessonId) {
      res.status(400).json({ error: 'userId dhe lessonId janë të detyrueshme.' });
      return;
    }

    // Validojmë pikët: nuk kthejmë më heshturazi vlerat e pavlefshme (<= 0 ose NaN) në +100.
    if (!Number.isFinite(requestedPoints) || requestedPoints <= 0) {
      res.status(400).json({ error: 'points duhet të jetë një numër pozitiv i vlefshëm.' });
      return;
    }
    const deltaPoints = Math.min(LESSON_REWARD_POINTS_MAX, Math.round(requestedPoints));

    // Përjashtim për llogaritë e sistemit/arkivuara (njësoj si te shpërblimi Wiki).
    if (userId === 'system-starter' || userId === 'archived-user') {
      res.status(200).json({
        ok: true,
        skipped: true,
        alreadyAwarded: false,
        awardedPoints: 0,
        reason: 'Përdoruesi i sistemit/arkivuar nuk merr shpërblim pikësh.',
      });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, role: true, isTester: true },
    });
    if (!user) {
      res.status(404).json({ error: 'Përdoruesi nuk u gjet.' });
      return;
    }

    // Përjashtim i rreptë për ADMIN — shpërblimi +100 pikë u takon vetëm USER / CTFTester.
    if (user.role === 'ADMIN') {
      res.status(200).json({
        ok: true,
        skipped: true,
        alreadyAwarded: false,
        awardedPoints: 0,
        reason: 'Llogaritë ADMIN përjashtohen nga shpërblimi +100 pikë i mësimeve.',
      });
      return;
    }

    const adjustmentId = buildLessonRewardAdjustmentId(userId, lessonId);
    const existing = await prisma.pointAdjustment.findUnique({
      where: { id: adjustmentId },
      select: { id: true, deltaPoints: true },
    });
    if (existing) {
      res.status(200).json({
        ok: true,
        alreadyAwarded: true,
        adjustmentId: existing.id,
        awardedPoints: existing.deltaPoints,
      });
      return;
    }

    try {
      const created = await prisma.pointAdjustment.create({
        data: {
          id: adjustmentId,
          userId,
          deltaPoints,
          reason: `Përfundim mësimi (>75%): ${lessonTitle} [lesson:${lessonId}]`,
          createdById: 'lessons-service',
        },
        select: { id: true, deltaPoints: true },
      });

      res.status(201).json({
        ok: true,
        alreadyAwarded: false,
        adjustmentId: created.id,
        awardedPoints: created.deltaPoints,
      });
    } catch (createErr: any) {
      // Mbrojtje ndaj thirrjeve paralele (unique PK violation).
      if (createErr?.code === 'P2002') {
        res.status(200).json({
          ok: true,
          alreadyAwarded: true,
          adjustmentId,
          awardedPoints: deltaPoints,
        });
        return;
      }
      throw createErr;
    }
  } catch (err) {
    console.error('[InternalLessonsController] awardLessonCompletionPoints error:', err);
    res.status(500).json({ error: 'Failed to award lesson completion points' });
  }
};

// POST /api/internal/lessons/award-wiki-points — shton +200 pikë (një herë të vetme për artikull/editim Wiki)
// VETËM për nxënësit (role: USER ose CTFTester). Përjashton rreptësisht ADMIN dhe system-starter.
export const awardWikiApprovalPoints = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = String(req.body?.userId || '').trim();
    const wikiEntryId = String(req.body?.wikiEntryId || '').trim();
    const wikiTitle = String(req.body?.title || 'Shënim Wiki').trim().slice(0, 180);

    if (!userId || !wikiEntryId) {
      res.status(400).json({ error: 'userId dhe wikiEntryId janë të detyrueshme.' });
      return;
    }

    if (userId === 'system-starter' || userId === 'archived-user') {
      res.status(200).json({
        ok: true,
        skipped: true,
        alreadyAwarded: false,
        awardedPoints: 0,
        reason: 'Përdoruesi i sistemit/arkivuar nuk merr shpërblim pikësh.',
      });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, role: true, isTester: true },
    });
    if (!user) {
      res.status(404).json({ error: 'Përdoruesi nuk u gjet.' });
      return;
    }

    // Përjashtim i rreptë për ADMIN — shpërblimi u takon vetëm USER / CTFTester.
    if (user.role === 'ADMIN') {
      res.status(200).json({
        ok: true,
        skipped: true,
        alreadyAwarded: false,
        awardedPoints: 0,
        reason: 'Kontributet e krijuara nga ADMIN përjashtohen nga shpërblimi +200 pikë.',
      });
      return;
    }

    const adjustmentId = buildWikiRewardAdjustmentId(userId, wikiEntryId);
    const existing = await prisma.pointAdjustment.findUnique({
      where: { id: adjustmentId },
      select: { id: true, deltaPoints: true },
    });
    if (existing) {
      res.status(200).json({
        ok: true,
        alreadyAwarded: true,
        adjustmentId: existing.id,
        awardedPoints: existing.deltaPoints,
      });
      return;
    }

    try {
      const created = await prisma.pointAdjustment.create({
        data: {
          id: adjustmentId,
          userId,
          deltaPoints: WIKI_APPROVAL_REWARD_POINTS,
          reason: `Kontribut Wiki i miratuar: ${wikiTitle} [wiki:${wikiEntryId}]`,
          createdById: 'lessons-service',
        },
        select: { id: true, deltaPoints: true },
      });

      res.status(201).json({
        ok: true,
        alreadyAwarded: false,
        adjustmentId: created.id,
        awardedPoints: created.deltaPoints,
      });
    } catch (createErr: any) {
      if (createErr?.code === 'P2002') {
        res.status(200).json({
          ok: true,
          alreadyAwarded: true,
          adjustmentId,
          awardedPoints: WIKI_APPROVAL_REWARD_POINTS,
        });
        return;
      }
      throw createErr;
    }
  } catch (err) {
    console.error('[InternalLessonsController] awardWikiApprovalPoints error:', err);
    res.status(500).json({ error: 'Failed to award wiki approval points' });
  }
};

// Snapshot live i përdoruesve për verifikim fail-closed ADMIN, Maintenance Mode dhe filtrim niveli/ekipi te CT 106 (Lessons).
export const listLessonsUsersSnapshot = async (_req: Request, res: Response): Promise<void> => {
  try {
    const users = await prisma.user.findMany({
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        username: true,
        email: true,
        displayName: true,
        role: true,
        level: true,
        team: true,
        isTester: true,
      },
    });
    res.status(200).json({ users });
  } catch (err) {
    console.error('[InternalLessonsController] listLessonsUsersSnapshot error:', err);
    res.status(500).json({ error: 'Failed to retrieve users snapshot for Lessons' });
  }
};

// Katalogu i sfidave për dropdown-in e lidhjes Sfida ↔ Mësim në panelin e adminit te CT 106.
export const listChallengesForLessons = async (_req: Request, res: Response): Promise<void> => {
  try {
    const challenges = await prisma.challenge.findMany({
      orderBy: [{ category: 'asc' }, { name: 'asc' }],
      select: {
        slug: true,
        name: true,
        category: true,
        difficulty: true,
        targetTeam: true,
        isEnabled: true,
      },
    });
    res.status(200).json({ challenges });
  } catch (err) {
    console.error('[InternalLessonsController] listChallengesForLessons error:', err);
    res.status(500).json({ error: 'Failed to retrieve challenges for Lessons' });
  }
};
