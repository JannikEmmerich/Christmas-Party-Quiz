// Admin HTTP API: login/logout, quiz & question editor, images, import/export, history.
// Live game control happens over the /admin Socket.IO namespace (see sockets.js).

import fs from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import { RateLimiter, requireSameOrigin } from '../security.js';
import { NotFoundError, cleanId } from '../validate.js';

export function adminRoutes({ auth, quizStore, gameStore, games, config, log }) {
  const router = express.Router();
  const sameOrigin = requireSameOrigin(config);
  // 10 failed logins per IP per 15 minutes, plus a small delay on each failure.
  const loginLimiter = new RateLimiter({ windowMs: 15 * 60_000, max: 10 });

  router.post('/api/login', sameOrigin, express.json({ limit: '4kb' }), async (req, res) => {
    const ip = req.ip;
    const limit = loginLimiter.status(ip);
    if (limit.blocked) {
      res.set('Retry-After', String(limit.retryAfterSec));
      return res.status(429).json({
        error: `Too many failed attempts. Try again in ${Math.ceil(limit.retryAfterSec / 60)} minute(s).`,
      });
    }
    if (!auth.checkPassword(req.body?.password)) {
      loginLimiter.hit(ip);
      log.warn('Failed admin login', { ip });
      await new Promise((resolve) => setTimeout(resolve, 400));
      return res.status(401).json({ error: 'Wrong password.' });
    }
    loginLimiter.reset(ip);
    auth.login(req, res);
    log.info('Admin logged in', { ip });
    res.json({ ok: true });
  });

  router.post('/api/logout', sameOrigin, (req, res) => {
    auth.logout(req, res);
    res.json({ ok: true });
  });

  // Everything below requires the admin cookie. The auth check runs before any
  // body parser, so anonymous requests can't make the server parse big uploads.
  const api = express.Router();
  api.use((req, res, next) => (auth.isAdmin(req) ? next() : res.status(401).json({ error: 'Please log in.' })));
  api.use(sameOrigin);

  const json = express.json({ limit: '256kb' });
  const paramId = (req) => cleanId(req.params.id);

  api.get('/session', (req, res) => {
    res.json({
      displayUrl: `${config.publicBaseUrl}/display?key=${auth.displayKey}`,
      publicBaseUrl: config.publicBaseUrl,
      maxUploadBytes: config.maxUploadBytes,
    });
  });

  // ---- Quizzes -----------------------------------------------------------------------
  api.get('/quizzes', async (req, res) => res.json(await quizStore.listQuizzes()));

  api.post('/quizzes', json, async (req, res) => res.status(201).json(await quizStore.createQuiz(req.body)));

  api.post('/quizzes/import', express.json({ limit: config.maxImportBytes }), async (req, res) => {
    const id = await quizStore.importQuiz(req.body);
    log.info(`Quiz #${id} imported from JSON`);
    res.status(201).json({ id });
  });

  api.post('/quizzes/import-sample', async (req, res) => {
    const file = path.join(config.appRoot, 'seed', 'christmas-quiz.json');
    const id = await quizStore.importQuiz(JSON.parse(await fs.readFile(file, 'utf8')));
    res.status(201).json({ id });
  });

  api.get('/quizzes/:id', async (req, res) => {
    const quiz = await quizStore.getQuiz(paramId(req));
    if (!quiz) throw new NotFoundError('Quiz not found.');
    res.json(quiz);
  });

  api.put('/quizzes/:id', json, async (req, res) => {
    const quiz = await quizStore.updateQuiz(paramId(req), req.body);
    await games.quizChanged(quiz.id);
    res.json(quiz);
  });

  api.delete('/quizzes/:id', async (req, res) => {
    await quizStore.deleteQuiz(paramId(req));
    res.json({ ok: true });
  });

  api.get('/quizzes/:id/export', async (req, res) => {
    const data = await quizStore.exportQuiz(paramId(req));
    const slug =
      data.quiz.title
        .normalize('NFKD')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 50) || 'quiz';
    res.set('Content-Disposition', `attachment; filename="${slug}.json"`);
    res.type('application/json').send(JSON.stringify(data, null, 2));
  });

  // ---- Questions -----------------------------------------------------------------------
  api.post('/quizzes/:id/questions', json, async (req, res) => {
    const quizId = paramId(req);
    const id = await quizStore.createQuestion(quizId, req.body);
    await games.quizChanged(quizId);
    res.status(201).json(await quizStore.getQuestion(id));
  });

  api.put('/quizzes/:id/order', json, async (req, res) => {
    const quizId = paramId(req);
    await quizStore.reorderQuestions(quizId, req.body?.ids);
    await games.quizChanged(quizId);
    res.json({ ok: true });
  });

  api.put('/questions/:id', json, async (req, res) => {
    const id = paramId(req);
    const quizId = await quizStore.updateQuestion(id, req.body);
    await games.quizChanged(quizId);
    res.json(await quizStore.getQuestion(id));
  });

  api.delete('/questions/:id', async (req, res) => {
    const quizId = await quizStore.deleteQuestion(paramId(req));
    await games.quizChanged(quizId);
    res.json({ ok: true });
  });

  api.post('/questions/:id/duplicate', async (req, res) => {
    const { quizId, id } = await quizStore.duplicateQuestion(paramId(req));
    await games.quizChanged(quizId);
    res.status(201).json(await quizStore.getQuestion(id));
  });

  // ---- Images: raw body upload (the browser sends the file as-is) --------------------
  api.post('/images', express.raw({ type: () => true, limit: config.maxUploadBytes }), async (req, res) => {
    res.status(201).json(await quizStore.saveImage(req.body));
  });

  // ---- Game history ----------------------------------------------------------------------
  api.get('/games', async (req, res) => res.json(await gameStore.listGames(50)));

  router.use('/api/admin', api);
  return router;
}
