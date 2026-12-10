// Public HTTP routes: pages, health check, images, QR code, optional custom sounds.

import fs from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import { normalizeCode } from '../game.js';
import { qrSvg } from '../qr.js';
import { isUuid } from '../validate.js';

/** Sound effects the projector knows; a file sounds/<name>.mp3 (or .ogg/.wav/.m4a) replaces the built-in synth. */
export const SOUND_NAMES = ['buzz', 'correct', 'wrong', 'ding', 'strike', 'fanfare', 'join', 'queue', 'open', 'reveal', 'question'];

export function publicRoutes({ pool, quizStore, auth, config, log }) {
  const router = express.Router();
  const publicDir = path.join(config.appRoot, 'public');
  const page = (file) => (req, res) => {
    res.set('Cache-Control', 'no-cache');
    res.sendFile(path.join(publicDir, file));
  };

  // ---- Pages -------------------------------------------------------------------------
  router.get(['/', '/join'], page('team.html'));
  router.get('/display', page('display.html'));
  router.get('/admin/login', page('login.html'));
  router.get('/admin', (req, res, next) => {
    if (!auth.isAdmin(req)) return res.redirect(302, '/admin/login');
    return page('admin.html')(req, res, next);
  });

  // ---- Health check (Docker HEALTHCHECK / monitoring): app + database ------------
  router.get('/health', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      await pool.query('SELECT 1');
      res.json({ status: 'ok', db: 'ok', uptime: Math.round(process.uptime()) });
    } catch (err) {
      // Details only in the log - this endpoint is public.
      log.warn('Health check: database unreachable', { error: err.message });
      res.status(503).json({ status: 'error', db: 'unreachable' });
    }
  });

  // ---- Question images (ids are random UUIDs, so they cannot be enumerated) ------
  router.get('/api/images/:id', async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).end();
    const image = await quizStore.getImage(req.params.id.toLowerCase());
    if (!image) return res.status(404).end();
    res.set({
      'Content-Type': image.mime_type,
      'Cache-Control': 'private, max-age=31536000, immutable', // content never changes for an id
      'Content-Disposition': 'inline',
    });
    res.send(image.data);
  });

  // ---- QR code for the join link ---------------------------------------------------
  // Generated for any well-formed code (not only the active one) so that this
  // endpoint cannot be used to test whether a guessed code exists.
  router.get('/api/qr.svg', (req, res) => {
    const code = normalizeCode(req.query.code);
    if (!/^[A-Z0-9]{4,8}$/.test(code)) return res.status(400).type('text/plain').send('Invalid code');
    // no-cache: a corrected PUBLIC_BASE_URL must show up on the next projector reload.
    res.set({ 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-cache' });
    res.send(qrSvg(`${config.publicBaseUrl}/join?code=${code}`));
  });

  // ---- Optional custom sound files ---------------------------------------------------
  router.get('/sounds/index.json', async (req, res) => {
    const map = {};
    try {
      for (const file of await fs.readdir(config.soundsDir)) {
        const m = /^([a-z]+)\.(mp3|ogg|wav|m4a)$/i.exec(file);
        const name = m?.[1].toLowerCase();
        if (name && SOUND_NAMES.includes(name)) map[name] = `/sounds/${encodeURIComponent(file)}`;
      }
    } catch {
      /* no sounds directory - use the built-in sounds */
    }
    res.set('Cache-Control', 'no-cache').json(map);
  });
  router.use('/sounds', express.static(config.soundsDir, { index: false, dotfiles: 'ignore', maxAge: '1h' }));

  return router;
}
