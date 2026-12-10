// All configuration comes from environment variables (see .env.example).
// loadConfig() never throws: it returns { ...values, errors, warnings } and the
// server refuses to start while `errors` is not empty.

import path from 'node:path';

/** Absolute path of the project root (the folder containing package.json). */
export const APP_ROOT = path.resolve(import.meta.dirname, '..');

// Values from .env.example that must not survive into a real deployment.
const PLACEHOLDER_HINTS = ['change-me', 'changeme', 'replace-me'];

function readInt(env, name, def, min, max, errors) {
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    errors.push(`${name} must be a whole number between ${min} and ${max} (got "${raw}").`);
    return def;
  }
  return n;
}

/**
 * Express "trust proxy" setting. Default: trust proxies on loopback and private
 * networks - this covers nginx on the same host (it reaches the container via
 * the Docker bridge network) and a cloudflared container in the same Compose
 * project. Accepts true/false, a hop count, or a comma separated list of
 * IPs/subnets/keywords (see https://expressjs.com/en/guide/behind-proxies.html).
 */
function parseTrustProxy(raw) {
  const v = (raw ?? '').trim();
  if (v === '') return 'loopback, linklocal, uniquelocal';
  if (/^(true|yes|on)$/i.test(v)) return true;
  if (/^(false|no|off)$/i.test(v)) return false;
  if (/^\d+$/.test(v)) return Number(v);
  return v;
}

/** Database settings only - used by the server and by the CLI scripts. */
export function loadDbConfig(env = process.env) {
  const errors = [];
  return {
    // If DATABASE_URL is empty, `pg` reads PGHOST, PGPORT, PGUSER, PGPASSWORD
    // and PGDATABASE itself (docker-compose.yml sets those).
    databaseUrl: env.DATABASE_URL?.trim() || null,
    poolMax: readInt(env, 'PG_POOL_MAX', 10, 1, 100, errors),
    errors,
  };
}

export function loadConfig(env = process.env) {
  const errors = [];
  const warnings = [];
  const isPlaceholder = (v) => PLACEHOLDER_HINTS.some((p) => v.toLowerCase().includes(p));

  const adminPassword = env.ADMIN_PASSWORD ?? '';
  if (adminPassword.length < 8) {
    errors.push('ADMIN_PASSWORD must be set and at least 8 characters long.');
  } else if (isPlaceholder(adminPassword)) {
    errors.push('ADMIN_PASSWORD still contains the placeholder from .env.example - choose a real password.');
  }

  const sessionSecret = env.SESSION_SECRET ?? '';
  if (sessionSecret.length < 32) {
    errors.push('SESSION_SECRET must be at least 32 characters long (generate one with: openssl rand -hex 32).');
  } else if (isPlaceholder(sessionSecret)) {
    errors.push('SESSION_SECRET still contains the placeholder from .env.example (generate one with: openssl rand -hex 32).');
  }

  const port = readInt(env, 'PORT', 3000, 1, 65535, errors);

  // Public URL as seen by the players' phones: used for the QR code, the join
  // link on the projector and the CSRF/WebSocket origin check.
  let rawBase = (env.PUBLIC_BASE_URL ?? '').trim();
  if (!rawBase) {
    rawBase = `http://localhost:${port}`;
    warnings.push(`PUBLIC_BASE_URL is not set - QR codes and links will point to ${rawBase}.`);
  }
  let publicUrl;
  try {
    publicUrl = new URL(rawBase);
    if (publicUrl.protocol !== 'http:' && publicUrl.protocol !== 'https:') throw new Error('protocol');
    if (publicUrl.pathname !== '/' || publicUrl.search || publicUrl.hash) {
      errors.push(`PUBLIC_BASE_URL must not contain a path (got "${rawBase}"). Serve the app at the root of a (sub)domain, e.g. https://quiz.example.com.`);
    }
  } catch {
    errors.push(`PUBLIC_BASE_URL must be a full URL like https://quiz.example.com (got "${rawBase}").`);
    publicUrl = new URL(`http://localhost:${port}`);
  }
  // Reserved example domains (like the value in .env.example) can never be
  // reached by the phones: the QR code would be useless. Refuse to start.
  if (/(^|\.)example\.(com|net|org)$|\.example$/i.test(publicUrl.hostname)) {
    errors.push(
      `PUBLIC_BASE_URL is still the example address ${publicUrl.origin} - set it to the address the phones use ` +
        '(e.g. https://quiz.your-domain.com) in .env, then run: docker compose up -d',
    );
  }
  if (publicUrl.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(publicUrl.hostname)) {
    warnings.push('PUBLIC_BASE_URL uses http:// - phones need HTTPS for the screen wake lock, and the admin cookie is not marked Secure.');
  }

  const cookieSecureRaw = (env.COOKIE_SECURE ?? 'auto').trim().toLowerCase();
  const cookieSecure = cookieSecureRaw === 'true' ? true : cookieSecureRaw === 'false' ? false : 'auto';

  const logLevel = ['debug', 'info', 'warn', 'error'].includes(env.LOG_LEVEL) ? env.LOG_LEVEL : 'info';

  const db = loadDbConfig(env);
  errors.push(...db.errors);

  return {
    appRoot: APP_ROOT,
    host: (env.HOST ?? '').trim() || '0.0.0.0',
    port,
    adminPassword,
    sessionSecret,
    sessionTtlMs: readInt(env, 'SESSION_TTL_HOURS', 24, 1, 24 * 30, errors) * 3600_000,
    publicBaseUrl: publicUrl.origin, // normalized, no trailing slash
    publicOrigin: publicUrl.origin,
    publicHost: publicUrl.host, // shown on the projector ("go to quiz.example.com")
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    cookieSecure,
    maxUploadBytes: readInt(env, 'MAX_UPLOAD_MB', 5, 1, 50, errors) * 1024 * 1024,
    maxImportBytes: readInt(env, 'MAX_IMPORT_MB', 50, 1, 500, errors) * 1024 * 1024,
    soundsDir: path.resolve(APP_ROOT, (env.SOUNDS_DIR ?? '').trim() || 'sounds'),
    logLevel,
    db,
    errors,
    warnings,
  };
}
