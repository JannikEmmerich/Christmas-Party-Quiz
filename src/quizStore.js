// Quiz content: quizzes, questions, options, images, JSON import/export.
// Plain SQL with `pg`; every write that touches several rows runs in a transaction.

import { withTransaction } from './db.js';
import { AppError, NotFoundError, ValidationError, cleanId, cleanInt, cleanText, cleanUuid } from './validate.js';

export const QUESTION_TYPES = ['multiple_choice', 'open', 'feud'];

export const LIMITS = Object.freeze({
  quizTitle: 120,
  quizDescription: 1000,
  questionText: 500,
  answer: 300,
  optionText: 200,
  mcMin: 2,
  mcMax: 6,
  feudMin: 3,
  feudMax: 8,
  maxPoints: 1000,
  questionsPerQuiz: 300,
});

const LETTERS = 'ABCDEFGH';
export const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

/** Detects the image type from its first bytes ("magic numbers") - never trust the client's Content-Type. */
export function detectImageType(buf) {
  if (!Buffer.isBuffer(buf)) return null;
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') {
    return 'image/webp';
  }
  return null; // SVG and everything else is rejected on purpose (SVG can carry scripts)
}

export const imageUrl = (imageId) => (imageId ? `/api/images/${imageId}` : null);

/**
 * Validates question input (from the editor or an imported JSON file) and
 * returns a clean object. Family Feud answers are sorted from highest to
 * lowest points; `position` is their rank (0 = top answer).
 */
export function normalizeQuestion(input) {
  if (!input || typeof input !== 'object') throw new ValidationError('Question data is missing.');
  const type = String(input.type ?? '');
  if (!QUESTION_TYPES.includes(type)) {
    throw new ValidationError('Question type must be "multiple_choice", "open" or "feud".');
  }
  const text = cleanText(input.text, { field: 'Question text', min: 1, max: LIMITS.questionText, multiline: true });
  const points =
    type === 'feud' ? 0 : cleanInt(input.points ?? 10, { field: 'Points', min: 0, max: LIMITS.maxPoints });
  let answer = '';
  let options = [];

  if (type === 'multiple_choice') {
    const raw = Array.isArray(input.options) ? input.options : [];
    if (raw.length < LIMITS.mcMin || raw.length > LIMITS.mcMax) {
      throw new ValidationError(`Multiple choice questions need ${LIMITS.mcMin}-${LIMITS.mcMax} answer options.`);
    }
    options = raw.map((o, i) => ({
      text: cleanText(typeof o === 'object' && o !== null ? o.text : o, {
        field: `Option ${LETTERS[i]}`,
        min: 1,
        max: LIMITS.optionText,
      }),
      isCorrect: Boolean(o?.correct ?? o?.isCorrect),
      points: 0,
      position: i,
    }));
    if (options.filter((o) => o.isCorrect).length !== 1) {
      throw new ValidationError('Mark exactly one answer option as correct.');
    }
  } else if (type === 'open') {
    answer = cleanText(input.answer, { field: 'Answer', min: 1, max: LIMITS.answer });
  } else {
    const raw = Array.isArray(input.answers) ? input.answers : Array.isArray(input.options) ? input.options : [];
    if (raw.length < LIMITS.feudMin || raw.length > LIMITS.feudMax) {
      throw new ValidationError(`Family Feud questions need ${LIMITS.feudMin}-${LIMITS.feudMax} answers.`);
    }
    options = raw
      .map((o, i) => ({
        text: cleanText(o?.text, { field: `Answer ${i + 1}`, min: 1, max: LIMITS.optionText }),
        points: cleanInt(o?.points, { field: `Points of answer ${i + 1}`, min: 0, max: LIMITS.maxPoints }),
        order: i,
      }))
      .sort((a, b) => b.points - a.points || a.order - b.order)
      .map((o, i) => ({ text: o.text, points: o.points, isCorrect: false, position: i }));
  }

  const imageId = input.imageId === undefined || input.imageId === null || input.imageId === '' ? null : cleanUuid(input.imageId, 'image');
  return { type, text, points, answer, imageId, options };
}

function cleanQuizMeta(input) {
  return {
    title: cleanText(input?.title, { field: 'Quiz title', min: 1, max: LIMITS.quizTitle }),
    description: cleanText(input?.description ?? '', { field: 'Description', max: LIMITS.quizDescription, multiline: true }),
  };
}

function mapQuestion(row, options) {
  return {
    id: row.id,
    quizId: row.quiz_id,
    type: row.type,
    text: row.text,
    answer: row.answer,
    points: row.points,
    imageId: row.image_id,
    imageUrl: imageUrl(row.image_id),
    options: options.map((o) => ({ id: o.id, position: o.position, text: o.text, isCorrect: o.is_correct, points: o.points })),
  };
}

export function createQuizStore(pool, { maxUploadBytes = 5 * 1024 * 1024 } = {}) {
  const maxUploadMb = Math.round(maxUploadBytes / 1024 / 1024);

  async function touchQuiz(db, quizId) {
    await db.query('UPDATE quizzes SET updated_at = now() WHERE id = $1', [quizId]);
  }

  async function lockQuiz(db, quizId) {
    const { rowCount } = await db.query('SELECT id FROM quizzes WHERE id = $1 FOR UPDATE', [quizId]);
    if (!rowCount) throw new NotFoundError('Quiz not found.');
  }

  async function insertOptions(db, questionId, options) {
    if (!options.length) return;
    const values = [];
    const params = [];
    options.forEach((o, i) => {
      const b = i * 5;
      values.push(`($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5})`);
      params.push(questionId, o.position, o.text, o.isCorrect, o.points);
    });
    await db.query(
      `INSERT INTO question_options (question_id, position, text, is_correct, points) VALUES ${values.join(', ')}`,
      params,
    );
  }

  async function insertQuestion(db, quizId, q, sortOrder) {
    const { rows } = await db.query(
      `INSERT INTO questions (quiz_id, type, text, answer, points, sort_order, image_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [quizId, q.type, q.text, q.answer, q.points, sortOrder, q.imageId],
    );
    await insertOptions(db, rows[0].id, q.options);
    return rows[0].id;
  }

  async function assertImageExists(db, imageId) {
    if (!imageId) return;
    const { rowCount } = await db.query('SELECT 1 FROM images WHERE id = $1', [imageId]);
    if (!rowCount) throw new ValidationError('The image was not found - please upload it again.');
  }

  async function insertImage(db, buffer, mimeType) {
    const { rows } = await db.query('INSERT INTO images (mime_type, data, byte_size) VALUES ($1, $2, $3) RETURNING id', [
      mimeType,
      buffer,
      buffer.length,
    ]);
    return rows[0].id;
  }

  function decodeDataUri(uri, questionNumber) {
    const prefix = `Question ${questionNumber}: image`;
    if (typeof uri !== 'string') throw new ValidationError(`${prefix} must be a "data:image/...;base64," string.`);
    const comma = uri.indexOf(',');
    const header = comma > 0 ? uri.slice(0, comma) : '';
    if (!/^data:image\/(png|jpeg|gif|webp);base64$/i.test(header)) {
      throw new ValidationError(`${prefix} must be a PNG, JPEG, GIF or WebP data URI.`);
    }
    const buffer = Buffer.from(uri.slice(comma + 1), 'base64');
    if (buffer.length > maxUploadBytes) throw new ValidationError(`${prefix} is larger than ${maxUploadMb} MB.`);
    const mimeType = detectImageType(buffer);
    if (!mimeType) throw new ValidationError(`${prefix} is not a valid PNG, JPEG, GIF or WebP file.`);
    return { buffer, mimeType };
  }

  const store = {
    async listQuizzes() {
      const { rows } = await pool.query(`
        SELECT q.id, q.title, q.description, q.updated_at, count(qu.id) AS question_count,
               count(qu.id) FILTER (WHERE qu.type = 'multiple_choice') AS mc_count,
               count(qu.id) FILTER (WHERE qu.type = 'open') AS open_count,
               count(qu.id) FILTER (WHERE qu.type = 'feud') AS feud_count
          FROM quizzes q
          LEFT JOIN questions qu ON qu.quiz_id = q.id
         GROUP BY q.id
         ORDER BY q.updated_at DESC, q.id DESC`);
      return rows.map((r) => ({
        id: r.id,
        title: r.title,
        description: r.description,
        updatedAt: r.updated_at,
        questionCount: r.question_count,
        counts: { multiple_choice: r.mc_count, open: r.open_count, feud: r.feud_count },
      }));
    },

    /** Quiz with all questions (including answers - admin/server use only). */
    async getQuiz(id, db = pool) {
      const { rows: quizRows } = await db.query('SELECT id, title, description, updated_at FROM quizzes WHERE id = $1', [id]);
      if (!quizRows.length) return null;
      const { rows: questions } = await db.query(
        `SELECT id, quiz_id, type, text, answer, points, image_id
           FROM questions WHERE quiz_id = $1 ORDER BY sort_order, id`,
        [id],
      );
      const { rows: options } = await db.query(
        `SELECT o.id, o.question_id, o.position, o.text, o.is_correct, o.points
           FROM question_options o JOIN questions q ON q.id = o.question_id
          WHERE q.quiz_id = $1 ORDER BY o.question_id, o.position`,
        [id],
      );
      const byQuestion = new Map();
      for (const o of options) {
        if (!byQuestion.has(o.question_id)) byQuestion.set(o.question_id, []);
        byQuestion.get(o.question_id).push(o);
      }
      const quiz = quizRows[0];
      return {
        id: quiz.id,
        title: quiz.title,
        description: quiz.description,
        updatedAt: quiz.updated_at,
        questions: questions.map((q) => mapQuestion(q, byQuestion.get(q.id) ?? [])),
      };
    },

    async getQuestion(id) {
      const { rows } = await pool.query('SELECT id, quiz_id, type, text, answer, points, image_id FROM questions WHERE id = $1', [id]);
      if (!rows.length) return null;
      const { rows: options } = await pool.query(
        'SELECT id, question_id, position, text, is_correct, points FROM question_options WHERE question_id = $1 ORDER BY position',
        [id],
      );
      return mapQuestion(rows[0], options);
    },

    async createQuiz(input) {
      const { title, description } = cleanQuizMeta(input);
      const { rows } = await pool.query('INSERT INTO quizzes (title, description) VALUES ($1, $2) RETURNING id', [title, description]);
      return store.getQuiz(rows[0].id);
    },

    async updateQuiz(id, input) {
      const { title, description } = cleanQuizMeta(input);
      const { rowCount } = await pool.query(
        'UPDATE quizzes SET title = $2, description = $3, updated_at = now() WHERE id = $1',
        [id, title, description],
      );
      if (!rowCount) throw new NotFoundError('Quiz not found.');
      return store.getQuiz(id);
    },

    async deleteQuiz(id) {
      const { rowCount: busy } = await pool.query(
        "SELECT 1 FROM games WHERE quiz_id = $1 AND status <> 'finished'",
        [id],
      );
      if (busy) throw new AppError('This quiz is used by the current game. End the game first.', 409);
      const { rowCount } = await pool.query('DELETE FROM quizzes WHERE id = $1', [id]);
      if (!rowCount) throw new NotFoundError('Quiz not found.');
    },

    /** Appends a question to the end of the quiz. Returns the new question id. */
    async createQuestion(quizId, input) {
      const q = normalizeQuestion(input);
      return withTransaction(pool, async (db) => {
        await lockQuiz(db, quizId); // serializes concurrent sort_order calculations
        const { rows } = await db.query(
          'SELECT count(*) AS n, coalesce(max(sort_order), -1) AS max FROM questions WHERE quiz_id = $1',
          [quizId],
        );
        if (rows[0].n >= LIMITS.questionsPerQuiz) {
          throw new ValidationError(`A quiz can have at most ${LIMITS.questionsPerQuiz} questions.`);
        }
        await assertImageExists(db, q.imageId);
        const id = await insertQuestion(db, quizId, q, rows[0].max + 1);
        await touchQuiz(db, quizId);
        return id;
      });
    },

    /** Replaces a question's content and options. Returns its quiz id. */
    async updateQuestion(id, input) {
      const q = normalizeQuestion(input);
      return withTransaction(pool, async (db) => {
        const { rows } = await db.query('SELECT quiz_id FROM questions WHERE id = $1 FOR UPDATE', [id]);
        if (!rows.length) throw new NotFoundError('Question not found.');
        await assertImageExists(db, q.imageId);
        await db.query(
          `UPDATE questions SET type = $2, text = $3, answer = $4, points = $5, image_id = $6, updated_at = now()
            WHERE id = $1`,
          [id, q.type, q.text, q.answer, q.points, q.imageId],
        );
        await db.query('DELETE FROM question_options WHERE question_id = $1', [id]);
        await insertOptions(db, id, q.options);
        await touchQuiz(db, rows[0].quiz_id);
        return rows[0].quiz_id;
      });
    },

    async deleteQuestion(id) {
      return withTransaction(pool, async (db) => {
        const { rows } = await db.query('DELETE FROM questions WHERE id = $1 RETURNING quiz_id', [id]);
        if (!rows.length) throw new NotFoundError('Question not found.');
        await touchQuiz(db, rows[0].quiz_id);
        return rows[0].quiz_id;
      });
    },

    /** Copies a question (with options and image) right after the original. */
    async duplicateQuestion(id) {
      return withTransaction(pool, async (db) => {
        const { rows } = await db.query('SELECT quiz_id, sort_order FROM questions WHERE id = $1', [id]);
        if (!rows.length) throw new NotFoundError('Question not found.');
        const { quiz_id: quizId, sort_order: sortOrder } = rows[0];
        await lockQuiz(db, quizId);
        await db.query('UPDATE questions SET sort_order = sort_order + 1 WHERE quiz_id = $1 AND sort_order > $2', [
          quizId,
          sortOrder,
        ]);
        const { rows: copy } = await db.query(
          `INSERT INTO questions (quiz_id, type, text, answer, points, sort_order, image_id)
           SELECT quiz_id, type, text, answer, points, sort_order + 1, image_id FROM questions WHERE id = $1
           RETURNING id`,
          [id],
        );
        await db.query(
          `INSERT INTO question_options (question_id, position, text, is_correct, points)
           SELECT $2, position, text, is_correct, points FROM question_options WHERE question_id = $1`,
          [id, copy[0].id],
        );
        await touchQuiz(db, quizId);
        return { quizId, id: copy[0].id };
      });
    },

    /** Sets the question order; `ids` must contain every question of the quiz exactly once. */
    async reorderQuestions(quizId, ids) {
      if (!Array.isArray(ids)) throw new ValidationError('Expected a list of question ids.');
      const clean = ids.map((x) => cleanId(x, 'question id'));
      return withTransaction(pool, async (db) => {
        await lockQuiz(db, quizId);
        const { rows } = await db.query('SELECT id FROM questions WHERE quiz_id = $1', [quizId]);
        const existing = new Set(rows.map((r) => r.id));
        const valid =
          clean.length === existing.size && new Set(clean).size === clean.length && clean.every((x) => existing.has(x));
        if (!valid) throw new ValidationError('The question list changed in the meantime - reload and try again.');
        await db.query(
          `UPDATE questions q SET sort_order = o.ord
             FROM unnest($1::int[]) WITH ORDINALITY AS o(id, ord)
            WHERE q.id = o.id`,
          [clean],
        );
        await touchQuiz(db, quizId);
      });
    },

    // ---- Images ---------------------------------------------------------------

    async saveImage(buffer) {
      if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new ValidationError('No image received.');
      if (buffer.length > maxUploadBytes) throw new AppError(`The image is larger than ${maxUploadMb} MB.`, 413);
      const mimeType = detectImageType(buffer);
      if (!mimeType) throw new ValidationError('Only PNG, JPEG, GIF and WebP images are allowed.');
      const id = await insertImage(pool, buffer, mimeType);
      return { id, url: imageUrl(id), mimeType, size: buffer.length };
    },

    async getImage(id) {
      const { rows } = await pool.query('SELECT mime_type, data FROM images WHERE id = $1', [id]);
      return rows[0] ?? null;
    },

    /** Deletes uploads that no question uses (older than a day, so fresh uploads in an open editor survive). */
    async deleteOrphanImages() {
      const { rowCount } = await pool.query(`
        DELETE FROM images i
         WHERE i.created_at < now() - interval '1 day'
           AND NOT EXISTS (SELECT 1 FROM questions q WHERE q.image_id = i.id)`);
      return rowCount;
    },

    // ---- Import / export --------------------------------------------------------

    /** Quiz as a self-contained JSON document (images embedded as data URIs). */
    async exportQuiz(id) {
      const quiz = await store.getQuiz(id);
      if (!quiz) throw new NotFoundError('Quiz not found.');
      const imageIds = [...new Set(quiz.questions.map((q) => q.imageId).filter(Boolean))];
      const images = new Map();
      if (imageIds.length) {
        const { rows } = await pool.query('SELECT id, mime_type, data FROM images WHERE id = ANY($1::uuid[])', [imageIds]);
        for (const r of rows) images.set(r.id, `data:${r.mime_type};base64,${r.data.toString('base64')}`);
      }
      return {
        format: 'christmas-quiz',
        version: 1,
        exportedAt: new Date().toISOString(),
        quiz: {
          title: quiz.title,
          description: quiz.description,
          questions: quiz.questions.map((q) => {
            const out = { type: q.type, text: q.text };
            if (q.type !== 'feud') out.points = q.points;
            if (q.type === 'open') out.answer = q.answer;
            if (q.type === 'multiple_choice') out.options = q.options.map((o) => ({ text: o.text, correct: o.isCorrect }));
            if (q.type === 'feud') out.answers = q.options.map((o) => ({ text: o.text, points: o.points }));
            if (q.imageId && images.has(q.imageId)) out.image = images.get(q.imageId);
            return out;
          }),
        },
      };
    },

    /** Imports a quiz JSON document (see README) as a new quiz. Returns the new quiz id. */
    async importQuiz(data) {
      const src = data && typeof data === 'object' && data.quiz && typeof data.quiz === 'object' ? data.quiz : data;
      if (!src || typeof src !== 'object' || Array.isArray(src)) throw new ValidationError('This is not a quiz file.');
      const meta = cleanQuizMeta(src);
      if (!Array.isArray(src.questions)) throw new ValidationError('The quiz file has no "questions" list.');
      if (src.questions.length > LIMITS.questionsPerQuiz) {
        throw new ValidationError(`A quiz can have at most ${LIMITS.questionsPerQuiz} questions.`);
      }
      // Validate everything before writing anything.
      const prepared = src.questions.map((raw, i) => {
        try {
          const question = normalizeQuestion({ ...(raw && typeof raw === 'object' ? raw : {}), imageId: null });
          const image = raw?.image ? decodeDataUri(raw.image, i + 1) : null;
          return { question, image };
        } catch (err) {
          if (err instanceof ValidationError && !err.message.startsWith('Question ')) {
            throw new ValidationError(`Question ${i + 1}: ${err.message}`);
          }
          throw err;
        }
      });
      return withTransaction(pool, async (db) => {
        const { rows } = await db.query('INSERT INTO quizzes (title, description) VALUES ($1, $2) RETURNING id', [
          meta.title,
          meta.description,
        ]);
        const quizId = rows[0].id;
        for (let i = 0; i < prepared.length; i++) {
          const { question, image } = prepared[i];
          const imageId = image ? await insertImage(db, image.buffer, image.mimeType) : null;
          await insertQuestion(db, quizId, { ...question, imageId }, i);
        }
        return quizId;
      });
    },
  };

  return store;
}
