import { Request, Response } from 'express';
import { Prisma, TeamType, TeamVerdictStatus } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { auditLog } from '../lib/audit-log';
import { getAllUsersPointsMap, getTeamLeaderboard } from '../lib/scoreboard';
import { normalizeDifficulty } from '../lib/difficulty';
import { sanitizeVerificationConfig } from '../lib/challenge-verification';
import {
  TEAM_LABELS_SQ,
  VALID_TEAM_TYPES,
  canUserAccessTeamChallenge,
  computeTeamPointsSplit,
  decodeAndValidatePdfBase64,
  isValidTeamInput,
  normalizeTeamType,
} from '../lib/teams';

const PROJECT_SELECT = {
  id: true,
  team: true,
  title: true,
  description: true,
  challengeId: true,
  uploadedById: true,
  pdfFileName: true,
  pdfMimeType: true,
  pdfSizeBytes: true,
  status: true,
  totalPointsAwarded: true,
  pointsPerMember: true,
  memberCountAtVerdict: true,
  adminNotes: true,
  reviewedById: true,
  reviewedAt: true,
  createdAt: true,
  updatedAt: true,
  uploadedBy: {
    select: { id: true, username: true, displayName: true, email: true },
  },
  challenge: {
    select: {
      id: true,
      slug: true,
      name: true,
      category: true,
      difficulty: true,
      points: true,
      targetTeam: true,
      isEnabled: true,
    },
  },
  awards: {
    select: {
      id: true,
      userId: true,
      points: true,
      createdAt: true,
      user: {
        select: { id: true, username: true, displayName: true },
      },
    },
  },
} satisfies Prisma.TeamChallengeProjectSelect;

export const getMyTeamState = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  try {
    const me = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { id: true, username: true, displayName: true, team: true, role: true },
    });

    if (!me) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    const [standings, rawChallenges] = await Promise.all([
      getTeamLeaderboard(),
      prisma.challenge.findMany({
        where: { isEnabled: true },
        orderBy: { name: 'asc' },
        select: {
          id: true,
          slug: true,
          name: true,
          category: true,
          difficulty: true,
          points: true,
          targetTeam: true,
        },
      }),
    ]);

    const availableChallenges = rawChallenges.filter((ch) =>
      canUserAccessTeamChallenge(me.role, me.team, ch.targetTeam)
    );

    if (!me.team) {
      res.status(200).json({
        team: null,
        teamLabel: null,
        members: [],
        projects: [],
        standings,
        availableChallenges,
        stats: {
          memberCount: 0,
          winsCount: 0,
          lossesCount: 0,
          pendingCount: 0,
          totalPointsAwarded: 0,
        },
      });
      return;
    }

    const [members, projects, pointsMap] = await Promise.all([
      prisma.user.findMany({
        where: { team: me.team },
        orderBy: { displayName: 'asc' },
        select: {
          id: true,
          username: true,
          displayName: true,
          email: true,
          role: true,
          level: true,
          team: true,
        },
      }),
      prisma.teamChallengeProject.findMany({
        where: { team: me.team },
        orderBy: { createdAt: 'desc' },
        select: PROJECT_SELECT,
      }),
      getAllUsersPointsMap(),
    ]);

    const enrichedMembers = members.map((m) => {
      const totals = pointsMap.get(m.id);
      return {
        ...m,
        totalPoints: totals?.historicalPoints ?? 0,
        teamPoints: totals?.teamPoints ?? 0,
        teamWinsCount: totals?.teamWinsCount ?? 0,
      };
    });

    const myTeamStanding = standings.find((s) => s.team === me.team);

    res.status(200).json({
      team: me.team,
      teamLabel: TEAM_LABELS_SQ[me.team],
      members: enrichedMembers,
      projects,
      standings,
      availableChallenges,
      stats: {
        memberCount: enrichedMembers.length,
        winsCount: myTeamStanding?.winsCount ?? 0,
        lossesCount: myTeamStanding?.lossesCount ?? 0,
        pendingCount: myTeamStanding?.pendingCount ?? 0,
        totalPointsAwarded: myTeamStanding?.totalPointsAwarded ?? 0,
      },
    });
  } catch (err) {
    console.error('[TeamController] getMyTeamState error:', err);
    res.status(500).json({ error: 'Failed to load team state' });
  }
};

export const getPublicTeamStandings = async (_req: Request, res: Response): Promise<void> => {
  try {
    const standings = await getTeamLeaderboard();
    res.status(200).json(standings);
  } catch (err) {
    console.error('[TeamController] getPublicTeamStandings error:', err);
    res.status(500).json({ error: 'Failed to retrieve team standings' });
  }
};

export const uploadTeamProjectPdf = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  try {
    const me = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { id: true, username: true, displayName: true, role: true, team: true },
    });

    if (!me) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    const requestedTeam = normalizeTeamType(req.body?.team);
    const targetTeam =
      me.role === 'ADMIN' && requestedTeam ? requestedTeam : me.team;

    if (!targetTeam) {
      res.status(400).json({
        error:
          'Nuk jeni caktuar ende në një grup (Red, Purple ose Blue Team). Kontaktoni administratorin.',
      });
      return;
    }

    const title = String(req.body?.title || '').trim();
    if (title.length < 2 || title.length > 200) {
      res.status(400).json({
        error: 'Titulli i projekt-sfidës duhet të ketë 2 deri në 200 karaktere.',
      });
      return;
    }

    const description = req.body?.description
      ? String(req.body.description).trim().slice(0, 2000)
      : null;

    const rawChallengeId = req.body?.challengeId ? String(req.body.challengeId).trim() : '';
    let linkedChallengeId: string | null = null;
    if (rawChallengeId) {
      const ch = await prisma.challenge.findUnique({
        where: { id: rawChallengeId },
        select: { id: true, targetTeam: true },
      });
      if (!ch) {
        res.status(404).json({ error: 'Sfida e zgjedhur nuk u gjet.' });
        return;
      }
      if (!canUserAccessTeamChallenge(me.role, targetTeam, ch.targetTeam)) {
        res.status(403).json({
          error: `Kjo sfidë është e dedikuar për ${TEAM_LABELS_SQ[ch.targetTeam!]} (ose Purple Team).`,
        });
        return;
      }
      linkedChallengeId = ch.id;
    }

    const pdfParsed = decodeAndValidatePdfBase64(req.body?.fileBase64, req.body?.fileName);
    if (pdfParsed.error || !pdfParsed.buffer || !pdfParsed.fileName) {
      res.status(400).json({ error: pdfParsed.error || 'PDF i pavlefshëm.' });
      return;
    }

    const created = await prisma.teamChallengeProject.create({
      data: {
        team: targetTeam,
        title,
        description,
        challengeId: linkedChallengeId,
        uploadedById: me.id,
        pdfFileName: pdfParsed.fileName,
        pdfMimeType: 'application/pdf',
        pdfSizeBytes: pdfParsed.buffer.length,
        pdfData: pdfParsed.buffer,
        status: TeamVerdictStatus.PENDING,
      },
      select: PROJECT_SELECT,
    });

    auditLog('TEAM_PROJECT_PDF_UPLOADED', {
      projectId: created.id,
      team: created.team,
      uploadedById: me.id,
      username: me.username,
      fileName: created.pdfFileName,
      sizeBytes: created.pdfSizeBytes,
      challengeId: linkedChallengeId,
    });

    res.status(201).json({
      success: true,
      project: created,
      message: `Projekt-sfida "${created.title}" u ngarkua me sukses për ${TEAM_LABELS_SQ[targetTeam]}.`,
    });
  } catch (err) {
    console.error('[TeamController] uploadTeamProjectPdf error:', err);
    res.status(500).json({ error: 'Dështoi ngarkimi i skedarit PDF.' });
  }
};

export const downloadTeamProjectPdf = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  try {
    const { id } = req.params;
    const [me, project] = await Promise.all([
      prisma.user.findUnique({
        where: { id: req.user.id },
        select: { id: true, role: true, team: true },
      }),
      prisma.teamChallengeProject.findUnique({
        where: { id },
        select: {
          id: true,
          team: true,
          pdfFileName: true,
          pdfMimeType: true,
          pdfData: true,
        },
      }),
    ]);

    if (!project) {
      res.status(404).json({ error: 'Projekt-sfida nuk u gjet.' });
      return;
    }

    const isAdmin = me?.role === 'ADMIN';
    if (!me || (!isAdmin && me.team !== project.team)) {
      res.status(403).json({
        error: 'Nuk keni leje të shikoni PDF-në e një grupi tjetër.',
      });
      return;
    }

    const isDownload = String(req.query.download || '').toLowerCase() === 'true';
    const disposition = isDownload ? 'attachment' : 'inline';
    const safeName = project.pdfFileName.replace(/["\r\n]/g, '_');

    res.setHeader('Content-Type', project.pdfMimeType || 'application/pdf');
    res.setHeader('Content-Disposition', `${disposition}; filename="${safeName}"`);
    res.setHeader('Content-Length', String(project.pdfData.length));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).send(Buffer.from(project.pdfData));
  } catch (err) {
    console.error('[TeamController] downloadTeamProjectPdf error:', err);
    res.status(500).json({ error: 'Dështoi shkarkimi i PDF-së.' });
  }
};

export const deleteTeamProject = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  try {
    const { id } = req.params;
    const [me, project] = await Promise.all([
      prisma.user.findUnique({
        where: { id: req.user.id },
        select: { id: true, role: true, team: true },
      }),
      prisma.teamChallengeProject.findUnique({
        where: { id },
        select: { id: true, team: true, status: true, title: true },
      }),
    ]);

    if (!project) {
      res.status(404).json({ error: 'Projekt-sfida nuk u gjet.' });
      return;
    }

    const isAdmin = me?.role === 'ADMIN';
    if (!isAdmin) {
      if (me?.team !== project.team) {
        res.status(403).json({ error: 'Nuk keni akses në këtë projekt.' });
        return;
      }
      if (project.status !== TeamVerdictStatus.PENDING) {
        res.status(400).json({
          error: 'Projektet e vulosura nga administratori nuk mund të fshihen nga studentët.',
        });
        return;
      }
    }

    await prisma.teamChallengeProject.delete({ where: { id } });

    auditLog('TEAM_PROJECT_DELETED', {
      projectId: id,
      team: project.team,
      deletedById: req.user.id,
      isAdmin,
    });

    res.status(200).json({
      success: true,
      message: `Projekt-sfida "${project.title}" u fshi.`,
    });
  } catch (err) {
    console.error('[TeamController] deleteTeamProject error:', err);
    res.status(500).json({ error: 'Dështoi fshirja e projektit.' });
  }
};

// =============================================================================
// Admin Team Management, Challenge Creation from PDF & Verdict Sealing
// =============================================================================

export const getAdminTeamsOverview = async (_req: Request, res: Response): Promise<void> => {
  try {
    const [users, projects, standings, challenges, pointsMap] = await Promise.all([
      prisma.user.findMany({
        orderBy: [{ displayName: 'asc' }],
        select: {
          id: true,
          username: true,
          displayName: true,
          email: true,
          role: true,
          level: true,
          team: true,
          createdAt: true,
        },
      }),
      prisma.teamChallengeProject.findMany({
        orderBy: [{ createdAt: 'desc' }],
        take: 250,
        select: PROJECT_SELECT,
      }),
      getTeamLeaderboard(),
      prisma.challenge.findMany({
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          slug: true,
          name: true,
          category: true,
          difficulty: true,
          points: true,
          targetTeam: true,
          isEnabled: true,
        },
      }),
      getAllUsersPointsMap(),
    ]);

    const enrichedUsers = users.map((u) => {
      const totals = pointsMap.get(u.id);
      return {
        ...u,
        totalPoints: totals?.historicalPoints ?? 0,
        activePoints: totals?.totalPoints ?? 0,
        teamPoints: totals?.teamPoints ?? 0,
        teamWinsCount: totals?.teamWinsCount ?? 0,
        solvedCount: totals?.solvedCount ?? 0,
      };
    });

    const teams = {
      RED: enrichedUsers.filter((u) => u.team === TeamType.RED),
      PURPLE: enrichedUsers.filter((u) => u.team === TeamType.PURPLE),
      BLUE: enrichedUsers.filter((u) => u.team === TeamType.BLUE),
      UNASSIGNED: enrichedUsers.filter((u) => !u.team),
    };

    res.status(200).json({
      teams,
      standings,
      projects,
      challenges,
      counts: {
        red: teams.RED.length,
        purple: teams.PURPLE.length,
        blue: teams.BLUE.length,
        unassigned: teams.UNASSIGNED.length,
        pendingProjects: projects.filter((p) => p.status === TeamVerdictStatus.PENDING).length,
        wonProjects: projects.filter((p) => p.status === TeamVerdictStatus.WON).length,
        lostProjects: projects.filter((p) => p.status === TeamVerdictStatus.LOST).length,
      },
    });
  } catch (err) {
    console.error('[TeamController] getAdminTeamsOverview error:', err);
    res.status(500).json({ error: 'Failed to retrieve admin teams overview' });
  }
};

export const assignUserToTeam = async (req: Request, res: Response): Promise<void> => {
  try {
    const { userId } = req.params;
    const rawTeam = req.body?.team;

    if (!isValidTeamInput(rawTeam)) {
      res.status(400).json({ error: 'Grupi duhet të jetë RED, PURPLE, BLUE ose bosh (null).' });
      return;
    }

    const existing = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, username: true, displayName: true, team: true },
    });
    if (!existing) {
      res.status(404).json({ error: 'Përdoruesi nuk u gjet.' });
      return;
    }

    const nextTeam = normalizeTeamType(rawTeam);
    const updated = await prisma.user.update({
      where: { id: userId },
      data: { team: nextTeam },
      select: {
        id: true,
        username: true,
        displayName: true,
        email: true,
        role: true,
        level: true,
        team: true,
      },
    });

    auditLog('ADMIN_USER_TEAM_ASSIGNED', {
      adminId: req.user?.id,
      adminUsername: req.user?.username,
      targetUserId: updated.id,
      targetUsername: updated.username,
      previousTeam: existing.team,
      newTeam: updated.team,
    });

    res.status(200).json({
      success: true,
      user: updated,
      message: nextTeam
        ? `${updated.displayName} u shtua në ${TEAM_LABELS_SQ[nextTeam]}.`
        : `${updated.displayName} u hoq nga grupi.`,
    });
  } catch (err) {
    console.error('[TeamController] assignUserToTeam error:', err);
    res.status(500).json({ error: 'Dështoi ndryshimi i grupit.' });
  }
};

export const addUsersToTeam = async (req: Request, res: Response): Promise<void> => {
  try {
    const team = normalizeTeamType(req.params.team);
    if (!team) {
      res.status(400).json({ error: 'Grupi duhet të jetë RED, PURPLE ose BLUE.' });
      return;
    }

    const rawIds: string[] = Array.isArray(req.body?.userIds)
      ? req.body.userIds.map((x: unknown) => String(x).trim()).filter(Boolean)
      : req.body?.userId
      ? [String(req.body.userId).trim()]
      : [];

    if (rawIds.length === 0) {
      res.status(400).json({ error: 'Zgjidhni të paktën një përdorues për ta shtuar në grup.' });
      return;
    }

    const result = await prisma.user.updateMany({
      where: { id: { in: rawIds } },
      data: { team },
    });

    auditLog('ADMIN_TEAM_MEMBERS_ADDED', {
      adminId: req.user?.id,
      team,
      userIds: rawIds,
      updatedCount: result.count,
    });

    res.status(200).json({
      success: true,
      team,
      updatedCount: result.count,
      message: `${result.count} përdorues u shtuan në ${TEAM_LABELS_SQ[team]}.`,
    });
  } catch (err) {
    console.error('[TeamController] addUsersToTeam error:', err);
    res.status(500).json({ error: 'Dështoi shtimi i përdoruesve në grup.' });
  }
};

export const removeUserFromTeam = async (req: Request, res: Response): Promise<void> => {
  try {
    const team = normalizeTeamType(req.params.team);
    const { userId } = req.params;
    if (!team) {
      res.status(400).json({ error: 'Grupi duhet të jetë RED, PURPLE ose BLUE.' });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, displayName: true, username: true, team: true },
    });

    if (!user) {
      res.status(404).json({ error: 'Përdoruesi nuk u gjet.' });
      return;
    }

    await prisma.user.update({
      where: { id: userId },
      data: { team: null },
    });

    auditLog('ADMIN_TEAM_MEMBER_REMOVED', {
      adminId: req.user?.id,
      team,
      targetUserId: userId,
      targetUsername: user.username,
    });

    res.status(200).json({
      success: true,
      message: `${user.displayName} u hoq nga ${TEAM_LABELS_SQ[team]}.`,
    });
  } catch (err) {
    console.error('[TeamController] removeUserFromTeam error:', err);
    res.status(500).json({ error: 'Dështoi heqja e përdoruesit nga grupi.' });
  }
};

export const createChallengeFromTeamProject = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const project = await prisma.teamChallengeProject.findUnique({
      where: { id },
      select: { id: true, team: true, title: true, description: true },
    });

    if (!project) {
      res.status(404).json({ error: 'Projekt-sfida nuk u gjet.' });
      return;
    }

    const name = String(req.body?.name || project.title).trim();
    const description = String(
      req.body?.description || project.description || `Projekt-sfidë e ${TEAM_LABELS_SQ[project.team]}`
    ).trim();
    const category = String(req.body?.category || 'Team Project').trim();
    const difficulty = normalizeDifficulty(req.body?.difficulty) || 'Medium';
    const pointsNum = Number(req.body?.points ?? 600);
    const points = Number.isFinite(pointsNum) && pointsNum >= 0 ? Math.floor(pointsNum) : 600;
    const isEnabled = req.body?.isEnabled !== false;

    const scopeTeam =
      req.body?.scopeToTeam === false
        ? null
        : normalizeTeamType(req.body?.targetTeam) ?? project.team;

    const verif = sanitizeVerificationConfig(
      {
        verificationType: req.body?.verificationType || 'MANUAL',
        flag: req.body?.flag,
        dynamicFlag: Boolean(req.body?.dynamicFlag),
        flagCaseSensitive: req.body?.flagCaseSensitive !== false,
        autoCheckType: req.body?.autoCheckType,
        autoCheckConfig: req.body?.autoCheckConfig,
        manualInstructions:
          req.body?.manualInstructions ||
          `Projekt-sfidë e ${TEAM_LABELS_SQ[project.team]}. Ngarko ose prezanto realizimin për vlerësim.`,
      },
      { requireFlagWhenStatic: true }
    );

    if (verif.error) {
      res.status(400).json({ error: verif.error });
      return;
    }

    const baseSlug = name
      .toLowerCase()
      .replace(/\s+/g, '-')
      .replace(/[^a-z0-9-]/g, '')
      .slice(0, 75) || `team-challenge-${Date.now()}`;

    let computedSlug = baseSlug;
    const existingSlug = await prisma.challenge.findUnique({
      where: { slug: computedSlug },
      select: { id: true },
    });
    if (existingSlug) {
      computedSlug = `${baseSlug}-${Math.random().toString(36).slice(2, 6)}`;
    }

    const runtimeType = ['PROXMOX_CT', 'PROXMOX_VM', 'DOCKER'].includes(
      String(req.body?.runtimeType || '').toUpperCase()
    )
      ? String(req.body.runtimeType).toUpperCase()
      : 'DOCKER';

    const result = await prisma.$transaction(async (tx) => {
      const challenge = await tx.challenge.create({
        data: {
          name,
          slug: computedSlug,
          description,
          category,
          difficulty,
          points,
          isEnabled,
          targetTeam: scopeTeam,
          runtimeType,
          proxmoxNode: String(req.body?.proxmoxNode || 'AUTO'),
          templateNode: req.body?.templateNode ? String(req.body.templateNode) : null,
          templateId: Number.isInteger(Number(req.body?.templateId))
            ? Number(req.body.templateId)
            : 101,
          cpuCores: Number.isInteger(Number(req.body?.cpuCores)) ? Number(req.body.cpuCores) : 1,
          ramMB: Number.isInteger(Number(req.body?.ramMB)) ? Number(req.body.ramMB) : 1024,
          diskGB: Number.isInteger(Number(req.body?.diskGB)) ? Number(req.body.diskGB) : 8,
          storagePool: String(req.body?.storagePool || 'local-lvm'),
          connectionType: ['HTTP', 'SSH', 'TCP'].includes(String(req.body?.connectionType || '').toUpperCase())
            ? String(req.body.connectionType).toUpperCase()
            : 'HTTP',
          dockerImage: String(req.body?.dockerImage || 'bkimminich/juice-shop:v16.0.0'),
          internalPort: Number.isInteger(Number(req.body?.internalPort))
            ? Number(req.body.internalPort)
            : 3000,
          verificationType: verif.verificationType,
          flag: verif.flag,
          dynamicFlag: verif.dynamicFlag,
          flagCaseSensitive: verif.flagCaseSensitive,
          autoCheckType: verif.autoCheckType,
          autoCheckConfig: verif.autoCheckConfig as unknown as Prisma.InputJsonValue,
          manualInstructions: verif.manualInstructions,
        },
      });

      const updatedProject = await tx.teamChallengeProject.update({
        where: { id: project.id },
        data: { challengeId: challenge.id },
        select: PROJECT_SELECT,
      });

      return { challenge, project: updatedProject };
    });

    auditLog('ADMIN_TEAM_CHALLENGE_CREATED_FROM_PDF', {
      adminId: req.user?.id,
      projectId: project.id,
      challengeId: result.challenge.id,
      team: project.team,
      points: result.challenge.points,
    });

    res.status(201).json({
      success: true,
      challenge: result.challenge,
      project: result.project,
      message: `Sfida "${result.challenge.name}" (${result.challenge.points} pikë) u krijua dhe u lidh me projektin PDF.`,
    });
  } catch (err) {
    console.error('[TeamController] createChallengeFromTeamProject error:', err);
    res.status(500).json({ error: 'Dështoi krijimi i sfidës nga PDF-ja.' });
  }
};

export const linkChallengeToTeamProject = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const challengeId = req.body?.challengeId ? String(req.body.challengeId).trim() : null;

    const project = await prisma.teamChallengeProject.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!project) {
      res.status(404).json({ error: 'Projekt-sfida nuk u gjet.' });
      return;
    }

    if (challengeId) {
      const challenge = await prisma.challenge.findUnique({
        where: { id: challengeId },
        select: { id: true },
      });
      if (!challenge) {
        res.status(404).json({ error: 'Sfida nuk u gjet.' });
        return;
      }
    }

    const updated = await prisma.teamChallengeProject.update({
      where: { id },
      data: { challengeId },
      select: PROJECT_SELECT,
    });

    res.status(200).json({
      success: true,
      project: updated,
      message: challengeId ? 'Sfida u lidh me projektin PDF.' : 'Lidhja me sfidën u hoq.',
    });
  } catch (err) {
    console.error('[TeamController] linkChallengeToTeamProject error:', err);
    res.status(500).json({ error: 'Dështoi lidhja e sfidës.' });
  }
};

export const sealTeamProjectVerdict = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const rawVerdict = String(req.body?.verdict || '').trim().toUpperCase();
    const adminNotes = req.body?.adminNotes ? String(req.body.adminNotes).trim().slice(0, 1000) : null;

    if (rawVerdict !== 'WON' && rawVerdict !== 'LOST') {
      res.status(400).json({ error: 'Vendimi duhet të jetë WON (E Fituar) ose LOST (E Humbur).' });
      return;
    }

    const project = await prisma.teamChallengeProject.findUnique({
      where: { id },
      include: {
        challenge: { select: { id: true, name: true, points: true } },
      },
    });

    if (!project) {
      res.status(404).json({ error: 'Projekt-sfida nuk u gjet.' });
      return;
    }

    const members = await prisma.user.findMany({
      where: { team: project.team },
      select: { id: true, username: true, displayName: true },
    });

    if (rawVerdict === 'LOST') {
      const updated = await prisma.$transaction(async (tx) => {
        await tx.teamPointAward.deleteMany({ where: { projectId: project.id } });
        return tx.teamChallengeProject.update({
          where: { id: project.id },
          data: {
            status: TeamVerdictStatus.LOST,
            totalPointsAwarded: 0,
            pointsPerMember: 0,
            memberCountAtVerdict: members.length,
            adminNotes: adminNotes || 'Sfida u vulos si e humbur (0 pikë).',
            reviewedById: req.user?.id ?? null,
            reviewedAt: new Date(),
          },
          select: PROJECT_SELECT,
        });
      });

      auditLog('ADMIN_TEAM_PROJECT_LOST', {
        adminId: req.user?.id,
        projectId: project.id,
        team: project.team,
      });

      res.status(200).json({
        success: true,
        project: updated,
        message: `${TEAM_LABELS_SQ[project.team]}: Sfida "${project.title}" u vulos si E HUMBUR (0 pikë).`,
      });
      return;
    }

    // WON: split points across team members
    if (members.length === 0) {
      res.status(400).json({
        error: `${TEAM_LABELS_SQ[project.team]} nuk ka asnjë anëtar të caktuar. Shtoni përdorues në grup para se ta vulosni si të fituar.`,
      });
      return;
    }

    const rawTotalPoints =
      req.body?.totalPoints !== undefined && req.body.totalPoints !== null && req.body.totalPoints !== ''
        ? Number(req.body.totalPoints)
        : project.challenge?.points ?? 500;

    if (!Number.isFinite(rawTotalPoints) || rawTotalPoints < 0) {
      res.status(400).json({ error: 'Pikët totale duhet të jenë numër >= 0.' });
      return;
    }

    const rawCustomPerMember =
      req.body?.pointsPerMember !== undefined &&
      req.body.pointsPerMember !== null &&
      req.body.pointsPerMember !== ''
        ? Number(req.body.pointsPerMember)
        : undefined;

    if (
      rawCustomPerMember !== undefined &&
      (!Number.isFinite(rawCustomPerMember) || rawCustomPerMember < 0)
    ) {
      res.status(400).json({ error: 'Pikët për anëtar duhet të jenë numër >= 0.' });
      return;
    }

    const { pointsPerMember, totalPointsAwarded } = computeTeamPointsSplit({
      totalPoints: rawTotalPoints,
      memberCount: members.length,
      customPointsPerMember: rawCustomPerMember,
    });

    const awardNote = `Fitore e ${TEAM_LABELS_SQ[project.team]}: ${project.title} (${pointsPerMember} pikë/anëtar nga ${members.length} anëtarë)`;

    const updated = await prisma.$transaction(async (tx) => {
      await tx.teamPointAward.deleteMany({ where: { projectId: project.id } });

      if (pointsPerMember > 0) {
        await tx.teamPointAward.createMany({
          data: members.map((m) => ({
            projectId: project.id,
            userId: m.id,
            team: project.team,
            challengeId: project.challengeId,
            points: pointsPerMember,
            note: awardNote.slice(0, 500),
            awardedById: req.user?.id ?? null,
          })),
        });
      }

      return tx.teamChallengeProject.update({
        where: { id: project.id },
        data: {
          status: TeamVerdictStatus.WON,
          totalPointsAwarded,
          pointsPerMember,
          memberCountAtVerdict: members.length,
          adminNotes:
            adminNotes ||
            `E fituar! ${totalPointsAwarded} pikë u ndanë në ${members.length} anëtarë (${pointsPerMember} pikë secilit).`,
          reviewedById: req.user?.id ?? null,
          reviewedAt: new Date(),
        },
        select: PROJECT_SELECT,
      });
    });

    auditLog('ADMIN_TEAM_PROJECT_WON', {
      adminId: req.user?.id,
      projectId: project.id,
      team: project.team,
      memberCount: members.length,
      pointsPerMember,
      totalPointsAwarded,
    });

    res.status(200).json({
      success: true,
      project: updated,
      message: `${TEAM_LABELS_SQ[project.team]} FITOI "${project.title}"! U shpërndanë ${pointsPerMember} pikë për secilin prej ${members.length} anëtarëve (Totali: ${totalPointsAwarded} pikë).`,
    });
  } catch (err) {
    console.error('[TeamController] sealTeamProjectVerdict error:', err);
    res.status(500).json({ error: 'Dështoi vulosja e rezultatit të sfidës.' });
  }
};
