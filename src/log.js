// Minimal leveled logger (no dependency). Writes one line per message:
//   2026-12-24T18:00:00.000Z INFO  Team joined {"team":"Elves"}
// Docker captures stdout/stderr, see `docker compose logs -f app`.

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

export function createLogger(level = 'info') {
  const threshold = LEVELS[level] ?? LEVELS.info;

  function write(lvl, msg, meta) {
    if (LEVELS[lvl] < threshold) return;
    let line = `${new Date().toISOString()} ${lvl.toUpperCase().padEnd(5)} ${msg}`;
    if (meta !== undefined) {
      try {
        line += ' ' + JSON.stringify(meta);
      } catch {
        /* ignore unserializable meta */
      }
    }
    (LEVELS[lvl] >= LEVELS.warn ? process.stderr : process.stdout).write(line + '\n');
  }

  return {
    debug: (msg, meta) => write('debug', msg, meta),
    info: (msg, meta) => write('info', msg, meta),
    warn: (msg, meta) => write('warn', msg, meta),
    error: (msg, meta) => write('error', msg, meta),
  };
}
