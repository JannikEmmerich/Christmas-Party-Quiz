// Entry point: config -> database (retry + migrations) -> game state -> HTTP + Socket.IO.

import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { Server as SocketServer } from 'socket.io';
import { createAuth } from './auth.js';
import { loadConfig } from './config.js';
import { createPool, waitForDatabase } from './db.js';
import { GameService } from './game.js';
import { createGameStore } from './gameStore.js';
import { createLogger } from './log.js';
import { migrate } from './migrate.js';
import { createQuizStore } from './quizStore.js';
import { adminRoutes } from './routes/admin.js';
import { publicRoutes } from './routes/public.js';
import { isAllowedOrigin, securityHeaders } from './security.js';
import { setupSockets } from './sockets.js';

function errorHandler(log) {
  // eslint-disable-next-line no-unused-vars
  return (err, req, res, next) => {
    if (res.headersSent) return;
    if (err.type === 'entity.too.large') {
      return res.status(413).json({ error: 'The upload is too large (see MAX_UPLOAD_MB / MAX_IMPORT_MB).' });
    }
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON.' });
    if (err.expose && err.status) return res.status(err.status).json({ error: err.message });
    log.error('Request failed', { method: req.method, url: req.originalUrl, error: err.message, stack: err.stack });
    res.status(500).json({ error: 'Internal server error - see the server log.' });
  };
}

async function main() {
  const config = loadConfig();
  const log = createLogger(config.logLevel);
  for (const warning of config.warnings) log.warn(warning);
  if (config.errors.length) {
    for (const error of config.errors) log.error(`Configuration: ${error}`);
    log.error('Fix the settings in your .env file and restart.');
    process.exit(1);
  }

  // ---- Database ----------------------------------------------------------------------
  const pool = createPool(config.db, log);
  await waitForDatabase(pool, log);
  await migrate(pool, log, path.join(config.appRoot, 'migrations'));

  const quizStore = createQuizStore(pool, { maxUploadBytes: config.maxUploadBytes });
  const gameStore = createGameStore(pool);
  const games = new GameService({ quizStore, gameStore, config, log });
  await games.init(); // resume a game that was running before a restart
  const auth = createAuth(config);

  // ---- HTTP ------------------------------------------------------------------------------
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy); // honor X-Forwarded-For / X-Forwarded-Proto from our proxy
  app.use(securityHeaders(config));
  app.use(publicRoutes({ pool, quizStore, auth, config, log }));
  app.use(adminRoutes({ auth, quizStore, gameStore, games, config, log }));
  app.use(
    express.static(path.join(config.appRoot, 'public'), {
      index: false,
      // Revalidate on every load (cheap 304s) so an update never leaves stale JS in a browser.
      setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache'),
    }),
  );
  app.use((req, res) => res.status(404).type('text/plain').send('Not found'));
  app.use(errorHandler(log));

  const server = http.createServer(app);
  // Longer than typical proxy keep-alive timeouts, so the proxy closes idle connections first.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  // ---- Socket.IO: WebSocket with HTTP long-polling fallback ---------------------------
  // Default pingInterval (25 s) / pingTimeout (20 s) keep connections alive through
  // nginx (proxy_read_timeout) and Cloudflare (100 s idle timeout).
  const io = new SocketServer(server, {
    serveClient: true, // serves /socket.io/socket.io.esm.min.js - no CDN needed
    maxHttpBufferSize: 100_000, // our messages are tiny; images go through HTTP
    allowRequest: (req, callback) => callback(null, isAllowedOrigin(req, config)),
  });
  setupSockets(io, { games, auth, log, trustFn: app.get('trust proxy fn') });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, resolve);
  });
  log.info(`Christmas quiz is listening on ${config.host}:${config.port}`, { publicBaseUrl: config.publicBaseUrl });

  // ---- Housekeeping ------------------------------------------------------------------------
  const cleanImages = async () => {
    try {
      const removed = await quizStore.deleteOrphanImages();
      if (removed) log.info(`Removed ${removed} unused image(s)`);
    } catch (err) {
      log.warn('Image cleanup failed', { error: err.message });
    }
  };
  cleanImages();
  setInterval(cleanImages, 6 * 3600_000).unref();

  let stopping = false;
  const shutdown = (signal) => {
    if (stopping) return;
    stopping = true;
    log.info(`${signal} received - shutting down`);
    setTimeout(() => process.exit(0), 5000).unref();
    // Closing Socket.IO also closes the HTTP server; clients reconnect automatically
    // once the new container is up.
    io.close(() => {
      pool.end().finally(() => process.exit(0));
    });
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (err) => log.error('Unhandled promise rejection', { error: String(err?.stack ?? err) }));
}

main().catch((err) => {
  console.error(`Fatal error during startup: ${err?.stack ?? err}`);
  process.exit(1);
});
