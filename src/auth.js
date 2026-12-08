// Admin authentication: a password from .env and a signed, stateless session
// cookie (HMAC-SHA256). No session table needed, and sessions survive app
// restarts. Changing ADMIN_PASSWORD or SESSION_SECRET logs out every session.
//
// The projector view uses a separate "display key" (derived from SESSION_SECRET)
// so the beamer PC does not need the admin password - see the admin header.

import crypto from 'node:crypto';

export const COOKIE_NAME = 'xmasquiz_admin';

const sha256 = (data) => crypto.createHash('sha256').update(data).digest();

/** Constant-time string comparison. */
function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

export function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i < 1) continue;
    const key = part.slice(0, i).trim();
    if (key in out) continue;
    const value = part.slice(i + 1).trim();
    try {
      out[key] = decodeURIComponent(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

export function createAuth(config) {
  const passwordHash = sha256(config.adminPassword);
  const signingKey = crypto
    .createHmac('sha256', config.sessionSecret)
    .update('admin-session\0')
    .update(passwordHash)
    .digest();
  const displayKey = crypto
    .createHmac('sha256', config.sessionSecret)
    .update('display-key')
    .digest('base64url')
    .slice(0, 24);

  const sign = (payload) => crypto.createHmac('sha256', signingKey).update(payload).digest('base64url');

  function createSessionToken() {
    const payload = Buffer.from(
      JSON.stringify({ exp: Date.now() + config.sessionTtlMs, n: crypto.randomBytes(6).toString('hex') }),
    ).toString('base64url');
    return `${payload}.${sign(payload)}`;
  }

  function verifySessionToken(token) {
    if (typeof token !== 'string' || token.length > 512) return false;
    const dot = token.indexOf('.');
    if (dot < 1) return false;
    const payload = token.slice(0, dot);
    if (!safeEqual(token.slice(dot + 1), sign(payload))) return false;
    try {
      const { exp } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      return typeof exp === 'number' && exp > Date.now();
    } catch {
      return false;
    }
  }

  /** Cookie flags. Secure is set when the request arrived via HTTPS (X-Forwarded-Proto behind a proxy). */
  function cookieOptions(req) {
    const secure = config.cookieSecure === 'auto' ? Boolean(req.secure) : config.cookieSecure;
    return { httpOnly: true, sameSite: 'lax', secure, path: '/' };
  }

  return {
    displayKey,

    checkPassword(input) {
      if (typeof input !== 'string' || input.length === 0 || input.length > 1024) return false;
      return crypto.timingSafeEqual(sha256(input), passwordHash);
    },

    /** Works for Express requests and raw Socket.IO handshake requests. */
    isAdmin(req) {
      return verifySessionToken(parseCookies(req.headers.cookie)[COOKIE_NAME]);
    },

    login(req, res) {
      res.cookie(COOKIE_NAME, createSessionToken(), { ...cookieOptions(req), maxAge: config.sessionTtlMs });
    },

    logout(req, res) {
      res.clearCookie(COOKIE_NAME, cookieOptions(req));
    },

    checkDisplayKey(key) {
      return typeof key === 'string' && key.length > 0 && safeEqual(key, displayKey);
    },
  };
}
