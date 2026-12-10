// Socket.IO wiring. Three namespaces, each with its own access check:
//
//   /admin    admin panel     - requires the admin session cookie
//   /display  projector       - requires the display key (or an admin cookie)
//   /team     phone buzzers   - anyone may connect, but must join with the game
//                               code or resume with a reconnect token before
//                               receiving game state or buzzing
//
// Server -> client events
//   state        (display, team)  public game state - never contains hidden answers
//   admin:state  (admin)          public state + answers, settings, score log
//   fx           (all)            one-off effect: { type: 'buzz'|'correct'|'wrong'|'ding'|'question'|... }
//   kicked       (team)           the admin removed this team
//   ended        (team)           a new game replaced the game of this team
//   rejoin:approved {token, teamId, gameId}  (team)  the admin let this phone rejoin a team
//   rejoin:denied   (team)        the admin said no (or the game ended)
//
// Client -> server events (all with acknowledgement callbacks)
//   team:lookup {code}              -> {ok, colors, teams, teamCount, maxTeams} | {ok:false, error}
//   team:join   {code, name, color} -> {ok, token, teamId, gameId}
//   team:resume {token}             -> {ok, teamId, gameId}
//   team:rejoin {code, teamId}      -> {ok, teamName}   (then wait for rejoin:approved / rejoin:denied)
//   team:rejoinCancel               -> {ok}
//   buzz                            -> {ok, first, position} | {ok:false, reason}   (position 1 = your turn;
//                                      2, 3... = buzzed after it: queue mode -> place in line,
//                                      single buzzer -> recorded only, no turn)
//   check                           -> {ok, joined}   (liveness check after screen unlock)
//   cmd {action, ...args}           -> {ok} | {ok:false, error}   (admin, see ADMIN_COMMANDS)

import proxyaddr from 'proxy-addr';
import { RateLimiter, tokenBucket } from './security.js';

const gameRoom = (gameId) => `game:${gameId}`;

/** Admin commands: action name -> handler(games, payload). Run one at a time via games.exclusive(). */
const ADMIN_COMMANDS = new Map([
  ['game.start', (g, p) => g.startGame({ quizId: p.quizId, settings: p.settings })],
  ['game.end', (g) => g.endGame()],
  ['game.settings', (g, p) => g.updateSettings(p.settings)],
  ['nav.next', (g) => g.next()],
  ['nav.prev', (g) => g.prev()],
  ['nav.goto', (g, p) => g.goTo(p.index)],
  ['screen.set', (g, p) => g.setScreen(p.screen)],
  ['question.show', (g) => g.setVisibility({ question: true })],
  ['question.hide', (g) => g.setVisibility({ question: false })],
  ['options.show', (g) => g.setVisibility({ options: true })],
  ['options.hide', (g) => g.setVisibility({ options: false })],
  ['answer.reveal', (g) => g.revealAnswer(true)],
  ['answer.hide', (g) => g.revealAnswer(false)],
  ['buzzer.open', (g) => g.openBuzzers()],
  ['buzzer.lock', (g) => g.lockBuzzers()],
  ['buzzer.reset', (g) => g.resetBuzzers()],
  ['judge.correct', (g, p) => g.judgeCorrect(p.teamId)],
  ['judge.wrong', (g, p) => g.judgeWrong(p.teamId)],
  ['score.adjust', (g, p) => g.adjustScore(p.teamId, p.amount, p.note)],
  ['team.rename', (g, p) => g.renameTeam(p.teamId, p.name)],
  ['team.kick', (g, p) => g.kickTeam(p.teamId)],
  ['rejoin.allow', (g, p) => g.allowRejoin(p.requestId)],
  ['rejoin.deny', (g, p) => g.denyRejoin(p.requestId)],
  ['feud.answer', (g, p) => g.feudAnswer(p.position, p.teamId)],
  ['feud.show', (g, p) => g.feudShow(p.position)],
  ['feud.hide', (g, p) => g.feudHide(p.position)],
  ['feud.revealAll', (g) => g.feudRevealAll()],
  ['sound.test', (g) => g.soundTest()],
]);

/** Splits Socket.IO handler args into (payload, ack). */
function splitArgs(args) {
  const ack = typeof args[args.length - 1] === 'function' ? args.pop() : () => {};
  const payload = args[0] && typeof args[0] === 'object' ? args[0] : {};
  return { payload, ack };
}

export function setupSockets(io, { games, auth, log, trustFn }) {
  const adminNs = io.of('/admin');
  const displayNs = io.of('/display');
  const teamNs = io.of('/team');

  // Real client IP behind nginx / Cloudflare (same "trust proxy" rules as Express).
  const clientIp = (socket) => {
    try {
      return proxyaddr(socket.request, trustFn);
    } catch {
      return socket.handshake.address;
    }
  };
  // Wrong game codes per IP. Generous, because a whole party may share one
  // public IP (venue Wi-Fi), but enough to make guessing codes pointless.
  const badCodes = new RateLimiter({ windowMs: 10 * 60_000, max: 30 });
  const teamSockets = new Map(); // teamId -> Set<Socket>

  // ---- Broadcasting --------------------------------------------------------------

  games.on('changed', (fx) => {
    const state = games.publicState();
    const g = games.game;
    displayNs.emit('state', state);
    if (g) teamNs.to(gameRoom(g.id)).emit('state', state);
    if (adminNs.sockets.size) adminNs.emit('admin:state', games.adminState());
    if (fx) {
      displayNs.emit('fx', fx);
      if (g) teamNs.to(gameRoom(g.id)).emit('fx', fx);
      adminNs.emit('fx', fx);
    }
  });

  games.on('adminChanged', () => {
    if (adminNs.sockets.size) adminNs.emit('admin:state', games.adminState());
  });

  games.on('rejoinAllowed', ({ socketId, team, token, gameId }) => {
    const socket = teamNs.sockets.get(socketId);
    if (!socket) return; // the phone left in the meantime
    bind(socket, team, gameId);
    socket.emit('rejoin:approved', { token, teamId: team.id, gameId });
    socket.emit('state', games.publicState());
  });

  games.on('rejoinDenied', ({ socketId }) => teamNs.sockets.get(socketId)?.emit('rejoin:denied'));

  games.on('teamKicked', ({ teamId }) => {
    for (const socket of [...(teamSockets.get(teamId) ?? [])]) {
      unbind(socket);
      socket.emit('kicked');
    }
  });

  games.on('gameReplaced', ({ oldGameId }) => {
    for (const socket of teamNs.sockets.values()) {
      if (socket.data.gameId === oldGameId) {
        unbind(socket);
        socket.emit('ended');
      }
    }
  });

  function bind(socket, team, gameId) {
    unbind(socket);
    socket.data.teamId = team.id;
    socket.data.gameId = gameId;
    socket.join(gameRoom(gameId));
    if (!teamSockets.has(team.id)) teamSockets.set(team.id, new Set());
    teamSockets.get(team.id).add(socket);
    games.attachSocket(team.id, socket.id);
  }

  function unbind(socket) {
    const { teamId, gameId } = socket.data;
    if (!teamId) return;
    socket.leave(gameRoom(gameId));
    const set = teamSockets.get(teamId);
    set?.delete(socket);
    if (set && set.size === 0) teamSockets.delete(teamId);
    socket.data.teamId = null;
    socket.data.gameId = null;
    games.detachSocket(teamId, socket.id);
  }

  // ---- /team: phone buzzers ----------------------------------------------------------

  teamNs.on('connection', (socket) => {
    const ip = clientIp(socket);
    const allow = tokenBucket({ capacity: 20, refillPerSec: 10 });
    socket.data.teamId = null;
    socket.data.gameId = null;

    /** Registers a handler with rate limiting, error handling and an ack reply. */
    const handle = (event, fn) =>
      socket.on(event, async (...args) => {
        const { payload, ack } = splitArgs(args);
        if (!allow()) return ack({ ok: false, error: 'Slow down a little!' });
        try {
          ack(await fn(payload));
        } catch (err) {
          if (!err.expose) log.error(`team ${event} failed`, { error: err.message });
          ack({ ok: false, error: err.expose ? err.message : 'Something went wrong - please try again.' });
        }
      });

    const tooManyBadCodes = () => {
      const st = badCodes.status(ip);
      return st.blocked
        ? { ok: false, error: `Too many wrong codes. Try again in ${Math.ceil(st.retryAfterSec / 60)} minute(s).` }
        : null;
    };

    handle('team:lookup', ({ code }) => {
      const blocked = tooManyBadCodes();
      if (blocked) return blocked;
      const info = games.lookup(code);
      if (!info) {
        badCodes.hit(ip);
        return { ok: false, error: 'Unknown game code - check the code on the big screen.' };
      }
      return { ok: true, ...info };
    });

    handle('team:join', async ({ code, name, color }) => {
      const blocked = tooManyBadCodes();
      if (blocked) return blocked;
      try {
        const { team, token, gameId } = await games.exclusive(() => games.joinTeam({ code, name, color }));
        bind(socket, team, gameId);
        socket.emit('state', games.publicState());
        return { ok: true, token, teamId: team.id, gameId };
      } catch (err) {
        if (err.badCode) badCodes.hit(ip);
        throw err;
      }
    });

    handle('team:rejoin', ({ code, teamId }) => {
      const blocked = tooManyBadCodes();
      if (blocked) return blocked;
      try {
        return { ok: true, ...games.requestRejoin({ code, teamId, socketId: socket.id }) };
      } catch (err) {
        if (err.badCode) badCodes.hit(ip);
        throw err;
      }
    });

    handle('team:rejoinCancel', () => {
      games.cancelRejoin(socket.id);
      return { ok: true };
    });

    handle('team:resume', ({ token }) => {
      const g = games.game;
      const team = games.findTeamByToken(token);
      if (!g || !team) return { ok: false, error: 'not-found' };
      bind(socket, team, g.id);
      socket.emit('state', games.publicState());
      return { ok: true, teamId: team.id, gameId: g.id };
    });

    // The hot path: no await, no database - see GameService.buzz().
    socket.on('buzz', (...args) => {
      const { ack } = splitArgs(args);
      const { teamId, gameId } = socket.data;
      if (!teamId || gameId !== games.game?.id) return ack({ ok: false, reason: 'not-joined' });
      if (!allow()) return ack({ ok: false, reason: 'rate-limited' });
      ack(games.buzz(teamId));
    });

    socket.on('check', (...args) => {
      const { ack } = splitArgs(args);
      ack({ ok: true, joined: Boolean(socket.data.teamId) });
    });

    socket.on('disconnect', () => {
      games.cancelRejoin(socket.id);
      unbind(socket);
    });
  });

  // ---- /display: projector (read-only) ----------------------------------------------

  displayNs.use((socket, next) => {
    if (auth.isAdmin(socket.request) || auth.checkDisplayKey(socket.handshake.auth?.key)) return next();
    next(new Error('unauthorized'));
  });
  displayNs.on('connection', (socket) => {
    socket.emit('state', games.publicState());
  });

  // ---- /admin: game control ------------------------------------------------------------

  adminNs.use((socket, next) => (auth.isAdmin(socket.request) ? next() : next(new Error('unauthorized'))));
  adminNs.on('connection', (socket) => {
    socket.emit('admin:state', games.adminState());

    socket.on('cmd', async (...args) => {
      const { payload, ack } = splitArgs(args);
      const action = String(payload.action ?? '');
      const handler = ADMIN_COMMANDS.get(action);
      if (!handler) return ack({ ok: false, error: `Unknown command "${action}".` });
      try {
        const result = await games.exclusive(() => handler(games, payload));
        ack({ ok: true, ...(result && typeof result === 'object' ? result : {}) });
      } catch (err) {
        if (!err.expose) log.error(`Admin command ${action} failed`, { error: err.message, stack: err.stack });
        ack({ ok: false, error: err.expose ? err.message : 'Internal error - see the server log.' });
        games.broadcast(); // make sure every screen shows the real state
      }
    });
  });
}
