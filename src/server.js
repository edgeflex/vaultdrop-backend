// src/server.js — VaultDrop API entrypoint (Railway)
import express from 'express';
import http from 'node:http';
import helmet from 'helmet';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import pinoHttp from 'pino-http';

import { config } from './config/env.js';
import { logger } from './utils/logger.js';
import { attachUser } from './middleware/auth.js';

import { authRouter } from './routes/auth.js';
import { paymentsRouter } from './routes/payments.js';
import { itemsRouter } from './routes/items.js';
import { sellersRouter } from './routes/sellers.js';
import { marketMatchRouter } from './routes/marketMatch.js';
import { webhookRouter } from './routes/webhooks.js';
import { attachLiveSocket } from './sockets/live.js';

const app = express();
app.set('trust proxy', 1);                 // Railway sits behind a proxy

app.use(helmet());
app.use(cors({
  origin: config.corsOrigins.includes('*') ? true : config.corsOrigins,
  credentials: true,
}));
app.use(pinoHttp({ logger }));

// ── Stripe webhook needs the RAW body, so mount it BEFORE express.json() ──
app.use('/webhooks', express.raw({ type: 'application/json' }), webhookRouter);

// JSON parser for everything else
app.use(express.json({ limit: '1mb' }));

// Global rate limit
app.use(rateLimit({ windowMs: 60_000, max: 120, standardHeaders: true, legacyHeaders: false }));

// Attach user (optional) to all API routes
app.use('/api', attachUser);

// Health check (Railway uses this)
app.get('/health', (_req, res) => res.json({ ok: true, ts: Date.now() }));

// Routes
app.use('/api/auth',        authRouter);
app.use('/api/payments',    paymentsRouter);
app.use('/api/items',       itemsRouter);
app.use('/api/sellers',     sellersRouter);
app.use('/api/market-match', marketMatchRouter);

// 404 + error handlers
app.use((_req, res) => res.status(404).json({ error: 'not_found' }));
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  logger.error({ err }, 'Unhandled error');
  res.status(500).json({ error: 'internal_error' });
});

// HTTP + WebSocket on the same server (Railway exposes one port)
const server = http.createServer(app);
attachLiveSocket(server);

server.listen(config.port, () => {
  logger.info(`VaultDrop API listening on :${config.port} (${config.env})`);
});
