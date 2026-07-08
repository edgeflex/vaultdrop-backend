// migrations/run.js — simple forward-only migration runner
// Usage: npm run migrate   (Railway: set as a deploy/release command)
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { pool } from '../src/db/pool.js';
import { logger } from '../src/utils/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function ensureTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename   TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
}

async function appliedSet() {
  const { rows } = await pool.query('SELECT filename FROM schema_migrations');
  return new Set(rows.map(r => r.filename));
}

async function run() {
  await ensureTable();
  const applied = await appliedSet();

  const files = (await readdir(__dirname))
    .filter(f => f.endsWith('.sql'))
    .sort();                                   // 001_, 002_, …

  for (const file of files) {
    if (applied.has(file)) {
      logger.info(`↩︎  skip ${file} (already applied)`);
      continue;
    }
    const sql = await readFile(path.join(__dirname, file), 'utf8');
    logger.info(`▶︎  applying ${file}`);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations(filename) VALUES ($1)', [file]);
      await client.query('COMMIT');
      logger.info(`✓  applied ${file}`);
    } catch (err) {
      await client.query('ROLLBACK');
      logger.error({ err }, `✗  failed ${file}`);
      throw err;
    } finally {
      client.release();
    }
  }
  logger.info('All migrations complete.');
  await pool.end();
}

run().catch((err) => {
  logger.error({ err }, 'Migration run failed');
  process.exit(1);
});
