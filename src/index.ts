import http from 'node:http';
import express from 'express';
import cors from 'cors';
import { config } from './config';
import { prisma } from './lib/prisma';
import { disconnectRedis, getRedisClient } from './lib/redis';
import { startCleanupWorker } from './services/cleanup.worker';
import { provisionTracker } from './services/provision-tracker.service';
import { labProxyService } from './services/lab-proxy.service';
import userRoutes from './routes/user.routes';
import instanceRoutes from './routes/instance.routes';
import adminRoutes from './routes/admin.routes';
import challengeRoutes from './routes/challenge.routes';
import verifyRoutes from './routes/verify.routes';
import internalBankRoutes from './routes/internal-bank.routes';
import internalSiaRoutes from './routes/internal-sia.routes';
import internalLessonsRoutes from './routes/internal-lessons.routes';
import teamRoutes from './routes/team.routes';
import systemRoutes from './routes/system.routes';
import notificationRoutes from './routes/notification.routes';
import reportRoutes from './routes/report.routes';
import { JUICE_SHOP_STARTER_CHALLENGES } from './lib/juice-shop-starter';
import { JWT_CASINO_STARTER_CHALLENGES } from './lib/jwt-casino-starter';

const app = express();
app.set('trust proxy', 1);

// CORS
app.use(
  cors({
    origin: config.corsOrigins,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Verify-Token'],
  }),
);

// Body parsers: 2mb globally; 96mb only for PDF uploads & full platform JSON restore
const defaultJsonParser = express.json({ limit: '2mb' });
const largeJsonParser = express.json({ limit: '96mb' });
const LARGE_JSON_PATHS = new Set(['/api/admin/restore', '/api/teams/projects', '/api/reports']);

app.use((req, res, next) => {
  const normalizedPath = req.path.length > 1 ? req.path.replace(/\/+$/, '') : req.path;
  const parser = LARGE_JSON_PATHS.has(normalizedPath) ? largeJsonParser : defaultJsonParser;
  parser(req, res, next);
});
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

// Health check (no auth)
app.get('/health', (_req, res) => {
  res.status(200).json({ status: 'ok', service: 'core-backend', timestamp: new Date().toISOString() });
});

// API routes
app.use('/api/users', userRoutes);
app.use('/api/instances', instanceRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/challenges', challengeRoutes);
app.use('/api/verify', verifyRoutes);
app.use('/api/internal/bank', internalBankRoutes);
app.use('/api/internal/sia', internalSiaRoutes);
app.use('/api/internal/lessons', internalLessonsRoutes);
app.use('/api/teams', teamRoutes);
app.use('/api/system', systemRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/reports', reportRoutes);

// 404 handler
app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// Global error handler
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('[Express] Unhandled error:', err);
  const rawStatus = Number(err?.status ?? err?.statusCode);
  const status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus < 600 ? rawStatus : 500;
  const message = err instanceof Error ? err.message : 'Internal server error';
  res.status(status).json({ error: message });
});

async function seedDatabase(): Promise<void> {
  try {
    // Ensure legacy unconfigured generic placeholder does not block or confuse beginners
    const legacyGeneric = await prisma.challenge.findUnique({
      where: { slug: 'juice-shop' },
      select: { id: true, verificationType: true, flag: true, points: true, isEnabled: true },
    });
    if (
      legacyGeneric &&
      legacyGeneric.isEnabled &&
      legacyGeneric.verificationType === 'FLAG' &&
      !legacyGeneric.flag &&
      legacyGeneric.points === 500
    ) {
      await prisma.challenge.update({
        where: { id: legacyGeneric.id },
        data: { isEnabled: false },
      });
    }

    for (const ch of JUICE_SHOP_STARTER_CHALLENGES) {
      await prisma.challenge.upsert({
        where: { slug: ch.slug },
        create: {
          slug: ch.slug,
          name: ch.name,
          description: ch.description,
          category: ch.category,
          difficulty: ch.difficulty,
          points: ch.points,
          isEnabled: true,
          runtimeType: ch.runtimeType,
          proxmoxNode: ch.proxmoxNode,
          connectionType: ch.connectionType,
          dockerImage: ch.dockerImage,
          internalPort: ch.internalPort,
          cpuCores: ch.cpuCores,
          ramMB: ch.ramMB,
          diskGB: ch.diskGB,
          verificationType: ch.verificationType,
          autoCheckType: ch.autoCheckType,
          autoCheckConfig: ch.autoCheckConfig,
        },
        update: {},
      });
    }

    // Faza 23: Migrim idempotent i pikëve (100 -> 500) për sfidat `Easy` të serisë Juice Shop,
    // duke ruajtur ndryshimet manuale të adminit dhe pikët ekzistuese të JWTCasino (500).
    await prisma.challenge.updateMany({
      where: {
        slug: { startsWith: 'juice-' },
        difficulty: 'Easy',
        points: 100,
      },
      data: {
        points: 500,
      },
    });

    // Pastro përshkrimin e vjetër të sfidës Score Board nëse përmban spoiler (/score-board, main.js)
    // që as karta në UI dhe as BLOKU 3 i Sia AI të mos zbulojnë zgjidhjen.
    const scoreBoardStarter = JUICE_SHOP_STARTER_CHALLENGES.find(
      (ch) => ch.slug === 'juice-01-score-board'
    );
    if (scoreBoardStarter) {
      await prisma.challenge.updateMany({
        where: {
          slug: scoreBoardStarter.slug,
          description:
            'Gjeni faqen e fshehur të tabelës së pikëve (/score-board) duke inspektuar kodin burimor të faqes ose skedarët JavaScript (main.js) me DevTools të shfletuesit.',
        },
        data: {
          description: scoreBoardStarter.description,
        },
      });
    }

    // Pastro përshkrimin e vjetër të sfidës DOM XSS nëse përmban fushën e kërkimit apo payload-in spoiler
    // që as karta në UI dhe as BLOKU 3 i Sia AI të mos zbulojnë zgjidhjen.
    const domXssStarter = JUICE_SHOP_STARTER_CHALLENGES.find(
      (ch) => ch.slug === 'juice-02-dom-xss'
    );
    if (domXssStarter) {
      await prisma.challenge.updateMany({
        where: {
          slug: domXssStarter.slug,
          description:
            'Kryeni një sulm Cross-Site Scripting (DOM-based) përmes fushës së kërkimit në krye të faqes (p.sh. duke përdorur një tag <iframe src="javascript:alert(\'xss\')">).',
        },
        data: {
          description: domXssStarter.description,
        },
      });
    }

    // Vala C: pastron edhe emrin specifik SoundCloud në DB-të ekzistuese për 3. Bonus Payload (Anti-Spoiler).
    const bonusPayloadStarter = JUICE_SHOP_STARTER_CHALLENGES.find(
      (ch) => ch.slug === 'juice-03-bonus-payload'
    );
    if (bonusPayloadStarter) {
      await prisma.challenge.updateMany({
        where: {
          slug: bonusPayloadStarter.slug,
          OR: [
            { description: { contains: 'w.soundcloud.com/player' } },
            { description: { contains: 'SoundCloud', mode: 'insensitive' } },
          ],
        },
        data: {
          description: bonusPayloadStarter.description,
        },
      });
    }

    // Pastro përshkrimin e vjetër të sfidës Privacy Policy nëse përmban hapat direktë (regjistrohuni/menuja)
    // që as karta në UI dhe as BLOKU 3 i Sia AI të mos zbulojnë zgjidhjen.
    const privacyPolicyStarter = JUICE_SHOP_STARTER_CHALLENGES.find(
      (ch) => ch.slug === 'juice-04-privacy-policy'
    );
    if (privacyPolicyStarter) {
      await prisma.challenge.updateMany({
        where: {
          slug: privacyPolicyStarter.slug,
          description:
            'Lexoni politikën e privatësisë së dyqanit: duhet të regjistroheni, të hyni në llogari dhe të hapni faqen e privatësisë (Privacy Policy) nga menuja e përdoruesit.',
        },
        data: {
          description: privacyPolicyStarter.description,
        },
      });
    }

    // Pastro përshkrimin e vjetër të sfidës Error Handling nëse përmban apostrofin/login spoiler
    // që as karta në UI dhe as BLOKU 3 i Sia AI të mos zbulojnë zgjidhjen.
    const errorHandlingStarter = JUICE_SHOP_STARTER_CHALLENGES.find(
      (ch) => ch.slug === 'juice-05-error-handling'
    );
    if (errorHandlingStarter) {
      await prisma.challenge.updateMany({
        where: {
          slug: errorHandlingStarter.slug,
          description: {
            contains: 'apostrof',
          },
        },
        data: {
          description: errorHandlingStarter.description,
        },
      });
    }

    // Pastro përshkrimin e vjetër të sfidës Confidential Document nëse përmban direktorinë /ftp
    // që as karta në UI dhe as BLOKU 3 i Sia AI të mos zbulojnë zgjidhjen.
    const confidentialDocStarter = JUICE_SHOP_STARTER_CHALLENGES.find(
      (ch) => ch.slug === 'juice-06-confidential-document'
    );
    if (confidentialDocStarter) {
      await prisma.challenge.updateMany({
        where: {
          slug: confidentialDocStarter.slug,
          description: {
            contains: '/ftp',
          },
        },
        data: {
          description: confidentialDocStarter.description,
        },
      });
    }

    // Pastro përshkrimin e vjetër të sfidës Zero Stars nëse përmban Customer Feedback / 0 yje
    // që as karta në UI dhe as BLOKU 3 i Sia AI të mos zbulojnë zgjidhjen.
    const zeroStarsStarter = JUICE_SHOP_STARTER_CHALLENGES.find(
      (ch) => ch.slug === 'juice-07-zero-stars'
    );
    if (zeroStarsStarter) {
      await prisma.challenge.updateMany({
        where: {
          slug: zeroStarsStarter.slug,
          description: {
            contains: 'Customer Feedback',
          },
        },
        data: {
          description: zeroStarsStarter.description,
        },
      });
    }

    // Pastro përshkrimin e vjetër të sfidës Repetitive Registration nëse përmban spoiler për fjalëkalimin
    // që as karta në UI dhe as BLOKU 3 i Sia AI të mos zbulojnë zgjidhjen.
    const repetitiveRegStarter = JUICE_SHOP_STARTER_CHALLENGES.find(
      (ch) => ch.slug === 'juice-08-repetitive-registration'
    );
    if (repetitiveRegStarter) {
      await prisma.challenge.updateMany({
        where: {
          slug: repetitiveRegStarter.slug,
          description: {
            contains: 'përsëritja e tij të jenë të njëjta',
          },
        },
        data: {
          description: repetitiveRegStarter.description,
        },
      });
    }

    // Pastro përshkrimin e vjetër të sfidës Outdated Allowlist nëse përmban /redirect?to=...
    // që as karta në UI dhe as BLOKU 3 i Sia AI të mos zbulojnë zgjidhjen.
    const outdatedAllowlistStarter = JUICE_SHOP_STARTER_CHALLENGES.find(
      (ch) => ch.slug === 'juice-09-outdated-allowlist'
    );
    if (outdatedAllowlistStarter) {
      await prisma.challenge.updateMany({
        where: {
          slug: outdatedAllowlistStarter.slug,
          description: {
            contains: '/redirect?to=',
          },
        },
        data: {
          description: outdatedAllowlistStarter.description,
        },
      });
    }

    // Pastro të dy variantet e vjetra të përshkrimit të Bully Chatbot (pa/me /#/chatbot, Account → Login, kupon)
    // që as karta në UI dhe as BLOKU 3 i Sia AI të mos zbulojnë zgjidhjen.
    const bullyStarter = JUICE_SHOP_STARTER_CHALLENGES.find(
      (ch) => ch.slug === 'juice-10-bully-chatbot'
    );
    if (bullyStarter) {
      await prisma.challenge.updateMany({
        where: {
          slug: bullyStarter.slug,
          OR: [
            { description: { contains: 'kupon' } },
            { description: { contains: '/#/chatbot' } },
            { description: { contains: 'Support Chat' } },
          ],
        },
        data: {
          description: bullyStarter.description,
        },
      });
    }

    for (const ch of JWT_CASINO_STARTER_CHALLENGES) {
      await prisma.challenge.upsert({
        where: { slug: ch.slug },
        create: {
          slug: ch.slug,
          name: ch.name,
          description: ch.description,
          category: ch.category,
          difficulty: ch.difficulty,
          points: ch.points,
          isEnabled: true,
          targetTeam: ch.targetTeam,
          runtimeType: ch.runtimeType,
          proxmoxNode: ch.proxmoxNode,
          connectionType: ch.connectionType,
          dockerImage: ch.dockerImage,
          internalPort: ch.internalPort,
          cpuCores: ch.cpuCores,
          ramMB: ch.ramMB,
          diskGB: ch.diskGB,
          storagePool: ch.storagePool,
          verificationType: ch.verificationType,
          flag: ch.flag,
          dynamicFlag: ch.dynamicFlag,
          flagCaseSensitive: ch.flagCaseSensitive,
        },
        update: {},
      });
    }

    // Pastro përshkrimin e vjetër të JWTCasino — Blue Team nëse përmban `/soc` ose `SQLite`
    // që as karta në UI dhe as BLOKU 3 i Sia AI të mos zbulojnë detaje të brendshme.
    const jwtBlueStarter = JWT_CASINO_STARTER_CHALLENGES.find(
      (ch) => ch.slug === 'jwt-casino-blue'
    );
    if (jwtBlueStarter) {
      await prisma.challenge.updateMany({
        where: {
          slug: jwtBlueStarter.slug,
          OR: [
            { description: { contains: '(/soc)' } },
            { description: { contains: 'SQLite' } },
          ],
        },
        data: {
          description: jwtBlueStarter.description,
        },
      });
    }
    console.log(
      `[Seed] ${JUICE_SHOP_STARTER_CHALLENGES.length} Juice Shop & ${JWT_CASINO_STARTER_CHALLENGES.length} JWTCasino starter challenges seeded successfully.`
    );
  } catch (err) {
    console.error('[Seed] Failed to seed database:', err);
  }
}

async function main(): Promise<void> {
  // Seed DB
  await seedDatabase();

  // Initialize optional Redis Broker connection (gracefully falls back to in-memory if offline)
  getRedisClient();

  // Start cleanup worker & resume tracking any in-progress Proxmox provisions
  startCleanupWorker();
  await provisionTracker.resumePendingInstances();

  // Start server (route wildcard lab subdomains before Express middleware consumes request streams)
  const server = http.createServer((req, res) => {
    if (labProxyService.shouldProxyHost(req.headers.host)) {
      void labProxyService.handleHttpRequest(req, res);
      return;
    }
    app(req as any, res as any);
  });

  server.on('upgrade', (req, socket, head) => {
    if (labProxyService.shouldProxyHost(req.headers.host)) {
      void labProxyService.handleUpgradeRequest(req, socket, head);
      return;
    }
    socket.destroy();
  });

  server.listen(config.port, () => {
    console.log(
      `[Server] Core Backend running on port ${config.port} in ${config.nodeEnv} mode`,
    );
    if (config.labProxy.enabled) {
      console.log(
        `[LabProxy] Enabled: ${config.labProxy.protocol}://<username>${config.labProxy.separator}${config.labProxy.domain}`,
      );
    }
  });

  // Graceful shutdown
  const shutdown = async (signal: string): Promise<void> => {
    console.log(`[Server] Received ${signal}. Shutting down gracefully...`);
    server.close(async () => {
      try {
        await disconnectRedis().catch(() => null);
        await prisma.$disconnect();
        console.log('[Server] Database connection closed. Exiting.');
        process.exit(0);
      } catch (err) {
        console.error('[Server] Error during shutdown:', err);
        process.exit(1);
      }
    });

    // Force exit after 15 seconds
    setTimeout(() => {
      console.error('[Server] Forced shutdown after timeout.');
      process.exit(1);
    }, 15_000);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('[Server] Fatal startup error:', err);
  process.exit(1);
});
