// PostgreSQL access via `pg` (no ORM). Queries live in quizStore.js / gameStore.js.

import pg from 'pg';

// Return int8/bigint (e.g. COUNT(*), SUM(), bigint ids) as JS numbers instead of
// strings. Safe here: none of our values come anywhere near 2^53.
pg.types.setTypeParser(pg.types.builtins.INT8, (value) => Number(value));

export function createPool(dbConfig, log) {
  const pool = new pg.Pool({
    connectionString: dbConfig.databaseUrl ?? undefined,
    max: dbConfig.poolMax ?? 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    query_timeout: 15_000,
    application_name: 'christmas-quiz',
  });
  // Idle clients can fail (e.g. when the db container restarts). Without this
  // handler the error would crash the process; the pool reconnects by itself.
  pool.on('error', (err) => log.warn('Postgres connection lost (will reconnect on next query)', { error: err.message }));
  return pool;
}

/** Retries until the database answers - the app may start before Postgres is ready. */
export async function waitForDatabase(pool, log, { attempts = 30, delayMs = 2000 } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      await pool.query('SELECT 1');
      if (attempt > 1) log.info('Database is reachable');
      return;
    } catch (err) {
      if (attempt >= attempts) {
        throw new Error(`Database not reachable after ${attempts} attempts: ${err.message}`);
      }
      log.warn(`Waiting for database (attempt ${attempt}/${attempts}): ${err.message}`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

/** Runs fn(client) inside BEGIN/COMMIT; rolls back if fn throws. */
export async function withTransaction(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* connection already broken - nothing to roll back */
    }
    throw err;
  } finally {
    client.release();
  }
}
