// GameService - the live game.
//
// The active game lives in memory (this.game) so buzzes are handled instantly.
// What must survive a restart is written to Postgres *before* memory changes:
// current question, screen, settings, answer reveals, the Family Feud board and
// every score change (score_events). Volatile buzzer state - who buzzed first,
// which teams are locked out - is memory only; after a restart the buzzers are
// simply locked until the admin opens them again.
//
// Concurrency rules:
//  * buzz() is completely synchronous. Node.js runs one event handler at a time,
//    so "is anybody first already? -> no -> you are first" can never interleave
//    with another buzz: two near-simultaneous buzzes can never both win (and in
//    queue mode, the order of the line is exactly the order the buzzes arrived).
//  * Admin commands and team joins run through exclusive() (a promise queue), so
//    a double-click or two admin devices cannot e.g. award points twice.
//
// Whenever something visible changes, the service emits 'changed' (with an
// optional effect like { type: 'buzz', teamId }); src/sockets.js broadcasts the
// new state to the projector, the phones and the admin.

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import { AppError, cleanId, cleanInt, cleanTeamName, cleanText } from './validate.js';

/** Team colors (unique within a game), picked to be distinguishable on a projector. */
export const TEAM_COLORS = Object.freeze([
  { hex: '#e53935', name: 'Red' },
  { hex: '#2e9d4f', name: 'Green' },
  { hex: '#f9c80e', name: 'Gold' },
  { hex: '#1e88e5', name: 'Blue' },
  { hex: '#8e44ad', name: 'Purple' },
  { hex: '#f57c00', name: 'Orange' },
  { hex: '#f06292', name: 'Pink' },
  { hex: '#4dd0e1', name: 'Ice blue' },
  { hex: '#b6d531', name: 'Lime' },
  { hex: '#8d6e63', name: 'Gingerbread' },
  { hex: '#f5f5f5', name: 'Snow white' },
  { hex: '#00897b', name: 'Pine' },
]);

export const DEFAULT_SETTINGS = Object.freeze({
  maxTeams: 8,
  hideQuestion: false, // a new question starts hidden on the projector; the host shows it (Q)
  hideOptions: false, // multiple choice: the choices stay hidden until the host shows them (Q)
  autoOpen: false, // open the buzzers as soon as the question (and its choices) is on screen
  buzzQueue: false, // several teams can buzz; they answer one after another, in buzz order
  autoReopen: true, // reopen the buzzers after a wrong answer (Family Feud: after every answer)
  wrongPenalty: false, // deduct points for wrong answers
  penaltyPoints: 5,
  feudOncePerTeam: false, // Family Feud: each team may give only one answer per question
  revealOnCorrect: true, // show the answer on the projector when an answer is marked correct
  sound: true, // projector sound effects
});

// Game codes: consonants only -> no accidental words, no 0/O or 1/I confusion.
// 20^5 = 3.2 million codes; wrong guesses are rate limited per IP (see sockets.js).
const CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ';
const CODE_LENGTH = 5;
const OPTION_LABELS = 'ABCDEFGH';
const ADMIN_SCREENS = ['lobby', 'question', 'scoreboard'];
// Revealing an answer always puts the question (and its choices) on screen too.
const SHOW_ALL = Object.freeze({ questionShown: true, optionsShown: true });
const SCORE_LOG_SIZE = 20;
const MAX_REJOIN_REQUESTS = 10; // open requests at the same time (keeps pranksters from flooding the admin)
// After a restart, a finished game keeps showing its podium for this long.
const KEEP_FINISHED_GAME_MS = 12 * 3600_000;

export function generateGameCode() {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return code;
}

export function normalizeCode(code) {
  return String(code ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 8);
}

/** Validates (partial) settings on top of `base`. */
export function normalizeSettings(input, base = DEFAULT_SETTINGS) {
  const src = input && typeof input === 'object' ? input : {};
  const pick = (key) => (src[key] === undefined ? base[key] : src[key]);
  return {
    maxTeams: cleanInt(pick('maxTeams'), { field: 'Maximum teams', min: 1, max: TEAM_COLORS.length }),
    hideQuestion: Boolean(pick('hideQuestion')),
    hideOptions: Boolean(pick('hideOptions')),
    autoOpen: Boolean(pick('autoOpen')),
    buzzQueue: Boolean(pick('buzzQueue')),
    autoReopen: Boolean(pick('autoReopen')),
    wrongPenalty: Boolean(pick('wrongPenalty')),
    penaltyPoints: cleanInt(pick('penaltyPoints'), { field: 'Penalty points', min: 0, max: 1000 }),
    feudOncePerTeam: Boolean(pick('feudOncePerTeam')),
    revealOnCorrect: Boolean(pick('revealOnCorrect')),
    sound: Boolean(pick('sound')),
  };
}

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');
const optionalTeamId = (v) => (v === undefined || v === null || v === '' ? null : cleanId(v, 'team'));

export class GameService extends EventEmitter {
  constructor({ quizStore, gameStore, config, log }) {
    super();
    this.quizStore = quizStore;
    this.gameStore = gameStore;
    this.config = config;
    this.log = log;
    /** The live game or null - see _load() for its shape. */
    this.game = null;
    this._queue = Promise.resolve();
    /** Open "rejoin as an existing team" requests (memory only): id -> { id, socketId, teamId, at } */
    this.rejoinRequests = new Map();
    this._rejoinSeq = 0;
  }

  /** Runs fn after all previously queued admin commands / joins have finished. */
  exclusive(fn) {
    const run = this._queue.then(() => fn());
    this._queue = run.catch(() => {});
    return run;
  }

  /** Re-sends the current state to everybody (e.g. after a failed command). */
  broadcast() {
    this._changed(null);
  }

  _changed(fx) {
    this.emit('changed', fx ?? null);
  }

  /** Something only the admin sees changed (rejoin requests). */
  _adminChanged() {
    this.emit('adminChanged');
  }

  // ===========================================================================
  // Loading
  // ===========================================================================

  /** On startup: resume the last game (mid-game restarts continue where they stopped). */
  async init() {
    const row = await this.gameStore.getLatestGame();
    if (!row) return;
    if (row.status === 'finished' && (!row.finishedAt || Date.now() - row.finishedAt.getTime() > KEEP_FINISHED_GAME_MS)) {
      return;
    }
    await this._load(row);
    const index = this._currentIndex();
    this.log.info(
      `Resumed game ${row.code} (${row.status}${index >= 0 ? `, question ${index + 1}` : ''}, ${this.game.teams.size} teams)`,
    );
  }

  async _load(row) {
    const [quiz, teams, scoreLog] = await Promise.all([
      row.quizId ? this.quizStore.getQuiz(row.quizId) : null,
      this.gameStore.getTeams(row.id),
      this.gameStore.recentScoreEvents(row.id, SCORE_LOG_SIZE),
    ]);
    let settings;
    try {
      settings = normalizeSettings(row.settings);
    } catch {
      settings = { ...DEFAULT_SETTINGS };
    }
    const g = {
      id: row.id,
      code: row.code,
      status: row.status, // 'lobby' | 'running' | 'finished'
      screen: row.screen, // 'lobby' | 'question' | 'scoreboard' | 'podium'
      quizId: row.quizId,
      quizTitle: row.quizTitle,
      settings,
      questions: quiz?.questions ?? [], // full questions incl. answers (never sent to players)
      currentQuestionId: row.currentQuestionId,
      teams: new Map(), // teamId -> { id, name, color, score, sockets: Set<socketId> }
      tokens: new Map(), // sha256(reconnect token) -> teamId
      round: null, // state of the current question, see _makeRound()
      scoreLog,
    };
    for (const t of teams) {
      g.teams.set(t.id, { id: t.id, name: t.name, color: t.color, score: t.score, sockets: new Set() });
      for (const hash of t.tokenHashes) g.tokens.set(hash, t.id);
    }
    const q = g.questions.find((x) => x.id === g.currentQuestionId);
    if (q) g.round = this._makeRound(q, await this.gameStore.getRound(g.id, q.id), settings);
    else g.currentQuestionId = null;
    this.game = g;
  }

  /**
   * Round = state of the question on screen. `saved` is the persisted part from
   * game_rounds (revealed, visibility, Feud board); the buzzer part always starts
   * locked. A question that was never saved starts as the settings say
   * (hidden question / hidden choices).
   */
  _makeRound(q, saved, settings) {
    const s = saved && typeof saved === 'object' ? saved : {};
    const isMc = q.type === 'multiple_choice';
    const round = {
      questionId: q.id,
      type: q.type,
      revealed: Boolean(s.revealed), // multiple choice / open: answer shown on the projector
      questionShown: typeof s.questionShown === 'boolean' ? s.questionShown : !settings.hideQuestion,
      // Only multiple choice can hide its choices; for the other types this is always true.
      optionsShown: !isMc || (typeof s.optionsShown === 'boolean' ? s.optionsShown : !settings.hideOptions),
      feud: null,
      buzzer: {
        open: false,
        openedAt: 0, // performance.now() when opened - used for the reaction time
        // The team whose turn it is: { teamId, ms, first, points? } - ms = reaction time,
        // first = it buzzed first, points once judged correct.
        winner: null,
        judged: null, // null | 'correct'
        // The teams that buzzed after the winner, in buzz order: [{ teamId, ms, first }].
        //  - Queue mode ("several teams can buzz"): they answer next, one after another.
        //  - Single buzzer: they don't get a turn; they only see they were 2nd, 3rd...
        queue: [],
        buzzes: 0, // buzzes since the buzzers opened (to tell the first one)
        lockedOut: new Set(), // teams that may not buzz again for this question
      },
    };
    if (q.type === 'feud') {
      // board: position -> { teamId, points }. teamId = the team that found the
      // answer and got its points; teamId null = only shown (no points).
      const board = {};
      const savedBoard = s.feud?.board;
      if (savedBoard && typeof savedBoard === 'object') {
        for (const [pos, entry] of Object.entries(savedBoard)) {
          const p = Number(pos);
          if (!Number.isInteger(p) || p < 0 || p >= q.options.length || !entry) continue;
          board[p] = Number.isInteger(entry.teamId)
            ? { teamId: entry.teamId, points: Number(entry.points) || 0 }
            : { teamId: null, points: 0 };
        }
      }
      round.feud = { board };
    }
    return round;
  }

  /** The persisted part of a round with `patch` applied (pure). */
  _roundState(round, patch = {}) {
    const state = {
      revealed: patch.revealed ?? round.revealed,
      questionShown: patch.questionShown ?? round.questionShown,
      optionsShown: patch.optionsShown ?? round.optionsShown,
    };
    if (round.feud) state.feud = { board: patch.board ?? round.feud.board };
    return state;
  }

  /**
   * Persists a round change (and optionally a score event, in the same
   * transaction), then applies both to memory. Callers emit 'changed'.
   */
  async _saveRound(patch, score = null) {
    const g = this.game;
    const round = g.round;
    const state = this._roundState(round, patch);
    let event = null;
    await this.gameStore.tx(async (db) => {
      if (score) event = await this.gameStore.addScoreEvent({ gameId: g.id, ...score }, db);
      await this.gameStore.saveRound(g.id, round.questionId, state, db);
    });
    round.revealed = state.revealed;
    round.questionShown = state.questionShown;
    round.optionsShown = state.optionsShown;
    if (round.feud) round.feud.board = state.feud.board;
    if (score) this._applyScore(event, score);
  }

  /** Persists a score change, then applies it to memory. */
  async _addScore(score) {
    const event = await this.gameStore.addScoreEvent({ gameId: this.game.id, ...score });
    this._applyScore(event, score);
  }

  _applyScore(event, { teamId, amount, reason, questionId = null, note = '' }) {
    const g = this.game;
    const team = g.teams.get(teamId);
    if (team) team.score += amount;
    g.scoreLog.unshift({ id: event.id, teamId, teamName: team?.name ?? '?', questionId, amount, reason, note, at: event.createdAt });
    g.scoreLog.length = Math.min(g.scoreLog.length, SCORE_LOG_SIZE);
  }

  // ===========================================================================
  // Helpers
  // ===========================================================================

  _requireGame() {
    if (!this.game) throw new AppError('No game yet - start a new game first.');
    return this.game;
  }

  _requireActive() {
    const g = this._requireGame();
    if (g.status === 'finished') throw new AppError('This game has ended. Start a new game.');
    return g;
  }

  _requireRound() {
    const g = this._requireActive();
    const q = this._currentQuestion();
    if (!q || !g.round) throw new AppError('No question is on screen right now.');
    return { g, q, round: g.round };
  }

  _requireFeud() {
    const r = this._requireRound();
    if (r.q.type !== 'feud') throw new AppError('The current question is not a Family Feud question.');
    return r;
  }

  _requireTeam(teamId) {
    const team = this.game?.teams.get(cleanId(teamId, 'team'));
    if (!team) throw new AppError('Team not found.');
    return team;
  }

  _currentQuestion() {
    const g = this.game;
    if (!g || g.currentQuestionId == null) return null;
    return g.questions.find((q) => q.id === g.currentQuestionId) ?? null;
  }

  _currentIndex() {
    const g = this.game;
    return g && g.currentQuestionId != null ? g.questions.findIndex((q) => q.id === g.currentQuestionId) : -1;
  }

  /** Nothing left to answer: the answer is revealed, or every Feud answer is on the board. */
  _roundOver(q, round) {
    if (q.type === 'feud') return q.options.every((_, i) => round.feud.board[i]);
    return round.revealed;
  }

  _openBuzzer(b) {
    b.open = true;
    b.openedAt = performance.now();
    b.winner = null;
    b.judged = null;
    b.queue = [];
    b.buzzes = 0;
  }

  /** Nobody may buzz any more (answer revealed / round over): locks and empties the line. */
  _stopBuzzing(b) {
    b.open = false;
    b.queue = [];
  }

  /** Somebody is answering or waiting for their turn. */
  _inLine(b) {
    return Boolean((b.winner && !b.judged) || b.queue.length);
  }

  /**
   * Queue mode: `teamId` has given its answer (wrong, or a Family Feud answer).
   * It leaves the line and the next team in line answers. The buzzers normally
   * stay open the whole time; if the host locked them and nobody is waiting any
   * more, "auto reopen" opens them again.
   */
  _nextInLine(round, teamId) {
    const g = this.game;
    const b = round.buzzer;
    b.queue = b.queue.filter((e) => e.teamId !== teamId);
    if (b.winner?.teamId === teamId) {
      b.winner = b.queue.shift() ?? null;
      b.judged = null;
    }
    if (b.winner || b.queue.length) return;
    const someoneLeft = [...g.teams.keys()].some((id) => !b.lockedOut.has(id));
    if (!someoneLeft) b.open = false;
    else if (!b.open && g.settings.autoReopen) this._openBuzzer(b);
  }

  /** Setting "open buzzers automatically": opens them once the question and its choices are on screen. */
  _autoOpen(q, round) {
    const b = round.buzzer;
    if (!this.game.settings.autoOpen || b.open || b.winner) return;
    if (!round.questionShown || !round.optionsShown || this._roundOver(q, round)) return;
    this._openBuzzer(b);
  }

  /** Setting "auto reopen": after an answer, reopen for every team that may still answer. */
  _autoReopen(q, round) {
    const g = this.game;
    const b = round.buzzer;
    const someoneLeft = [...g.teams.keys()].some((id) => !b.lockedOut.has(id));
    if (g.settings.autoReopen && someoneLeft && !this._roundOver(q, round)) this._openBuzzer(b);
  }

  // ===========================================================================
  // Game lifecycle (admin)
  // ===========================================================================

  async startGame({ quizId, settings }) {
    const quiz = await this.quizStore.getQuiz(cleanId(quizId, 'quiz'));
    if (!quiz) throw new AppError('Quiz not found.', 404);
    if (!quiz.questions.length) throw new AppError('This quiz has no questions yet.');
    const clean = normalizeSettings(settings);
    const previous = this.game;
    const row = await this.gameStore.createGame({
      quizId: quiz.id,
      quizTitle: quiz.title,
      code: generateGameCode(),
      settings: clean,
    });
    await this._load(row);
    this._dropRejoinRequests();
    if (previous && previous.id !== row.id) this.emit('gameReplaced', { oldGameId: previous.id });
    this.log.info(`New game ${row.code} started with quiz "${quiz.title}"`);
    this._changed({ type: 'newgame' });
    return { gameId: row.id, code: row.code };
  }

  async endGame() {
    const g = this._requireActive();
    await this.gameStore.updateGame(g.id, { status: 'finished', screen: 'podium', finishedAt: new Date() });
    g.status = 'finished';
    g.screen = 'podium';
    if (g.round) this._stopBuzzing(g.round.buzzer);
    this._dropRejoinRequests();
    this.log.info(`Game ${g.code} finished`);
    this._changed({ type: 'fanfare' });
  }

  async updateSettings(input) {
    const g = this._requireGame();
    const settings = normalizeSettings(input, g.settings);
    await this.gameStore.updateGame(g.id, { settings });
    const b = g.round?.buzzer;
    if (b && g.settings.buzzQueue && !settings.buzzQueue) {
      // Back to a single buzzer: the line is gone, the team on turn keeps answering.
      b.queue = [];
      if (b.winner) b.open = false;
    }
    g.settings = settings;
    this._changed(null);
  }

  /** Called after the admin edited a quiz: refresh questions of the running game. */
  quizChanged(quizId) {
    if (!this.game || this.game.quizId !== quizId) return Promise.resolve();
    return this.exclusive(async () => {
      const g = this.game;
      if (!g || g.quizId !== quizId) return;
      const quiz = await this.quizStore.getQuiz(quizId);
      if (!quiz) return;
      if (quiz.title !== g.quizTitle) {
        await this.gameStore.updateGame(g.id, { quizTitle: quiz.title });
        g.quizTitle = quiz.title;
      }
      g.questions = quiz.questions;
      const q = this._currentQuestion();
      if (!q) {
        g.currentQuestionId = null; // the current question was deleted
        g.round = null;
      } else if (g.round && g.round.type !== q.type) {
        g.round = this._makeRound(q, null, g.settings); // question type changed - start the round fresh
      } else if (g.round?.feud) {
        for (const pos of Object.keys(g.round.feud.board)) {
          if (Number(pos) >= q.options.length) delete g.round.feud.board[pos];
        }
      }
      this._changed(null);
    });
  }

  // ===========================================================================
  // Navigation & screens (admin)
  // ===========================================================================

  async goTo(index) {
    const g = this._requireActive();
    if (!g.questions.length) throw new AppError('This quiz has no questions.');
    const i = cleanInt(index, { field: 'Question number', min: 0, max: g.questions.length - 1 });
    const q = g.questions[i];
    const saved = await this.gameStore.getRound(g.id, q.id);
    const patch = { currentQuestionId: q.id, screen: 'question' };
    if (g.status === 'lobby') {
      patch.status = 'running';
      patch.startedAt = new Date();
    }
    await this.gameStore.updateGame(g.id, patch);
    g.status = 'running';
    g.currentQuestionId = q.id;
    g.screen = 'question';
    g.round = this._makeRound(q, saved, g.settings);
    this._autoOpen(q, g.round);
    this._changed({ type: 'question' });
  }

  next() {
    const g = this._requireActive();
    const index = this._currentIndex();
    if (index + 1 >= g.questions.length) {
      throw new AppError('That was the last question - show the scoreboard or end the game.');
    }
    return this.goTo(index + 1);
  }

  prev() {
    this._requireActive();
    const index = this._currentIndex();
    if (index <= 0) throw new AppError('This is already the first question.');
    return this.goTo(index - 1);
  }

  async setScreen(screen) {
    const g = this._requireActive();
    if (!ADMIN_SCREENS.includes(screen)) throw new AppError('Unknown screen.');
    // "Question" from the lobby starts the quiz with the first question.
    if (screen === 'question' && !this._currentQuestion()) return this.next();
    if (g.screen === screen) return;
    await this.gameStore.updateGame(g.id, { screen });
    g.screen = screen;
    this._changed(screen === 'scoreboard' ? { type: 'scoreboard' } : null);
  }

  /**
   * Shows or hides the question text and the multiple-choice options on the
   * projector (settings "hide question" / "hide answer options"). Showing the options
   * also shows the question. Once everything is visible, "open buzzers
   * automatically" kicks in.
   */
  async setVisibility({ question, options }) {
    const { q, round } = this._requireRound();
    const patch = {};
    if (question !== undefined) patch.questionShown = Boolean(question);
    if (options !== undefined && q.type === 'multiple_choice') {
      patch.optionsShown = Boolean(options);
      if (options) patch.questionShown = true;
    }
    if (Object.keys(patch).every((key) => round[key] === patch[key])) return;
    await this._saveRound(patch);
    const showing = patch.questionShown === true || patch.optionsShown === true;
    if (showing) this._autoOpen(q, round);
    this._changed(showing ? { type: patch.optionsShown ? 'options' : 'question' } : null);
  }

  /** Reveal (or hide again) the answer of the current question. */
  async revealAnswer(show = true) {
    const { q, round } = this._requireRound();
    if (q.type === 'feud') {
      if (show) return this.feudRevealAll();
      // Hiding a Feud board again only hides the answers nobody found.
      const board = Object.fromEntries(Object.entries(round.feud.board).filter(([, e]) => e.teamId));
      await this._saveRound({ board });
      this._changed(null);
      return;
    }
    if (round.revealed === show) return;
    await this._saveRound(show ? { revealed: true, ...SHOW_ALL } : { revealed: false });
    if (show) this._stopBuzzing(round.buzzer); // nobody buzzes once the answer is out
    this._changed(show ? { type: 'reveal' } : null);
  }

  // ===========================================================================
  // Buzzers
  // ===========================================================================

  openBuzzers() {
    const { g, round } = this._requireRound();
    const b = round.buzzer;
    if (g.settings.buzzQueue && this._inLine(b)) {
      // Queue mode with teams in line: keep the line, let more teams get in.
      if (!b.open) {
        b.open = true;
        b.openedAt = performance.now();
      }
    } else {
      this._openBuzzer(b);
    }
    this._changed({ type: 'open' });
  }

  lockBuzzers() {
    const { round } = this._requireRound();
    round.buzzer.open = false;
    this._changed(null);
  }

  /** Clears who buzzed, the line and all lock-outs, then re-arms the buzzers for everybody. */
  resetBuzzers() {
    const { round } = this._requireRound();
    round.buzzer.lockedOut.clear();
    this._openBuzzer(round.buzzer);
    this._changed({ type: 'open' });
  }

  /**
   * A team pressed its buzzer. SYNCHRONOUS ON PURPOSE - see the header comment:
   * the check and the assignment of the winner happen without any await in
   * between, so exactly one team can win, and buzzes while locked are ignored.
   *  - Single buzzer: the first team answers and the buzzers lock. Teams that
   *    press while it answers are still recorded in order (b.queue), so their
   *    phones show "you buzzed 2nd" - but they don't get a turn.
   *  - Queue mode (setting "several teams can buzz"): the buzzers stay open;
   *    later teams get in line behind the team that's answering.
   * A team can be in the list only once at a time.
   * Returns the team's place (1 = its turn now).
   */
  buzz(teamId) {
    const g = this.game;
    if (!g || g.status !== 'running' || !g.round) return { ok: false, reason: 'closed' };
    if (!g.teams.has(teamId)) return { ok: false, reason: 'unknown-team' };
    const b = g.round.buzzer;
    if (b.lockedOut.has(teamId)) return { ok: false, reason: 'locked-out' };
    const queueMode = g.settings.buzzQueue;
    const answering = Boolean(b.winner && !b.judged);
    if ((answering && b.winner.teamId === teamId) || b.queue.some((e) => e.teamId === teamId)) {
      return { ok: false, reason: 'in-line' };
    }
    // Single buzzer: locked because somebody buzzed first -> record as "also buzzed".
    const late = answering && !queueMode;
    if (!b.open && !late) return { ok: false, reason: 'closed' };

    const entry = { teamId, ms: Math.round(performance.now() - b.openedAt), first: b.buzzes === 0 };
    b.buzzes++;
    if (answering) {
      b.queue.push(entry);
    } else {
      b.winner = entry;
      b.judged = null;
      if (!queueMode) b.open = false; // every other buzzer is locked from this moment on
    }
    const position = answering ? b.queue.length + 1 : 1;
    this._changed({ type: 'buzz', teamId, position });
    return { ok: true, first: position === 1, position };
  }

  // ===========================================================================
  // Judging & scores (admin)
  // ===========================================================================

  /**
   * Multiple choice / open: marks the team that buzzed (or the given team)
   * correct - points, buzzers locked, answer shown (setting).
   * (Family Feud answers are judged by clicking the answer: feudAnswer().)
   */
  async judgeCorrect(teamId) {
    const { g, q, round } = this._requireRound();
    if (q.type === 'feud') {
      throw new AppError('Family Feud: click the answer the team gave on the board (or press its number 1–8).');
    }
    const b = round.buzzer;
    const tid = optionalTeamId(teamId) ?? b.winner?.teamId;
    if (!tid) throw new AppError('Nobody has buzzed yet.');
    const team = this._requireTeam(tid);
    if (b.judged === 'correct' && b.winner?.teamId === tid) throw new AppError(`${team.name} is already marked correct.`);

    b.open = false; // no buzzing while we save
    const score = q.points ? { teamId: tid, amount: q.points, reason: 'correct', questionId: q.id } : null;
    if (g.settings.revealOnCorrect && !round.revealed) await this._saveRound({ revealed: true, ...SHOW_ALL }, score);
    else if (score) await this._addScore(score);

    b.winner = { teamId: tid, ms: b.winner?.teamId === tid ? b.winner.ms : null, points: q.points };
    b.judged = 'correct';
    this._stopBuzzing(b); // question answered - the rest of the line doesn't get a turn
    this._changed({ type: 'correct', teamId: tid, points: q.points });
  }

  /**
   * Marks the team that buzzed (or the given team) wrong: optional penalty,
   * then the buzzers reopen if "auto reopen" is on - or, in queue mode, the
   * next team in line answers.
   *  - Multiple choice / open: the team is locked out for this question.
   *  - Family Feud: everybody may buzz again, the same team included
   *    (unless "one answer per team" is on). In queue mode it gets back in line
   *    at the end by buzzing again.
   */
  async judgeWrong(teamId) {
    const { g, q, round } = this._requireRound();
    const b = round.buzzer;
    const tid = optionalTeamId(teamId) ?? b.winner?.teamId;
    if (!tid) throw new AppError('Nobody has buzzed yet.');
    const team = this._requireTeam(tid);
    if (b.lockedOut.has(tid)) throw new AppError(`${team.name} is already locked out for this question.`);

    // Single buzzer: nobody buzzes while we save. (In queue mode teams may keep
    // getting in line meanwhile - that doesn't change whose turn it is.)
    if (!g.settings.buzzQueue) b.open = false;
    const penalty = g.settings.wrongPenalty ? g.settings.penaltyPoints : 0;
    if (penalty) await this._addScore({ teamId: tid, amount: -penalty, reason: 'wrong', questionId: q.id });

    if (q.type !== 'feud' || g.settings.feudOncePerTeam) b.lockedOut.add(tid);
    if (g.settings.buzzQueue) {
      this._nextInLine(round, tid);
    } else {
      if (b.winner?.teamId === tid) {
        b.winner = null;
        b.judged = null;
        b.queue = []; // single buzzer: the next round of buzzing starts fresh
      } else {
        b.queue = b.queue.filter((e) => e.teamId !== tid);
      }
      this._autoReopen(q, round);
    }
    this._changed({ type: 'wrong', teamId: tid, points: -penalty });
  }

  async adjustScore(teamId, amount, note) {
    this._requireGame(); // also allowed after the game ended (late corrections)
    const team = this._requireTeam(teamId);
    const value = cleanInt(amount, { field: 'Points', min: -10000, max: 10000 });
    if (value === 0) throw new AppError('Points must not be 0.');
    const cleanNote = cleanText(note ?? '', { field: 'Note', max: 200 });
    await this._addScore({
      teamId: team.id,
      amount: value,
      reason: 'manual',
      questionId: this._currentQuestion()?.id ?? null,
      note: cleanNote,
    });
    this._changed({ type: 'score', teamId: team.id, points: value });
  }

  // ===========================================================================
  // Teams
  // ===========================================================================

  /** For the join form: is the code valid, which colors are still free? null = unknown code. */
  lookup(code) {
    const g = this.game;
    if (!g || g.status === 'finished' || normalizeCode(code) !== g.code) return null;
    const taken = new Set([...g.teams.values()].map((t) => t.color));
    return {
      status: g.status,
      quizTitle: g.quizTitle,
      teamCount: g.teams.size,
      maxTeams: g.settings.maxTeams,
      colors: TEAM_COLORS.map((c) => ({ ...c, taken: taken.has(c.hex) })),
      // For "rejoin your team" (names and colors are on the projector anyway).
      teams: [...g.teams.values()].map((t) => ({ id: t.id, name: t.name, color: t.color })),
    };
  }

  /** Creates a team. Returns its reconnect token (only the hash is stored). Run via exclusive(). */
  async joinTeam({ code, name, color }) {
    const g = this.game;
    if (!g || g.status === 'finished' || normalizeCode(code) !== g.code) {
      const err = new AppError('Unknown game code - check the code on the big screen.', 404);
      err.badCode = true;
      throw err;
    }
    if (g.teams.size >= g.settings.maxTeams) throw new AppError('Sorry, this game is full.');
    const teamName = cleanTeamName(name);
    const hex = String(color ?? '').toLowerCase();
    if (!TEAM_COLORS.some((c) => c.hex === hex)) throw new AppError('Please pick a team color.');
    for (const t of g.teams.values()) {
      if (t.name.toLowerCase() === teamName.toLowerCase()) throw new AppError('That team name is already taken.');
      if (t.color === hex) throw new AppError('That color is already taken - pick another one.');
    }
    const token = crypto.randomBytes(24).toString('base64url');
    const tokenHash = hashToken(token);
    const { id } = await this.gameStore.createTeam({ gameId: g.id, name: teamName, color: hex, tokenHash });
    const team = { id, name: teamName, color: hex, score: 0, sockets: new Set() };
    g.teams.set(id, team);
    g.tokens.set(tokenHash, id);
    this.log.info(`Team "${teamName}" joined game ${g.code}`);
    this._changed({ type: 'join', teamId: id });
    return { team, token, gameId: g.id };
  }

  /** Reconnect: finds the team of a token from the phone's localStorage. */
  findTeamByToken(token) {
    const g = this.game;
    if (!g || typeof token !== 'string' || token.length < 16 || token.length > 100) return null;
    const id = g.tokens.get(hashToken(token));
    return id ? (g.teams.get(id) ?? null) : null;
  }

  // ---- Rejoin: another phone plays as an existing team (the admin must allow it) ----
  //
  // A phone sends a request (code + team), the admin panel lists it, and the
  // admin allows or denies it. Allowed phones get their own reconnect token, so
  // the team's other phones keep working. Requests are memory only and vanish
  // when the requesting phone disconnects.

  /** A phone (socketId) asks to play as team `teamId`. Returns the team name. */
  requestRejoin({ code, teamId, socketId }) {
    const g = this.game;
    if (!g || g.status === 'finished' || normalizeCode(code) !== g.code) {
      const err = new AppError('Unknown game code - check the code on the big screen.', 404);
      err.badCode = true;
      throw err;
    }
    const team = g.teams.get(cleanId(teamId, 'team'));
    if (!team) throw new AppError('That team is not in the game (any more).');
    this.cancelRejoin(socketId, { quiet: true }); // one request per phone
    if (this.rejoinRequests.size >= MAX_REJOIN_REQUESTS) {
      throw new AppError('Too many open requests - please ask the quiz host.');
    }
    const id = ++this._rejoinSeq;
    this.rejoinRequests.set(id, { id, socketId, teamId: team.id, at: new Date() });
    this.log.info(`A phone asks to rejoin as team "${team.name}"`);
    this._adminChanged();
    return { teamName: team.name };
  }

  /** The phone cancelled or disconnected. */
  cancelRejoin(socketId, { quiet = false } = {}) {
    for (const [id, req] of this.rejoinRequests) {
      if (req.socketId === socketId) {
        this.rejoinRequests.delete(id);
        if (!quiet) this._adminChanged();
      }
    }
  }

  _takeRejoinRequest(requestId) {
    const req = this.rejoinRequests.get(Number(requestId));
    if (!req) throw new AppError('This request is gone - the phone may have disconnected.');
    this.rejoinRequests.delete(req.id);
    return req;
  }

  /** Admin: let the phone in. It gets a new reconnect token for the team. */
  async allowRejoin(requestId) {
    const g = this._requireActive();
    const req = this._takeRejoinRequest(requestId);
    const team = g.teams.get(req.teamId);
    if (!team) {
      this._adminChanged();
      throw new AppError('That team is not in the game any more.');
    }
    const token = crypto.randomBytes(24).toString('base64url');
    const tokenHash = hashToken(token);
    try {
      await this.gameStore.addTeamToken(team.id, tokenHash);
    } catch (err) {
      this.emit('rejoinDenied', { socketId: req.socketId });
      this._adminChanged();
      throw err;
    }
    g.tokens.set(tokenHash, team.id);
    this.log.info(`A phone rejoined as team "${team.name}"`);
    this.emit('rejoinAllowed', { socketId: req.socketId, team, token, gameId: g.id });
    this._adminChanged();
  }

  /** Admin: say no. */
  denyRejoin(requestId) {
    const req = this._takeRejoinRequest(requestId);
    this.emit('rejoinDenied', { socketId: req.socketId });
    this._adminChanged();
  }

  /** Denies all requests (or those matching `filter`), e.g. when a game ends. */
  _dropRejoinRequests(filter = () => true) {
    for (const [id, req] of this.rejoinRequests) {
      if (!filter(req)) continue;
      this.rejoinRequests.delete(id);
      this.emit('rejoinDenied', { socketId: req.socketId });
    }
  }

  attachSocket(teamId, socketId) {
    const team = this.game?.teams.get(teamId);
    if (!team) return;
    const wasOnline = team.sockets.size > 0;
    team.sockets.add(socketId);
    if (!wasOnline) this._changed(null);
  }

  detachSocket(teamId, socketId) {
    const team = this.game?.teams.get(teamId);
    if (team && team.sockets.delete(socketId) && team.sockets.size === 0) this._changed(null);
  }

  async renameTeam(teamId, name) {
    const g = this._requireGame();
    const team = this._requireTeam(teamId);
    const teamName = cleanTeamName(name);
    for (const t of g.teams.values()) {
      if (t.id !== team.id && t.name.toLowerCase() === teamName.toLowerCase()) {
        throw new AppError('That team name is already taken.');
      }
    }
    await this.gameStore.renameTeam(team.id, teamName);
    team.name = teamName;
    this._changed(null);
  }

  async kickTeam(teamId) {
    const g = this._requireGame();
    const team = this._requireTeam(teamId);
    await this.gameStore.kickTeam(team.id);
    g.teams.delete(team.id);
    for (const [hash, id] of g.tokens) if (id === team.id) g.tokens.delete(hash);
    if (g.round) {
      const b = g.round.buzzer;
      b.lockedOut.delete(team.id);
      b.queue = b.queue.filter((e) => e.teamId !== team.id);
      if (b.winner?.teamId === team.id) {
        // Queue mode: the next team in line answers. Single buzzer: nobody.
        if (g.settings.buzzQueue) {
          b.winner = b.queue.shift() ?? null;
        } else {
          b.winner = null;
          b.queue = [];
        }
        b.judged = null;
      }
    }
    this._dropRejoinRequests((req) => req.teamId === team.id);
    this.log.info(`Team "${team.name}" was removed from game ${g.code}`);
    this.emit('teamKicked', { teamId: team.id });
    this._changed(null);
  }

  // ===========================================================================
  // Family Feud (admin)
  // ===========================================================================

  // The round works like the other question types: buzzers open, a team buzzes
  // and gives ONE answer.
  //  - On the board: the host clicks that answer -> it flips, the team gets its
  //    points right away (feudAnswer).
  //  - Not on the board: the host presses Wrong (judgeWrong) -> big X.
  // Either way the buzzers reopen for everybody ("auto reopen") until all
  // answers are found or the host reveals the rest (feudRevealAll).
  // Queue mode: after every answer, right or wrong, the next team in line
  // answers; a team that has answered can buzz again to get back in line.

  _feudPosition(q, position) {
    return cleanInt(position, { field: 'Answer number', min: 0, max: q.options.length - 1 });
  }

  /** The team that buzzed (or `teamId`) named the answer at `position`: flip it, award its points. */
  async feudAnswer(position, teamId) {
    const { g, q, round } = this._requireFeud();
    const pos = this._feudPosition(q, position);
    const b = round.buzzer;
    const tid = optionalTeamId(teamId) ?? (b.judged ? null : b.winner?.teamId);
    if (!tid) throw new AppError('Nobody has buzzed - use "Show" to reveal the answer without points.');
    this._requireTeam(tid);
    if (round.feud.board[pos]) throw new AppError('That answer is already on the board.');

    const option = q.options[pos];
    const score = option.points
      ? { teamId: tid, amount: option.points, reason: 'feud', questionId: q.id, note: option.text }
      : null;
    const queueMode = g.settings.buzzQueue;
    if (!queueMode) b.open = false; // single buzzer: no buzzing while we save
    await this._saveRound({ board: { ...round.feud.board, [pos]: { teamId: tid, points: option.points } }, ...SHOW_ALL }, score);

    if (g.settings.feudOncePerTeam) b.lockedOut.add(tid);
    if (queueMode && !this._roundOver(q, round)) {
      this._nextInLine(round, tid); // next team in line, please
    } else {
      b.winner = { teamId: tid, ms: b.winner?.teamId === tid ? b.winner.ms : null, points: option.points };
      b.judged = 'correct';
      b.queue = [];
      if (queueMode) this._stopBuzzing(b); // every answer is on the board
      else this._autoReopen(q, round); // next answer, please (clears the winner when it reopens)
    }
    this._changed({ type: 'ding', position: pos, teamId: tid, points: option.points });
  }

  /** Reveals an answer without giving anybody points. */
  async feudShow(position) {
    const { q, round } = this._requireFeud();
    const pos = this._feudPosition(q, position);
    if (round.feud.board[pos]) return;
    await this._saveRound({ board: { ...round.feud.board, [pos]: { teamId: null, points: 0 } }, ...SHOW_ALL });
    if (this._roundOver(q, round)) this._stopBuzzing(round.buzzer);
    this._changed({ type: 'reveal', position: pos });
  }

  /** Hides an answer again (clicked by mistake). Points a team got for it are taken back. */
  async feudHide(position) {
    const { q, round } = this._requireFeud();
    const pos = this._feudPosition(q, position);
    const entry = round.feud.board[pos];
    if (!entry) return;
    const board = { ...round.feud.board };
    delete board[pos];
    const undo =
      entry.teamId && entry.points && this.game.teams.has(entry.teamId)
        ? { teamId: entry.teamId, amount: -entry.points, reason: 'feud', questionId: q.id, note: `Undo: ${q.options[pos].text}` }
        : null;
    await this._saveRound({ board }, undo);
    this._changed(undo ? { type: 'score', teamId: undo.teamId, points: undo.amount } : null);
  }

  /** End of the round: shows all answers nobody found (no points). */
  async feudRevealAll() {
    const { q, round } = this._requireFeud();
    const board = { ...round.feud.board };
    let count = 0;
    q.options.forEach((o, i) => {
      if (!board[i]) {
        board[i] = { teamId: null, points: 0 };
        count++;
      }
    });
    if (!count) return;
    await this._saveRound({ board, ...SHOW_ALL });
    this._stopBuzzing(round.buzzer);
    this._changed({ type: 'revealAll', count });
  }

  soundTest() {
    this._changed({ type: 'test' });
  }

  // ===========================================================================
  // State snapshots
  // ===========================================================================

  /**
   * What the projector and the phones get. Never contains unrevealed answers,
   * reconnect tokens or admin-only data.
   */
  publicState() {
    const g = this.game;
    if (!g) return { game: null };
    const q = this._currentQuestion();
    const round = q ? g.round : null;
    return {
      game: {
        id: g.id,
        code: g.code,
        status: g.status,
        screen: g.screen,
        quizTitle: g.quizTitle,
        joinUrl: `${this.config.publicBaseUrl}/join?code=${g.code}`,
        joinHost: this.config.publicHost,
        sound: g.settings.sound,
        maxTeams: g.settings.maxTeams,
        questionNumber: q ? this._currentIndex() + 1 : 0,
        questionCount: g.questions.length,
        teams: [...g.teams.values()].map((t) => ({
          id: t.id,
          name: t.name,
          color: t.color,
          score: t.score,
          online: t.sockets.size > 0,
        })),
        question: q && round ? this._publicQuestion(q, round) : null,
        buzzer: round
          ? {
              open: round.buzzer.open,
              winner: round.buzzer.winner ? { ...round.buzzer.winner } : null,
              judged: round.buzzer.judged,
              queueMode: g.settings.buzzQueue, // several teams can buzz (they get in line)
              queue: round.buzzer.queue.map((e) => ({ ...e })), // buzzed after the winner, in order
              lockedOut: [...round.buzzer.lockedOut],
            }
          : null,
      },
    };
  }

  _publicQuestion(q, round) {
    const out = {
      id: q.id,
      type: q.type,
      points: q.type === 'feud' ? null : q.points,
      revealed: this._roundOver(q, round),
      hidden: !round.questionShown,
    };
    // A hidden question doesn't leave the server at all (no text, image or board).
    if (out.hidden) return out;
    out.text = q.text;
    out.imageUrl = q.imageUrl;
    if (q.type === 'multiple_choice') {
      if (!round.optionsShown) {
        out.optionsHidden = true;
        out.optionLabels = q.options.map((o, i) => OPTION_LABELS[i]); // empty tiles A, B, C... on the projector
      } else {
        out.options = q.options.map((o, i) => {
          const option = { label: OPTION_LABELS[i], text: o.text };
          if (round.revealed) option.correct = o.isCorrect; // the correct flag only after the reveal
          return option;
        });
      }
    } else if (q.type === 'open') {
      if (round.revealed) out.answer = q.answer;
    } else {
      const board = round.feud.board;
      out.feud = {
        // Hidden slots only carry their number - text and points stay on the server.
        // 'scored' = found by teamId (who got the points), 'shown' = revealed without points.
        slots: q.options.map((o, i) => {
          const e = board[i];
          if (!e) return { number: i + 1, state: 'hidden' };
          return { number: i + 1, state: e.teamId ? 'scored' : 'shown', text: o.text, points: o.points, teamId: e.teamId };
        }),
      };
    }
    return out;
  }

  /** Public state plus everything the admin needs (answers, settings, score log...). */
  adminState() {
    const base = this.publicState();
    const g = this.game;
    if (!g) return { ...base, admin: null };
    const q = this._currentQuestion();
    const questionNumber = (id) => {
      const i = g.questions.findIndex((x) => x.id === id);
      return i >= 0 ? i + 1 : null;
    };
    return {
      ...base,
      admin: {
        quizId: g.quizId,
        settings: { ...g.settings },
        currentIndex: this._currentIndex(),
        questions: g.questions.map((x, i) => ({
          id: x.id,
          number: i + 1,
          type: x.type,
          text: x.text.length > 90 ? `${x.text.slice(0, 87)}...` : x.text,
        })),
        question: q
          ? {
              id: q.id,
              type: q.type,
              text: q.text,
              answer: q.answer,
              points: q.points,
              imageUrl: q.imageUrl,
              options: q.options.map((o) => ({ position: o.position, text: o.text, isCorrect: o.isCorrect, points: o.points })),
            }
          : null,
        scoreLog: g.scoreLog.map((e) => ({
          ...e,
          teamName: g.teams.get(e.teamId)?.name ?? e.teamName,
          questionNumber: e.questionId ? questionNumber(e.questionId) : null,
        })),
        rejoinRequests: [...this.rejoinRequests.values()]
          .filter((r) => g.teams.has(r.teamId))
          .map((r) => ({ id: r.id, teamId: r.teamId, teamName: g.teams.get(r.teamId).name, at: r.at })),
      },
    };
  }
}
