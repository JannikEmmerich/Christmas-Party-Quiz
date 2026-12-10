// Team buzzer page: join with the game code, then one huge buzzer button.
// The server decides who was first - this page only sends "buzz" and renders
// whatever state the server broadcasts. A reconnect token in localStorage lets
// the phone come back to the same team (same score) after a reload or screen lock.

import { io } from '/socket.io/socket.io.esm.min.js';
import { $, confetti, emitAck, formatSeconds, h, icon, rankTeams, readableTextColor, setTeamColor, storage } from './common.js';

const SESSION_KEY = 'xmasquiz.team'; // { token, teamId, gameId, code }

const els = {
  loading: $('#loadingView'),
  join: $('#joinView'),
  game: $('#gameView'),
  form: $('#joinForm'),
  code: $('#code'),
  name: $('#name'),
  swatches: $('#swatches'),
  joinBtn: $('#joinBtn'),
  joinError: $('#joinError'),
  joinInfo: $('#joinInfo'),
  joinNotice: $('#joinNotice'),
  teamBar: $('#teamBar'),
  teamName: $('#teamName'),
  teamScore: $('#teamScore'),
  buzzer: $('#buzzer'),
  buzzerMain: $('#buzzerMain'),
  buzzerSub: $('#buzzerSub'),
  roundInfo: $('#roundInfo'),
  connInfo: $('#connInfo'),
  leaveBtn: $('#leaveBtn'),
  wakeHint: $('#wakeHint'),
  rejoinBox: $('#rejoinBox'),
  rejoinToggle: $('#rejoinToggle'),
  rejoinPanel: $('#rejoinPanel'),
  rejoinTeams: $('#rejoinTeams'),
  pending: $('#pendingView'),
  pendingText: $('#pendingText'),
  pendingCancel: $('#pendingCancel'),
};
$('#joinLogo').append(icon('tree'));

let me = null; // { teamId, gameId } once joined
let state = null; // last public state from the server
let selectedColor = null;
let lastView = null;
let lastScore = null;
let pendingRejoin = null; // { code, teamId, teamName } while waiting for the host's approval

const confettiLayer = h('div', { class: 'confetti-layer', 'aria-hidden': 'true' });
document.body.append(confettiLayer);

// Pre-fill the code from the QR code link (/join?code=XXXXX).
const urlCode = new URLSearchParams(location.search).get('code');
if (urlCode) els.code.value = urlCode.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
else if (storage.get(SESSION_KEY)?.code) els.code.value = storage.get(SESSION_KEY).code;

// ---- Connection ----------------------------------------------------------------------

// Default transports: WebSocket with HTTP long-polling fallback.
const socket = io('/team');

socket.on('connect', async () => {
  setConnected(true);
  const saved = storage.get(SESSION_KEY);
  if (saved?.token) {
    const res = await emitAck(socket, 'team:resume', { token: saved.token });
    if (res?.ok) {
      me = { teamId: res.teamId, gameId: res.gameId };
      showGame();
      return;
    }
    if (res && !res.ok) {
      // The game ended or the team was removed while this phone was away.
      storage.set(SESSION_KEY, { code: saved.code });
      if (me || saved.teamId) showNotice('Your previous game is over. Join the current game with the code on the big screen.');
      me = null;
    }
  }
  // A rejoin request lives only as long as the connection - ask again after a reconnect.
  if (pendingRejoin) return requestRejoin(pendingRejoin);
  showJoin();
});

socket.on('disconnect', () => setConnected(false));
socket.on('connect_error', () => setConnected(false));

socket.on('state', (s) => {
  state = s;
  if (me) render();
});

socket.on('fx', (fx) => {
  if (!me) return;
  const mine = fx.teamId === me.teamId;
  // 'ding' = this team found a Family Feud answer.
  if ((fx.type === 'correct' || fx.type === 'ding') && mine) {
    vibrate([80, 40, 80, 40, 220]);
    burst();
  } else if (fx.type === 'wrong' && mine) {
    vibrate(400);
  }
});

socket.on('kicked', () => leave('The quiz host removed your team from the game.'));
socket.on('ended', () => leave('A new game has started - join it with the code on the big screen.'));

// The host allowed this phone to play as an existing team: it gets its own reconnect token.
socket.on('rejoin:approved', ({ token, teamId, gameId }) => {
  const code = pendingRejoin?.code ?? normalizedCode();
  pendingRejoin = null;
  storage.set(SESSION_KEY, { token, teamId, gameId, code });
  me = { teamId, gameId };
  els.joinNotice.classList.add('hidden');
  vibrate(40);
  showGame();
});
socket.on('rejoin:denied', () => {
  pendingRejoin = null;
  showNotice('The quiz host did not let you in. Ask them, or join as a new team.');
  showJoin();
});

// After screen lock / app switch the connection may be dead without the browser
// noticing yet. Check it right away instead of waiting for the ping timeout.
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState !== 'visible') return;
  if (me) requestWakeLock();
  if (!socket.connected) {
    socket.connect();
    return;
  }
  const res = await emitAck(socket, 'check', {}, 2500);
  if (!res) {
    socket.disconnect();
    socket.connect();
  } else if (me && !res.joined) {
    socket.disconnect();
    socket.connect(); // re-runs team:resume
  }
});
window.addEventListener('pageshow', (e) => {
  if (e.persisted && !socket.connected) socket.connect();
});

function setConnected(online) {
  els.connInfo.textContent = online ? 'Connected' : 'Reconnecting…';
  els.connInfo.classList.toggle('offline', !online);
}

// ---- Join form ------------------------------------------------------------------------

/** Shows exactly one of the views: loading, join, pending (rejoin) or game. */
function showView(view) {
  for (const v of [els.loading, els.join, els.pending, els.game]) v.classList.toggle('hidden', v !== view);
}

function showJoin() {
  showView(els.join);
  releaseWakeLock();
  if (normalizedCode().length >= 4) lookup();
}

function showNotice(text) {
  els.joinNotice.textContent = text;
  els.joinNotice.classList.remove('hidden');
}

const normalizedCode = () => els.code.value.toUpperCase().replace(/[^A-Z0-9]/g, '');

let lookupTimer = null;
els.code.addEventListener('input', () => {
  const caret = els.code.selectionStart;
  els.code.value = normalizedCode();
  try {
    els.code.setSelectionRange(caret, caret);
  } catch {
    /* some input types don't support selection */
  }
  clearTimeout(lookupTimer);
  els.joinError.textContent = '';
  if (els.code.value.length >= 5) lookupTimer = setTimeout(lookup, 250);
});

async function lookup() {
  const code = normalizedCode();
  if (code.length < 4) return;
  const res = await emitAck(socket, 'team:lookup', { code });
  if (!res) return;
  if (!res.ok) {
    els.joinError.textContent = res.error;
    renderSwatches(null);
    renderRejoinTeams(null);
    els.joinInfo.textContent = '';
    return;
  }
  els.joinError.textContent = '';
  renderSwatches(res.colors);
  renderRejoinTeams(res.teams);
  const full = res.teamCount >= res.maxTeams;
  els.joinInfo.textContent = `"${res.quizTitle}" · ${res.teamCount} of ${res.maxTeams} teams joined${full ? ' - the game is full' : ''}`;
}

// ---- Rejoin an existing team -----------------------------------------------------------

/** The list of teams this phone could rejoin (null = no valid code yet). */
function renderRejoinTeams(teams) {
  els.rejoinBox.classList.toggle('hidden', !teams?.length);
  els.rejoinTeams.replaceChildren(
    ...(teams ?? []).map((t) => {
      const btn = h('button', { type: 'button', class: 'btn rejoin-team', onclick: () => requestRejoin({ code: normalizedCode(), teamId: t.id, teamName: t.name }) }, t.name);
      setTeamColor(btn, t.color);
      return btn;
    }),
  );
}

els.rejoinToggle.addEventListener('click', () => {
  const open = els.rejoinPanel.classList.toggle('hidden') === false;
  els.rejoinToggle.setAttribute('aria-expanded', String(open));
});

async function requestRejoin(request) {
  pendingRejoin = request;
  els.pendingText.textContent = `This phone wants to play as "${request.teamName}". The quiz host has to allow it on the admin screen.`;
  showView(els.pending);
  const res = await emitAck(socket, 'team:rejoin', { code: request.code, teamId: request.teamId });
  if (pendingRejoin !== request) return; // cancelled or already answered meanwhile
  if (!res) return; // no answer (connection lost) - asked again after reconnecting
  if (!res.ok) {
    pendingRejoin = null;
    showJoin();
    els.joinError.textContent = res.error;
  }
}

els.pendingCancel.addEventListener('click', () => {
  pendingRejoin = null;
  socket.emit('team:rejoinCancel', () => {});
  showJoin();
});

function renderSwatches(colors) {
  if (!colors) {
    els.swatches.replaceChildren(h('p', { class: 'muted small' }, 'Enter the game code to see the free colors.'));
    selectedColor = null;
    return;
  }
  if (selectedColor && colors.find((c) => c.hex === selectedColor)?.taken) selectedColor = null;
  if (!selectedColor) selectedColor = colors.find((c) => !c.taken)?.hex ?? null;
  els.swatches.replaceChildren(
    ...colors.map((c) =>
      h('button', {
        type: 'button',
        class: 'swatch',
        style: { '--c': c.hex },
        title: c.taken ? `${c.name} (taken)` : c.name,
        'aria-label': c.taken ? `${c.name}, already taken` : c.name,
        'aria-pressed': String(c.hex === selectedColor),
        disabled: c.taken,
        onclick: (e) => {
          selectedColor = c.hex;
          for (const b of els.swatches.querySelectorAll('.swatch')) b.setAttribute('aria-pressed', 'false');
          e.currentTarget.setAttribute('aria-pressed', 'true');
        },
      }),
    ),
  );
}

els.form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const code = normalizedCode();
  const name = els.name.value.trim();
  if (code.length < 4) return (els.joinError.textContent = 'Please enter the game code from the big screen.');
  if (!name) return (els.joinError.textContent = 'Please enter a team name.');
  if (!selectedColor) {
    await lookup();
    if (!selectedColor) return (els.joinError.textContent = els.joinError.textContent || 'Please pick a color.');
  }
  els.joinBtn.disabled = true;
  els.joinError.textContent = '';
  const res = await emitAck(socket, 'team:join', { code, name, color: selectedColor });
  els.joinBtn.disabled = false;
  if (!res) return (els.joinError.textContent = 'No answer from the server - check your connection.');
  if (!res.ok) {
    els.joinError.textContent = res.error;
    if (/color/i.test(res.error)) lookup();
    return;
  }
  storage.set(SESSION_KEY, { token: res.token, teamId: res.teamId, gameId: res.gameId, code });
  me = { teamId: res.teamId, gameId: res.gameId };
  els.joinNotice.classList.add('hidden');
  vibrate(40);
  showGame();
});

// ---- Game view ------------------------------------------------------------------------

function showGame() {
  showView(els.game);
  requestWakeLock();
  render();
}

function leave(message) {
  const saved = storage.get(SESSION_KEY);
  storage.set(SESSION_KEY, { code: saved?.code });
  me = null;
  lastView = null;
  lastScore = null;
  if (message) showNotice(message);
  showJoin();
}

els.leaveBtn.addEventListener('click', () => {
  if (confirm('Leave this game on this phone? Your team stays in the game. To come back, use "Rejoin your team" (the quiz host has to allow it).')) {
    leave('You left the game.');
  }
});

/** Decides what the buzzer shows, purely from the server state. */
/** 2 -> "2nd", 3 -> "3rd", 4 -> "4th" (at most 12 teams). */
const ordinal = (n) => (n === 1 ? '1st' : n === 2 ? '2nd' : n === 3 ? '3rd' : `${n}th`);

function buzzerView(g, myId) {
  if (!g) return { state: 'wait', main: 'Waiting…', sub: 'No game is running' };
  const team = (id) => g.teams.find((t) => t.id === id);
  if (g.status === 'finished') {
    const mine = rankTeams(g.teams).find((t) => t.id === myId);
    if (!mine) return { state: 'final', main: 'Game over', sub: 'Thanks for playing!' };
    return mine.place === 1
      ? { state: 'winner', main: 'You won!', sub: `${mine.score} points - Merry Christmas!` }
      : { state: 'final', main: `Place ${mine.place}`, sub: `${mine.score} points - Merry Christmas!` };
  }
  if (g.status === 'lobby') return { state: 'wait', main: "You're in!", sub: 'Waiting for the quiz to start…' };
  const q = g.question;
  const b = g.buzzer;
  if (!q || !b) return { state: 'wait', main: 'Get ready…', sub: 'The next question is coming up' };

  if (b.winner?.teamId === myId) {
    if (b.judged === 'correct') return { state: 'correct', main: 'Correct!', sub: b.winner.points ? `+${b.winner.points} points` : 'Well done!' };
    // Queue mode: a team that moved up the line didn't buzz first.
    return { state: 'first', main: b.winner.first === false ? 'Your turn!' : "You're first!", sub: 'Answer now!' };
  }
  if (b.lockedOut.includes(myId)) return { state: 'lockedout', main: 'Locked out', sub: 'Your team already answered this question' };
  const answering = b.winner ? team(b.winner.teamId) : null;
  const answeringName = answering?.name ?? 'Another team';
  // The teams that buzzed after the one that's answering (in order).
  const spot = (b.queue ?? []).findIndex((e) => e.teamId === myId);
  if (spot >= 0 && !b.queueMode) {
    // Single buzzer: no turn, but show that the buzz counted - and by how much it lost.
    const mine = b.queue[spot];
    const gap = mine.ms != null && b.winner?.ms != null ? ` (${formatSeconds(Math.max(0, mine.ms - b.winner.ms))} later)` : '';
    return { state: 'other', main: answeringName, sub: `was faster - you buzzed ${ordinal(spot + 2)}${gap}`, color: answering?.color };
  }
  if (spot >= 0) {
    // Queue mode: waiting in line behind the team that's answering.
    return {
      state: 'queued',
      main: `#${spot + 2}`,
      sub: spot === 0 ? `You're next - ${answeringName} is answering` : `in line - ${answeringName} is answering`,
    };
  }
  if (b.winner) {
    if (b.queueMode && b.open && b.judged !== 'correct') {
      return { state: 'open', main: 'BUZZ!', sub: `${answeringName} is answering - buzz to get in line` };
    }
    return { state: 'other', main: answeringName, sub: b.judged === 'correct' ? 'got it right!' : 'was faster!', color: answering?.color };
  }
  if (b.open) return { state: 'open', main: 'BUZZ!', sub: 'Tap now!' };
  if (q.revealed) {
    return q.type === 'feud'
      ? { state: 'wait', main: 'Round over', sub: 'All answers are on the board' }
      : { state: 'wait', main: 'Answer revealed', sub: 'Get ready for the next question' };
  }
  if (q.hidden) return { state: 'locked', main: 'Wait…', sub: 'The question is coming up' };
  return { state: 'locked', main: 'Wait…', sub: 'Buzzers are locked' };
}

function render() {
  const g = state?.game;
  if (!g || !me) return;
  if (g.id !== me.gameId) return; // state of another game - ignore
  const mine = g.teams.find((t) => t.id === me.teamId);
  if (!mine) return;

  setTeamColor(els.teamBar, mine.color);
  els.teamName.textContent = mine.name;
  if (lastScore !== null && lastScore !== mine.score) {
    els.teamScore.classList.remove('bump');
    void els.teamScore.offsetWidth; // restart the animation
    els.teamScore.classList.add('bump');
  }
  lastScore = mine.score;
  els.teamScore.textContent = String(mine.score);
  document.title = `${mine.name} - Christmas Quiz`;

  const view = buzzerView(g, me.teamId);
  els.buzzer.dataset.state = view.state;
  els.buzzerMain.textContent = view.main;
  els.buzzerSub.textContent = view.sub;
  if (view.color) {
    els.buzzer.style.setProperty('--other', view.color);
  }
  els.buzzer.style.setProperty('--team', mine.color);
  els.buzzer.setAttribute('aria-label', `${view.main}. ${view.sub}`);

  if (view.state === 'first' && lastView !== 'first') {
    vibrate([100, 50, 200]);
    burst();
  }
  if (view.state === 'winner' && lastView !== 'winner') burst(160);
  lastView = view.state;

  const q = g.question;
  els.roundInfo.textContent =
    g.status === 'running' && q
      ? `Question ${g.questionNumber} of ${g.questionCount}${q.points ? ` · ${q.points} pts` : q.type === 'feud' ? ' · Family Feud' : ''}`
      : g.quizTitle;
}

// ---- Buzzing ----------------------------------------------------------------------------

let lastPress = 0;
function press() {
  const now = performance.now();
  if (now - lastPress < 150) return; // debounce accidental double taps
  lastPress = now;
  els.buzzer.classList.add('pressed');
  setTimeout(() => els.buzzer.classList.remove('pressed'), 120);
  if (!me || !socket.connected) return;
  vibrate(30);
  // Always ask the server - it alone decides whether the buzz counts.
  socket.emit('buzz', () => {});
  requestWakeLock();
}

// pointerdown fires immediately (no click delay) - every millisecond counts.
els.buzzer.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  press();
});
els.buzzer.addEventListener('keydown', (e) => {
  if (e.key === ' ' || e.key === 'Enter') {
    e.preventDefault();
    press();
  }
});
els.buzzer.addEventListener('contextmenu', (e) => e.preventDefault());

// ---- Phone helpers --------------------------------------------------------------------

function vibrate(pattern) {
  try {
    navigator.vibrate?.(pattern);
  } catch {
    /* not supported (e.g. iOS) */
  }
}

function burst(count = 90) {
  const g = state?.game;
  const mine = g?.teams.find((t) => t.id === me?.teamId);
  const colors = mine ? [mine.color, '#f5c84c', '#ffffff', readableTextColor(mine.color) === '#ffffff' ? '#e53935' : '#2fa55a'] : undefined;
  confetti(confettiLayer, { count, colors, fall: window.innerHeight + 40 });
}

// Screen Wake Lock: keeps the phone's screen on while the team is in a game.
// Browsers only offer it on HTTPS pages (navigator.wakeLock is missing on plain
// http://), and release it whenever the page is hidden. It is requested again
// when the page becomes visible and on every tap. If the browser can't or won't
// keep the screen on, a hint asks the players to turn off auto-lock.
let wakeLock = null;
let wakeLockRequesting = false;
async function requestWakeLock() {
  if (!me || wakeLock || wakeLockRequesting || document.visibilityState !== 'visible') return;
  if (!('wakeLock' in navigator)) {
    els.wakeHint.classList.remove('hidden');
    return;
  }
  wakeLockRequesting = true;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => {
      wakeLock = null;
    });
    els.wakeHint.classList.add('hidden');
  } catch {
    els.wakeHint.classList.remove('hidden'); // denied (e.g. battery saver) - the game still works
  } finally {
    wakeLockRequesting = false;
  }
}
// Some browsers only grant the wake lock right after a tap.
document.addEventListener('pointerdown', () => requestWakeLock(), { passive: true });

function releaseWakeLock() {
  wakeLock?.release().catch(() => {});
  wakeLock = null;
}
