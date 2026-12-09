import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { BookingService } from './bookingService.ts';
import { createDatabase } from './db.ts';
import { createApiRouter } from './routes.ts';
import { SeatBroadcaster } from './sse.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');

export interface AppServerOptions {
  dbPath?: string;
  holdTtlMs?: number;
  reaperIntervalMs?: number;
}

export function createAppServer(options: AppServerOptions = {}) {
  const dbPath =
    options.dbPath ??
    process.env.DB_PATH ??
    join(rootDir, 'data', 'concert-booking.db');

  const holdTtlMs =
    options.holdTtlMs ??
    Number(process.env.HOLD_TTL_SECONDS || 120) * 1000;

  const reaperIntervalMs = options.reaperIntervalMs ?? 1000;

  const db = createDatabase(dbPath);
  const bookingService = new BookingService(db, { holdTtlMs });
  const broadcaster = new SeatBroadcaster();

  const app = express();
  app.use(express.json());
  app.use('/api', createApiRouter(bookingService, broadcaster));

  const clientDistDir = join(rootDir, 'dist', 'client');
  if (existsSync(join(clientDistDir, 'index.html'))) {
    app.use(express.static(clientDistDir));
    app.get('/{*splat}', (_req, res) => {
      res.sendFile(join(clientDistDir, 'index.html'));
    });
  }

  const reaperTimer = setInterval(() => {
    try {
      const releasedCount = bookingService.expireStaleHolds();
      if (releasedCount > 0) {
        broadcaster.broadcast('seats_updated', {
          reason: 'hold_expired',
          releasedCount,
        });
      }
    } catch (err) {
      console.error('Hold reaper error:', err);
    }
  }, reaperIntervalMs);
  reaperTimer.unref();

  return {
    app,
    db,
    bookingService,
    broadcaster,
    close: () => {
      clearInterval(reaperTimer);
      broadcaster.closeAll();
      db.close();
    },
  };
}

const isMainModule =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  const port = Number(process.env.PORT || 3001);
  const server = createAppServer();

  const httpServer = server.app.listen(port, () => {
    console.log(`Concert Seat Booking server running at http://localhost:${port}`);
  });

  const shutdown = () => {
    server.close();
    httpServer.close(() => process.exit(0));
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
