// Imports a quiz JSON file into the database (creates a new quiz).
//
//   Docker:  docker compose exec app node src/cli/import.js seed/christmas-quiz.json
//   Local:   npm run seed     (or: node src/cli/import.js path/to/quiz.json)
//
// Needs only the database settings (DATABASE_URL or PGHOST/PGUSER/...).

import fs from 'node:fs/promises';
import path from 'node:path';
import { APP_ROOT, loadDbConfig } from '../config.js';
import { createPool, waitForDatabase } from '../db.js';
import { createLogger } from '../log.js';
import { migrate } from '../migrate.js';
import { createQuizStore } from '../quizStore.js';

const file = process.argv[2];
if (!file) {
  console.error('Usage: node src/cli/import.js <quiz.json>');
  process.exit(2);
}

const log = createLogger('info');
const pool = createPool(loadDbConfig(), log);
try {
  await waitForDatabase(pool, log, { attempts: 10 });
  await migrate(pool, log, path.join(APP_ROOT, 'migrations'));
  const data = JSON.parse(await fs.readFile(path.resolve(file), 'utf8'));
  const maxMb = Number(process.env.MAX_UPLOAD_MB) || 5;
  const quizStore = createQuizStore(pool, { maxUploadBytes: maxMb * 1024 * 1024 });
  const id = await quizStore.importQuiz(data);
  log.info(`Imported "${data?.quiz?.title ?? data?.title}" as quiz #${id} - it is now listed in the admin panel.`);
} catch (err) {
  log.error(`Import failed: ${err.message}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
