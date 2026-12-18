import http from 'node:http';
import express from 'express';
import cors from 'cors';
import { config } from './config';
import { prisma } from './lib/prisma';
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
import teamRoutes from './routes/team.routes';
import systemRoutes from './routes/system.routes';
import notificationRoutes from './routes/notification.routes';
import reportRoutes from './routes/report.routes';
import { JUICE_SHOP_STARTER_CHALLENGES } from './lib/juice-shop-starter';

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

// Body parsers: 2mb globally; 64mb only for PDF uploads & full platform JSON restore
const defaultJsonParser = express.json({ limit: '2mb' });
const largeJsonParser = express.json({ limit: '64mb' });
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
app.use('/api/teams', teamRoutes);
app.use('/api/system', systemRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/reports', reportRoutes);

// 404 handler
app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// Global error handler
app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('[Express] Unhandled error:', err);
  const message = err instanceof Error ? err.message : 'Internal server error';
  res.status(500).json({ error: message });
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
    console.log(`[Seed] ${JUICE_SHOP_STARTER_CHALLENGES.length} OWASP Juice Shop starter challenges seeded successfully.`);
  } catch (err) {
    console.error('[Seed] Failed to seed database:', err);
  }
}

async function main(): Promise<void> {
  // Seed DB
  await seedDatabase();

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
