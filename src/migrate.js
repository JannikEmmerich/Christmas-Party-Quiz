// Tiny migration runner: applies migrations/NNN_name.sql files in order, each
// in its own transaction, and records them in the schema_migrations table.
// An advisory lock makes concurrent runs (e.g. two containers) wait for each other.

import fs from 'node:fs/promises';
import path from 'node:path';

const LOCK_ID = 7_242_512; // arbitrary constant for pg_advisory_lock

export async function migrate(pool, log, dir) {
  const files = (await fs.readdir(dir)).filter((f) => /^\d+_[\w-]+\.sql$/.test(f)).sort();
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_ID]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version    text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    const { rows } = await client.query('SELECT version FROM schema_migrations');
    const applied = new Set(rows.map((r) => r.version));

    for (const file of files) {
      if (applied.has(file)) continue;
      const sql = await fs.readFile(path.join(dir, file), 'utf8');
      log.info(`Applying database migration ${file}`);
      try {
        await client.query('BEGIN');
        await client.query(sql); // simple query protocol: multiple statements allowed
        await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw new Error(`Migration ${file} failed: ${err.message}`);
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]).catch(() => {});
    client.release();
  }
}
