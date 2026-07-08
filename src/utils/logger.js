// src/utils/logger.js
import pino from 'pino';
import { config } from '../config/env.js';

export const logger = pino({
  level: config.env === 'production' ? 'info' : 'debug',
  // Pretty-print only in dev; Railway captures JSON logs in production.
  transport: config.env === 'production'
    ? undefined
    : { target: 'pino-pretty', options: { colorize: true, translateTime: 'HH:MM:ss' } },
});
