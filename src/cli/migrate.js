// Runs the database migrations without starting the server (the server also
// runs them on every start, so this is only needed for manual maintenance).
//
//   docker compose exec app node src/cli/migrate.js

import path from 'node:path';
import { APP_ROOT, loadDbConfig } from '../config.js';
import { createPool, waitForDatabase } from '../db.js';
import { createLogger } from '../log.js';
import { migrate } from '../migrate.js';

const log = createLogger('info');
const pool = createPool(loadDbConfig(), log);
try {
  await waitForDatabase(pool, log, { attempts: 10 });
  await migrate(pool, log, path.join(APP_ROOT, 'migrations'));
  log.info('Database schema is up to date.');
} catch (err) {
  log.error(`Migration failed: ${err.message}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
