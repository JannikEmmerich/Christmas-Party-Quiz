// Persistence of games, teams, score events and per-question round state.
// Every function takes an optional `db` (a transaction client) as last argument.

import { withTransaction } from './db.js';
import { AppError } from './validate.js';

function mapGame(r) {
  return {
    id: r.id,
    quizId: r.quiz_id,
    quizTitle: r.quiz_title,
    code: r.code,
    status: r.status,
    screen: r.screen,
    currentQuestionId: r.current_question_id,
    settings: r.settings ?? {},
    createdAt: r.created_at,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
  };
}

/** Turns unique-constraint violations into friendly messages. */
function mapUniqueViolation(err) {
  if (err?.code === '23505') {
    if (err.constraint === 'teams_game_name_uq') return new AppError('That team name is already taken.', 409);
    if (err.constraint === 'teams_game_color_uq') return new AppError('That color is already taken - pick another one.', 409);
  }
  return err;
}

export function createGameStore(pool) {
  const store = {
    /** Runs fn(db) in a transaction (used to write a score event and round state atomically). */
    tx(fn) {
      return withTransaction(pool, fn);
    },

    async getLatestGame(db = pool) {
      const { rows } = await db.query('SELECT * FROM games ORDER BY id DESC LIMIT 1');
      return rows[0] ? mapGame(rows[0]) : null;
    },

    /**
     * Ends any active game and creates a new one, atomically. Old games are never
     * deleted (they stay in the history). Returns the new game.
     */
    async createGame({ quizId, quizTitle, code, settings }) {
      return withTransaction(pool, async (db) => {
        await db.query(
          `UPDATE games SET status = 'finished', screen = 'podium', finished_at = now()
            WHERE status <> 'finished'`,
        );
        const { rows } = await db.query(
          'INSERT INTO games (quiz_id, quiz_title, code, settings) VALUES ($1, $2, $3, $4) RETURNING *',
          [quizId, quizTitle, code, settings],
        );
        return mapGame(rows[0]);
      });
    },

    /** Partial update: only the given fields are written. */
    async updateGame(id, patch, db = pool) {
      const columns = {
        status: 'status',
        screen: 'screen',
        currentQuestionId: 'current_question_id',
        settings: 'settings',
        quizTitle: 'quiz_title',
        startedAt: 'started_at',
        finishedAt: 'finished_at',
      };
      const sets = [];
      const params = [id];
      for (const [key, column] of Object.entries(columns)) {
        if (patch[key] === undefined) continue;
        params.push(patch[key]);
        sets.push(`${column} = $${params.length}`);
      }
      if (!sets.length) return;
      await db.query(`UPDATE games SET ${sets.join(', ')} WHERE id = $1`, params);
    },

    /** Game history with the final ranking of each game. */
    async listGames(limit = 50) {
      const { rows } = await pool.query(
        `SELECT g.id, g.quiz_title, g.code, g.status, g.created_at, g.started_at, g.finished_at,
                coalesce(
                  json_agg(json_build_object('name', t.name, 'color', t.color, 'score', t.score)
                           ORDER BY t.score DESC, t.id) FILTER (WHERE t.id IS NOT NULL),
                  '[]'::json) AS teams
           FROM games g
           LEFT JOIN LATERAL (
                SELECT t.id, t.name, t.color, coalesce(sum(se.amount), 0) AS score
                  FROM teams t
                  LEFT JOIN score_events se ON se.team_id = t.id
                 WHERE t.game_id = g.id AND t.kicked_at IS NULL
                 GROUP BY t.id
           ) t ON true
          GROUP BY g.id
          ORDER BY g.id DESC
          LIMIT $1`,
        [limit],
      );
      return rows.map((r) => ({
        id: r.id,
        quizTitle: r.quiz_title,
        code: r.code,
        status: r.status,
        createdAt: r.created_at,
        startedAt: r.started_at,
        finishedAt: r.finished_at,
        teams: r.teams,
      }));
    },

    // ---- Teams ------------------------------------------------------------------

    /** Teams still in the game, with their score computed from the score events. */
    async getTeams(gameId) {
      // tokenHashes: the team's first phone plus every phone allowed to rejoin it.
      const { rows } = await pool.query(
        `SELECT t.id, t.name, t.color,
                coalesce((SELECT sum(se.amount) FROM score_events se WHERE se.team_id = t.id), 0) AS score,
                array_prepend(t.token_hash,
                  coalesce((SELECT array_agg(tt.token_hash) FROM team_tokens tt WHERE tt.team_id = t.id), '{}')) AS token_hashes
           FROM teams t
          WHERE t.game_id = $1 AND t.kicked_at IS NULL
          ORDER BY t.id`,
        [gameId],
      );
      return rows.map((r) => ({ id: r.id, name: r.name, color: r.color, tokenHashes: r.token_hashes, score: r.score }));
    },

    /** Another device for a team (approved rejoin request). */
    async addTeamToken(teamId, tokenHash) {
      await pool.query('INSERT INTO team_tokens (token_hash, team_id) VALUES ($1, $2)', [tokenHash, teamId]);
    },

    async createTeam({ gameId, name, color, tokenHash }) {
      try {
        const { rows } = await pool.query(
          'INSERT INTO teams (game_id, name, color, token_hash) VALUES ($1, $2, $3, $4) RETURNING id',
          [gameId, name, color, tokenHash],
        );
        return { id: rows[0].id };
      } catch (err) {
        throw mapUniqueViolation(err);
      }
    },

    async renameTeam(id, name) {
      try {
        await pool.query('UPDATE teams SET name = $2 WHERE id = $1', [id, name]);
      } catch (err) {
        throw mapUniqueViolation(err);
      }
    },

    /** Soft delete: the team disappears from the game but stays in the database. */
    async kickTeam(id) {
      await pool.query('UPDATE teams SET kicked_at = now() WHERE id = $1 AND kicked_at IS NULL', [id]);
    },

    // ---- Scores -----------------------------------------------------------------

    async addScoreEvent({ gameId, teamId, questionId = null, amount, reason, note = '' }, db = pool) {
      const { rows } = await db.query(
        `INSERT INTO score_events (game_id, team_id, question_id, amount, reason, note)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, created_at`,
        [gameId, teamId, questionId, amount, reason, note],
      );
      return { id: rows[0].id, createdAt: rows[0].created_at };
    },

    async recentScoreEvents(gameId, limit = 20) {
      const { rows } = await pool.query(
        `SELECT se.id, se.team_id, t.name AS team_name, se.question_id, se.amount, se.reason, se.note, se.created_at
           FROM score_events se JOIN teams t ON t.id = se.team_id
          WHERE se.game_id = $1
          ORDER BY se.id DESC
          LIMIT $2`,
        [gameId, limit],
      );
      return rows.map((r) => ({
        id: r.id,
        teamId: r.team_id,
        teamName: r.team_name,
        questionId: r.question_id,
        amount: r.amount,
        reason: r.reason,
        note: r.note,
        at: r.created_at,
      }));
    },

    // ---- Round state --------------------------------------------------------------

    async getRound(gameId, questionId) {
      const { rows } = await pool.query('SELECT state FROM game_rounds WHERE game_id = $1 AND question_id = $2', [
        gameId,
        questionId,
      ]);
      return rows[0]?.state ?? null;
    },

    async saveRound(gameId, questionId, state, db = pool) {
      await db.query(
        `INSERT INTO game_rounds (game_id, question_id, state) VALUES ($1, $2, $3)
         ON CONFLICT (game_id, question_id) DO UPDATE SET state = EXCLUDED.state, updated_at = now()`,
        [gameId, questionId, state],
      );
    },
  };
  return store;
}
