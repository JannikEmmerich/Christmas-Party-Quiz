// HTTP security headers, same-origin (CSRF) checks and small in-memory rate limiters.

/**
 * Security headers for every response. The Content-Security-Policy only allows
 * our own scripts/styles (no inline code, no CDNs). TLS/HSTS is the job of the
 * reverse proxy or tunnel in front of the app.
 */
export function securityHeaders(config) {
  const wsOrigin = config.publicOrigin.replace(/^http/, 'ws'); // https -> wss
  const csp = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    "media-src 'self' blob:",
    `connect-src 'self' ${wsOrigin}`,
    "frame-src 'self'",
    "frame-ancestors 'self'", // only the admin page may embed the projector preview
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ');

  return (req, res, next) => {
    res.setHeader('Content-Security-Policy', csp);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    next();
  };
}

/**
 * True if the request comes from our own pages. Browsers always send an Origin
 * header on cross-site requests and WebSocket handshakes, so a missing header
 * means a non-browser client (curl, the CLI scripts) which cannot ride on an
 * admin's cookie anyway.
 */
export function isAllowedOrigin(req, config) {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (origin === config.publicOrigin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false; // e.g. "null" from sandboxed frames
  }
}

/** Express middleware: rejects state-changing requests from other sites (CSRF defense in depth). */
export function requireSameOrigin(config) {
  return (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    if (isAllowedOrigin(req, config)) return next();
    res.status(403).json({ error: 'Cross-site request blocked.' });
  };
}

/** Fixed-window counter per key (e.g. per IP address). */
export class RateLimiter {
  constructor({ windowMs, max }) {
    this.windowMs = windowMs;
    this.max = max;
    this.entries = new Map();
    const timer = setInterval(() => this.prune(), Math.min(windowMs, 60_000));
    timer.unref();
  }

  status(key) {
    const entry = this.entries.get(key);
    const now = Date.now();
    if (!entry || entry.resetAt <= now) return { blocked: false, retryAfterSec: 0 };
    return { blocked: entry.count >= this.max, retryAfterSec: Math.ceil((entry.resetAt - now) / 1000) };
  }

  hit(key) {
    const now = Date.now();
    let entry = this.entries.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + this.windowMs };
      this.entries.set(key, entry);
    }
    entry.count += 1;
    return entry.count;
  }

  reset(key) {
    this.entries.delete(key);
  }

  prune() {
    const now = Date.now();
    for (const [key, entry] of this.entries) if (entry.resetAt <= now) this.entries.delete(key);
  }
}

/** Token bucket for per-connection event rate limiting. Returns a function: () => allowed. */
export function tokenBucket({ capacity, refillPerSec }) {
  let tokens = capacity;
  let last = Date.now();
  return () => {
    const now = Date.now();
    tokens = Math.min(capacity, tokens + ((now - last) / 1000) * refillPerSec);
    last = now;
    if (tokens < 1) return false;
    tokens -= 1;
    return true;
  };
}
