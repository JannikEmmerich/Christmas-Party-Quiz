// Admin panel: game control over the /admin socket, quiz editing over the REST API.
//
// Every button that controls the game has data-action="<command>" (and optional
// data-args JSON / data-confirm text); one click handler sends them as
// socket "cmd" events. The server answers with an ack and broadcasts the new
// state, which re-renders the cards below.

import { io } from '/socket.io/socket.io.esm.min.js';
import { createQuizEditor } from './admin-editor.js';
import { $, $$, api, confirmDialog, emitAck, fill, formatPoints, formatSeconds, h, icon, openDialog, rankTeams, setTeamColor, storage, toast } from './common.js';

const TYPE_LABEL = { multiple_choice: 'Multiple choice', open: 'Open question', feud: 'Family Feud' };
const TYPE_SHORT = { multiple_choice: 'MC', open: 'Open', feud: 'Feud' };
const REASON_LABEL = { correct: 'correct answer', wrong: 'wrong answer', feud: 'Family Feud', manual: 'manual' };
const DEFAULT_SETTINGS = {
  maxTeams: 8,
  hideQuestion: false,
  hideOptions: false,
  autoOpen: false,
  buzzQueue: false,
  autoReopen: true,
  wrongPenalty: false,
  penaltyPoints: 5,
  feudOncePerTeam: false,
  revealOnCorrect: true,
  sound: true,
};
// The on/off settings, in the order they appear in the settings forms.
const SETTING_CHECKS = [
  ['hideQuestion', 'Hide each question until I show it (Q)'],
  ['hideOptions', 'Hide the answer options (multiple choice) until I show them (Q)'],
  ['autoOpen', 'Open the buzzers automatically when the question is shown'],
  ['buzzQueue', 'Several teams can buzz: they answer one after another, in buzz order'],
  ['autoReopen', 'Reopen the buzzers after a wrong answer (Family Feud: after every answer)'],
  ['wrongPenalty', 'Deduct the penalty points for wrong answers'],
  ['feudOncePerTeam', 'Family Feud: only one answer per team and question'],
  ['revealOnCorrect', 'Show the answer when marked correct'],
  ['sound', 'Sound effects on the projector'],
];
const PREVIEW_KEY = 'xmasquiz.previewHidden';
const URL_WARNING_KEY = 'xmasquiz.urlWarningIgnored'; // "<configured> <this page>" the admin said is fine

let S = null; // latest admin state from the server
let session = { displayUrl: '', publicBaseUrl: '', maxUploadBytes: 5 * 1024 * 1024 };
let quizzes = [];
let activeTab = 'game';

const teamById = (g, id) => g?.teams.find((t) => t.id === id) ?? null;

// ---- Socket ------------------------------------------------------------------------------

const socket = io('/admin');

socket.on('connect', () => setConn(true));
socket.on('disconnect', () => setConn(false));
socket.on('connect_error', (err) => {
  if (err.message === 'unauthorized') location.href = '/admin/login';
  else setConn(false);
});
socket.on('admin:state', (state) => {
  S = state;
  renderGame();
});
socket.on('fx', (fx) => {
  if (fx.type === 'buzz') {
    const card = $('#buzzerCard');
    card.classList.remove('flash');
    void card.offsetWidth;
    card.classList.add('flash');
    try {
      navigator.vibrate?.(60);
    } catch {
      /* not supported */
    }
  }
});

function setConn(online) {
  const dot = $('#connDot');
  dot.className = `conn-dot ${online ? 'on' : 'off'}`;
  dot.title = online ? 'Connected' : 'Connection lost - reconnecting…';
}

/**
 * Sends a game command and resolves the server's ack ({ ok, error? }).
 * Refuses while disconnected: Socket.IO would otherwise buffer the event and
 * run it later after reconnecting (e.g. an unexpected "next question").
 */
async function sendCmd(action, args = {}) {
  if (!socket.connected) return { ok: false, error: 'Not connected to the server - nothing was sent. Wait for the green dot.' };
  return (await emitAck(socket, 'cmd', { action, ...args })) ?? { ok: false, error: 'No answer from the server - check the connection.' };
}

/** Like sendCmd(), but shows errors as a toast. Resolves the ack, or null on error. */
async function cmd(action, args = {}) {
  const res = await sendCmd(action, args);
  if (!res.ok) {
    toast(res.error, 'error');
    return null;
  }
  return res;
}

// Buttons with data-action send commands.
document.addEventListener('click', async (e) => {
  const button = e.target.closest('button[data-action]');
  if (!button || button.disabled) return;
  if (button.dataset.confirm && !(await confirmDialog(button.dataset.confirm, { okLabel: 'Yes', danger: true }))) return;
  cmd(button.dataset.action, button.dataset.args ? JSON.parse(button.dataset.args) : {});
});

/** A button that sends `action` (with optional args) when clicked. */
function actionBtn(action, label, key, { cls = '', args, disabled = false, confirm, title } = {}) {
  return h('button', {
    type: 'button',
    class: `btn ${cls}`.trim(),
    'data-action': action,
    'data-args': args ? JSON.stringify(args) : null,
    'data-confirm': confirm ?? null,
    title: title ?? null,
    disabled,
  }, label, key ? h('kbd', {}, key) : null);
}

/** True while the user is typing/selecting inside `el` - then we don't re-render it. */
const isEditing = (el) => {
  const a = document.activeElement;
  return Boolean(a && el.contains(a) && a.matches('input, select, textarea'));
};

// ---- Tabs ----------------------------------------------------------------------------------

function showTab(name) {
  activeTab = name;
  for (const tab of $$('.tab')) tab.classList.toggle('active', tab.dataset.tab === name);
  for (const panel of $$('.tab-panel')) panel.classList.toggle('hidden', panel.id !== `tab-${name}`);
  if (location.hash !== `#${name}`) history.replaceState(null, '', `#${name}`);
  if (name === 'quizzes') editor.refresh();
  if (name === 'history') loadHistory();
}
for (const tab of $$('.tab')) tab.addEventListener('click', () => showTab(tab.dataset.tab));
window.addEventListener('hashchange', () => {
  const name = location.hash.slice(1);
  if (['game', 'quizzes', 'history'].includes(name) && name !== activeTab) showTab(name);
});

// ---- Top bar ---------------------------------------------------------------------------------

$('#logoutBtn').addEventListener('click', async () => {
  await fetch('/api/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => {});
  location.href = '/admin/login';
});

$('#muteBtn').addEventListener('click', toggleMute);
function toggleMute() {
  if (!S?.game) return toast('Start a game first - sound is a per-game setting.');
  cmd('game.settings', { settings: { sound: !S.admin.settings.sound } });
}

function updateMuteButton() {
  const btn = $('#muteBtn');
  const on = S?.admin?.settings?.sound ?? true;
  btn.disabled = !S?.game;
  btn.textContent = on ? '\u{1F50A}' : '\u{1F507}';
  btn.title = on ? 'Projector sound is ON - click to mute (M)' : 'Projector sound is MUTED - click to unmute (M)';
  btn.setAttribute('aria-pressed', String(!on));
}

$('#projectorBtn').addEventListener('click', () => {
  const input = h('input', { type: 'text', readonly: true, value: session.displayUrl, class: 'link-box', onfocus: (e) => e.target.select() });
  openDialog({
    title: 'Projector link',
    body: h('div', {},
      h('p', {}, 'Open this link on the computer connected to the projector, then click "Start" to enable sound and fullscreen.'),
      input,
      h('p', { class: 'hint' }, 'The link contains a secret key - do not share it with the players (it shows the game code). In this browser you are logged in, so /display works without the key.'),
    ),
    buttons: [
      { label: 'Copy link', class: '', value: 'copy' },
      { label: 'Open here', class: 'btn-primary', value: 'open' },
    ],
    onSubmit: async (value) => {
      if (value === 'open') {
        window.open(session.displayUrl, '_blank', 'noopener');
        return true;
      }
      try {
        await navigator.clipboard.writeText(session.displayUrl);
        toast('Link copied.', 'success');
      } catch {
        input.focus();
        input.select();
        toast('Press Ctrl+C / Cmd+C to copy the selected link.');
        return false;
      }
      return true;
    },
  });
});

$('#helpBtn').addEventListener('click', showHelp);

function showHelp() {
  const rows = [
    ['N  →', 'Next question'],
    ['P  ←', 'Previous question'],
    ['Q', 'Show the hidden question, then the hidden answer options'],
    ['O', 'Open buzzers'],
    ['L', 'Lock buzzers'],
    ['R', 'Reset buzzers (clear lock-outs) and reopen'],
    ['C', 'Correct (multiple choice / open question)'],
    ['W', 'Wrong'],
    ['A', 'Reveal answer (Feud: reveal remaining answers)'],
    ['1 – 8', 'Feud: the team that buzzed named answer 1–8 (nobody buzzed: just show it)'],
    ['S', 'Toggle scoreboard'],
    ['M', 'Mute / unmute projector sound'],
    ['?', 'This help'],
  ];
  openDialog({
    title: 'Keyboard shortcuts',
    body: h('dl', { class: 'shortcut-list' }, rows.map(([k, label]) => [h('dt', {}, k.split('  ').map((x) => h('kbd', {}, x))), h('dd', {}, label)])),
    buttons: [{ label: 'Close', class: 'btn-primary', value: true }],
  });
}

// ---- Keyboard shortcuts ------------------------------------------------------------------------

const SHORTCUTS = {
  n: 'nav.next',
  arrowright: 'nav.next',
  p: 'nav.prev',
  arrowleft: 'nav.prev',
  o: 'buzzer.open',
  l: 'buzzer.lock',
  r: 'buzzer.reset',
  c: 'judge.correct',
  w: 'judge.wrong',
  a: 'answer.reveal',
  q: showNextPart,
  s: () => {
    const g = S.game;
    const back = g.question ? 'question' : 'lobby';
    cmd('screen.set', { screen: g.screen === 'scoreboard' ? back : 'scoreboard' });
  },
  m: toggleMute,
};

document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
  if (document.querySelector('dialog[open]')) return;
  if (e.target.closest?.('input, textarea, select, [contenteditable="true"]')) return;
  if (e.key === '?') {
    e.preventDefault();
    showHelp();
    return;
  }
  if (activeTab !== 'game' || !S?.game) return;
  const key = e.key.toLowerCase();
  if (/^[1-8]$/.test(key)) {
    const position = Number(key) - 1;
    if (S.game.question?.type === 'feud' && position < (S.admin.question?.options.length ?? 0)) {
      e.preventDefault();
      // With a team waiting for judgement it's "their answer"; otherwise just show it.
      cmd(feudBuzzWinner(S.game) ? 'feud.answer' : 'feud.show', { position });
    }
    return;
  }
  const action = SHORTCUTS[key];
  if (!action) return;
  e.preventDefault();
  if (typeof action === 'function') action();
  else cmd(action);
});

/** Q: shows the hidden question first, then the hidden multiple-choice options. */
function showNextPart() {
  const q = S.game.question;
  if (!q) return;
  if (q.hidden) cmd('question.show');
  else if (q.optionsHidden) cmd('options.show');
  else toast('Everything is already visible on the projector.');
}

/** Family Feud: the team that buzzed and wasn't judged yet (or null). */
function feudBuzzWinner(g) {
  const b = g.buzzer;
  return b?.winner && !b.judged ? teamById(g, b.winner.teamId) : null;
}

// ---- Game tab rendering ------------------------------------------------------------------------

function renderGame() {
  const g = S?.game ?? null;
  const active = Boolean(g && g.status !== 'finished');
  updateMuteButton();
  $('#startPanel').classList.toggle('hidden', active);
  $('#gamePanel').classList.toggle('hidden', !g);
  if (!active) renderStartPanel();
  if (!g) return;
  renderRejoin(g);
  renderHeader(g);
  renderBuzzer(g);
  renderFeud(g);
  renderQuestion(g);
  renderTeams(g);
  renderLog();
  renderSettings(g);
  updatePreview();
}

/** Settings inputs; `onChange(partial)` makes them live (used for the running game). */
function settingsFields(values, onChange) {
  const v = { ...DEFAULT_SETTINGS, ...values };
  const send = (partial) => onChange?.(partial);
  const maxTeams = h('input', { type: 'number', min: 1, max: 12, value: v.maxTeams, onchange: () => send({ maxTeams: Number(maxTeams.value) }) });
  const penalty = h('input', { type: 'number', min: 0, max: 1000, value: v.penaltyPoints, onchange: () => send({ penaltyPoints: Number(penalty.value) }) });
  const checks = SETTING_CHECKS.map(([key, label]) => {
    const input = h('input', { type: 'checkbox', checked: v[key], onchange: () => send({ [key]: input.checked }) });
    return { key, input, node: h('label', { class: 'check' }, input, label) };
  });
  return {
    nodes: [
      h('label', { class: 'num-field' }, maxTeams, 'Maximum number of teams'),
      h('label', { class: 'num-field' }, penalty, 'Penalty points'),
      ...checks.map((c) => c.node),
    ],
    read: () => ({
      maxTeams: Number(maxTeams.value),
      penaltyPoints: Number(penalty.value),
      ...Object.fromEntries(checks.map((c) => [c.key, c.input.checked])),
    }),
    set(next) {
      maxTeams.value = next.maxTeams;
      penalty.value = next.penaltyPoints;
      for (const c of checks) c.input.checked = Boolean(next[c.key]);
    },
  };
}

let startPanelSig = null;
function renderStartPanel() {
  const panel = $('#startPanel');
  const sig = JSON.stringify([quizzes.map((q) => [q.id, q.title, q.questionCount]), S?.game?.id ?? null]);
  if (sig === startPanelSig || isEditing(panel)) return;
  startPanelSig = sig;
  const finished = S?.game?.status === 'finished' ? S.game : null;

  if (!quizzes.length) {
    fill(panel, 
      h('div', { class: 'card-title' }, 'Start a new game'),
      h('p', {}, 'You have no quizzes yet. Add the Christmas sample quiz or create your own in the Quizzes tab.'),
      h('div', { class: 'btn-row' },
        h('button', { type: 'button', class: 'btn btn-primary', onclick: addSample }, icon('tree'), 'Add the Christmas sample quiz'),
        h('button', { type: 'button', class: 'btn', onclick: () => showTab('quizzes') }, 'Create a quiz'),
      ),
    );
    return;
  }
  const select = h('select', { 'aria-label': 'Quiz' },
    quizzes.map((q) => h('option', { value: q.id, disabled: !q.questionCount }, `${q.title} (${q.questionCount} questions)`)),
  );
  const firstPlayable = quizzes.find((q) => q.questionCount);
  if (firstPlayable) select.value = String(firstPlayable.id);
  const settings = settingsFields(S?.admin?.settings ?? DEFAULT_SETTINGS);
  const startBtn = h('button', { type: 'button', class: 'btn btn-primary btn-lg' }, '▶ Start new game');
  startBtn.addEventListener('click', async () => {
    startBtn.disabled = true;
    const res = await cmd('game.start', { quizId: Number(select.value), settings: settings.read() });
    startBtn.disabled = false;
    if (res) {
      startPanelSig = null;
      toast(`Game started - the code is ${res.code}`, 'success');
    }
  });
  fill(panel, 
    h('div', { class: 'card-title' }, 'Start a new game'),
    finished ? h('p', { class: 'muted' }, `The last game ("${finished.quizTitle}", code ${finished.code}) is over - its podium stays on the projector until you start a new game. Old games are kept in the History tab.`) : null,
    h('label', {}, 'Quiz', select),
    h('div', { class: 'settings-grid' }, settings.nodes),
    h('div', { class: 'btn-row' }, startBtn),
  );
}

async function addSample() {
  try {
    await api('POST', '/api/admin/quizzes/import-sample');
    toast('The Christmas sample quiz was added.', 'success');
    await loadQuizzes();
  } catch (err) {
    toast(err.message, 'error');
  }
}

function renderHeader(g) {
  const status =
    g.status === 'lobby'
      ? 'Lobby - teams are joining'
      : g.status === 'running'
        ? g.questionNumber
          ? `Question ${g.questionNumber} of ${g.questionCount}`
          : 'Running'
        : 'Game over';
  const screenBtn = (screen, label, key) =>
    actionBtn('screen.set', label, key, { args: { screen }, cls: g.screen === screen ? 'active' : '' });
  fill($('#gameHeader'), 
    h('div', { class: 'gh-top' },
      h('div', { class: 'gh-code' }, h('span', { class: 'label' }, 'Game code'), h('strong', {}, g.code)),
      h('div', { class: 'gh-info' },
        h('div', { class: 'gh-title' }, g.quizTitle),
        h('div', { class: 'muted' }, `${status} · ${g.teams.length}/${g.maxTeams} teams`),
      ),
      g.status !== 'finished'
        ? actionBtn('game.end', 'End game', null, { cls: 'btn-danger btn-small', confirm: 'End the game now and show the podium on the projector?' })
        : null,
    ),
    g.status === 'finished'
      ? h('p', { class: 'muted' }, 'This game is over and the podium is on the projector. You can still correct scores below.')
      : h('div', { class: 'btn-row' },
          g.status === 'lobby' ? actionBtn('nav.next', '▶ Start quiz', 'N', { cls: 'btn-primary' }) : null,
          screenBtn('lobby', 'Join screen'),
          g.status === 'running' ? screenBtn('question', 'Question') : null,
          screenBtn('scoreboard', 'Scoreboard', 'S'),
        ),
  );
}

function renderBuzzer(g) {
  const card = $('#buzzerCard');
  const q = g.question;
  const b = g.buzzer;
  if (g.status !== 'running' || !q || !b) {
    card.classList.add('hidden');
    return;
  }
  card.classList.remove('hidden');
  const winner = b.winner ? teamById(g, b.winner.teamId) : null;
  const feud = q.type === 'feud';

  let status;
  if (winner) {
    const correct = b.judged === 'correct';
    let text = `${winner.name} buzzed first`;
    if (correct) text = `${winner.name} - correct!`;
    else if (b.winner.first === false) text = `Now answering: ${winner.name}`; // queue mode: moved up the line
    status = h('div', { class: `buzz-state winner${correct ? ' correct' : ''}` },
      icon(correct ? 'check' : 'bell'),
      h('span', {}, text),
      b.winner.ms != null ? h('span', { class: 'ms' }, formatSeconds(b.winner.ms)) : null,
    );
    setTeamColor(status, winner.color);
  } else if (b.open) {
    status = h('div', { class: 'buzz-state open' }, icon('bell'), 'Buzzers OPEN - waiting for a buzz…');
  } else {
    status = h('div', { class: 'buzz-state locked' }, icon('lock'), 'Buzzers locked');
  }

  const lockedOut = b.lockedOut.map((id) => teamById(g, id)).filter(Boolean);
  fill(card,
    h('div', { class: 'card-title' }, 'Buzzers'),
    status,
    winner && b.judged !== 'correct' && (b.queueMode || b.queue.length) ? lineList(g, b) : null,
    lockedOut.length
      ? h('div', { class: 'lockout-list' }, 'Locked out:', lockedOut.map((t) => {
          const chip = h('span', { class: 'chip' }, t.name);
          setTeamColor(chip, t.color);
          return chip;
        }))
      : null,
    h('div', { class: 'btn-row' },
      actionBtn('buzzer.open', 'Open', 'O', { disabled: b.open }),
      actionBtn('buzzer.lock', 'Lock', 'L', { disabled: !b.open }),
      actionBtn('buzzer.reset', 'Reset & reopen', 'R', { title: 'Clear who buzzed and all lock-outs, then open the buzzers' }),
    ),
    h('div', { class: 'btn-row judge' },
      feud
        ? h('p', { class: 'hint grow' }, 'Right answer? Click it on the board below (or press its number).')
        : actionBtn('judge.correct', 'Correct', 'C', { cls: 'btn-success btn-lg', disabled: !winner || b.judged === 'correct' }),
      actionBtn('judge.wrong', 'Wrong', 'W', { cls: 'btn-danger btn-lg', disabled: !winner }),
    ),
  );
}

/**
 * The teams that buzzed after the one that's answering.
 * Queue mode: they answer next (+ whether more teams can still get in line).
 * Single buzzer: just for information - they were 2nd, 3rd...
 */
function lineList(g, b) {
  const chips = b.queue
    .map((e, i) => {
      const t = teamById(g, e.teamId);
      if (!t) return null;
      const chip = h('span', { class: 'chip' }, `${i + 2}. ${t.name}`, h('span', { class: 'chip-ms' }, formatSeconds(e.ms)));
      setTeamColor(chip, t.color);
      return chip;
    })
    .filter(Boolean);
  if (!b.queueMode) return h('div', { class: 'lockout-list line-list' }, 'Also buzzed:', chips);
  return h('div', { class: 'lockout-list line-list' },
    'Next in line:',
    chips.length ? chips : h('span', { class: 'muted' }, 'nobody yet'),
    h('span', { class: 'muted small line-note' },
      b.open ? 'Buzzers stay open: more teams can get in line (L stops that).' : 'Buzzers locked: nobody else can get in line.'),
  );
}

/** "Hidden on the projector" + show/hide buttons (settings "hide question" / "hide answer options"). */
function visibilityRow(pq, type) {
  const s = S.admin.settings;
  const badge = (text) => h('span', { class: 'badge warn' }, text);
  const parts = [];
  if (pq.hidden) {
    parts.push(badge('Question hidden on the projector'), actionBtn('question.show', 'Show question', 'Q', { cls: 'btn-primary' }));
  } else {
    if (pq.optionsHidden) parts.push(badge('Answer options hidden on the projector'), actionBtn('options.show', 'Show options', 'Q', { cls: 'btn-primary' }));
    else if (s.hideOptions && type === 'multiple_choice' && !pq.revealed) parts.push(actionBtn('options.hide', 'Hide options', null, { cls: 'btn-ghost btn-small' }));
    if (s.hideQuestion && !pq.revealed) parts.push(actionBtn('question.hide', 'Hide question', null, { cls: 'btn-ghost btn-small' }));
  }
  return parts.length ? h('div', { class: 'btn-row visibility' }, parts) : null;
}

function renderQuestion(g) {
  const card = $('#questionCard');
  const a = S.admin;
  if (g.status === 'finished' || !a.questions.length) {
    card.classList.add('hidden');
    return;
  }
  card.classList.remove('hidden');
  if (isEditing(card)) return;
  const q = a.question;
  const index = a.currentIndex;
  const jump = h('select', {
    class: 'jump',
    'aria-label': 'Jump to question',
    onchange: (e) => {
      e.target.blur();
      cmd('nav.goto', { index: Number(e.target.value) });
    },
  },
    index < 0 ? h('option', { value: '', selected: true, disabled: true }, 'Jump to question…') : null,
    a.questions.map((x, i) => h('option', { value: i, selected: i === index }, `${x.number}. [${TYPE_SHORT[x.type]}] ${x.text}`)),
  );
  const nav = h('div', { class: 'btn-row nav' },
    actionBtn('nav.prev', '◀ Prev', 'P', { disabled: index <= 0 }),
    actionBtn('nav.next', index < 0 ? 'Start quiz ▶' : 'Next ▶', 'N', { cls: 'btn-primary', disabled: index >= a.questions.length - 1 }),
    jump,
  );
  if (!q) {
    fill(card, 
      h('div', { class: 'card-title' }, 'Question'),
      h('p', { class: 'muted' }, g.status === 'lobby' ? 'The quiz has not started yet. Press "Start quiz" once all teams have joined.' : 'No question on screen - pick one.'),
      nav,
    );
    return;
  }
  const revealed = Boolean(g.question?.revealed);
  fill(card,
    h('div', { class: 'card-title' },
      h('span', {}, `Question ${index + 1} / ${a.questions.length}`),
      h('span', { class: 'grow' }),
      h('span', { class: `type-badge t-${q.type}` }, TYPE_LABEL[q.type]),
      q.type !== 'feud' ? h('span', { class: 'badge' }, `${q.points} pts`) : null,
    ),
    g.question ? visibilityRow(g.question, q.type) : null,
    h('div', { class: 'q-admin-text' }, q.text),
    q.imageUrl ? h('img', { class: 'q-admin-img', src: q.imageUrl, alt: '' }) : null,
    q.type === 'multiple_choice'
      ? h('ol', { class: 'mc-list' }, q.options.map((o, i) => h('li', { class: o.isCorrect ? 'correct' : '' }, h('b', {}, `${'ABCDEFGH'[i]}  `), o.text, o.isCorrect ? '  ✓' : '')))
      : null,
    q.type === 'open' ? h('div', { class: 'admin-answer' }, h('span', { class: 'label' }, 'Answer: '), q.answer) : null,
    h('div', { class: 'btn-row' },
      q.type === 'feud'
        ? actionBtn('answer.reveal', 'Reveal remaining answers', 'A')
        : revealed
          ? actionBtn('answer.hide', 'Hide answer again')
          : actionBtn('answer.reveal', 'Reveal answer', 'A', { cls: 'btn-primary' }),
      revealed && q.type !== 'feud' ? h('span', { class: 'badge ok' }, 'Answer visible on the projector') : null,
    ),
    nav,
  );
}

function renderFeud(g) {
  const card = $('#feudCard');
  const q = g.question;
  const a = S.admin.question;
  if (g.status !== 'running' || !q || q.type !== 'feud' || !a) {
    card.classList.add('hidden');
    return;
  }
  card.classList.remove('hidden');
  const slots = q.feud?.slots ?? []; // (no slots while the question is hidden on the projector)
  const winner = feudBuzzWinner(g);
  const teamChip = (team) => {
    const chip = h('span', { class: 'chip' }, team?.name ?? 'removed team');
    if (team) setTeamColor(chip, team.color);
    return chip;
  };

  const rows = a.options.map((o, i) => {
    const slot = slots[i] ?? { state: 'hidden' };
    const key = String(i + 1);
    let who = null;
    let actions;
    if (slot.state === 'hidden') {
      actions = [
        winner
          ? actionBtn('feud.answer', `✓ ${winner.name}`, key, { args: { position: i }, cls: 'btn-success btn-small', title: `${winner.name} named this answer: reveal it, +${o.points} points` })
          : null,
        actionBtn('feud.show', 'Show', winner ? null : key, { args: { position: i }, cls: 'btn-ghost btn-small', title: 'Reveal this answer without points' }),
      ];
    } else if (slot.state === 'scored') {
      who = teamChip(teamById(g, slot.teamId));
      actions = actionBtn('feud.hide', 'Undo', null, { args: { position: i }, cls: 'btn-ghost btn-small', title: 'Hide the answer again and take the points back' });
    } else {
      who = h('span', { class: 'muted small' }, '(shown, no points)');
      actions = actionBtn('feud.hide', 'Hide', null, { args: { position: i }, cls: 'btn-ghost btn-small', title: 'Hide the answer again' });
    }
    return h('div', { class: `feud-row s-${slot.state}` },
      h('span', { class: 'num' }, key),
      h('span', { class: 'txt' }, o.text, who ? ' ' : null, who),
      h('span', { class: 'p' }, String(o.points)),
      h('span', { class: 'acts' }, actions),
    );
  });

  const found = slots.filter((s) => s.state !== 'hidden').length;
  fill(card,
    h('div', { class: 'card-title' }, h('span', {}, 'Family Feud board'), h('span', { class: 'muted' }, `${found} / ${a.options.length} on the board`)),
    h('p', { class: 'hint' },
      winner
        ? `${winner.name} buzzed. On the board: click their answer. Not on the board: Wrong (W) - then ${g.buzzer.queueMode ? 'the next team in line answers' : 'everybody can buzz again'}.`
        : 'Each buzz = one answer. Click the answer the team named (or press its number); wrong answers: W.',
    ),
    h('div', { class: 'feud-rows' }, rows),
    h('div', { class: 'btn-row' }, actionBtn('feud.revealAll', 'Reveal remaining answers', 'A', { disabled: found === a.options.length })),
  );
}

// ---- Rejoin requests ------------------------------------------------------------------------

const seenRejoinRequests = new Set();
/** "A phone wants to play as team X" - allow or deny. */
function renderRejoin(g) {
  const card = $('#rejoinCard');
  const requests = S.admin.rejoinRequests ?? [];
  for (const r of requests) {
    if (seenRejoinRequests.has(r.id)) continue;
    seenRejoinRequests.add(r.id);
    toast(`A phone wants to rejoin as "${r.teamName}" - allow or deny it on the Game tab.`);
    try {
      navigator.vibrate?.([60, 60, 60]);
    } catch {
      /* not supported */
    }
  }
  card.classList.toggle('hidden', !requests.length);
  if (!requests.length) return;
  fill(card,
    h('div', { class: 'card-title' }, 'Rejoin requests'),
    h('p', { class: 'hint' }, 'A phone wants to play as an existing team (e.g. after its battery died). Only allow it if that team asked for it.'),
    requests.map((r) => {
      const team = teamById(g, r.teamId);
      const chip = h('span', { class: 'chip' }, r.teamName);
      if (team) setTeamColor(chip, team.color);
      return h('div', { class: 'rejoin-row' },
        h('span', { class: 'grow' }, 'New phone for ', chip),
        actionBtn('rejoin.allow', 'Allow', null, { args: { requestId: r.id }, cls: 'btn-success btn-small' }),
        actionBtn('rejoin.deny', 'Deny', null, { args: { requestId: r.id }, cls: 'btn-ghost btn-small' }),
      );
    }),
  );
}

function renderTeams(g) {
  const card = $('#teamsCard');
  const quick = g.question?.points || 10;
  const ranked = rankTeams(g.teams);
  fill(card, 
    h('div', { class: 'card-title' }, `Teams (${g.teams.length}/${g.maxTeams})`),
    ranked.length
      ? h('div', { class: 'team-list' },
          ranked.map((t) => {
            const row = h('div', { class: `team-row${t.online ? '' : ' offline'}` },
              h('span', { class: 'team-swatch' }),
              h('span', { class: 'team-name' }, h('span', { class: `online-dot ${t.online ? 'on' : 'off'}`, title: t.online ? 'Online' : 'Offline' }), t.name),
              h('span', { class: 'team-score' }, String(t.score)),
              h('span', { class: 'team-actions' },
                actionBtn('score.adjust', `+${quick}`, null, { args: { teamId: t.id, amount: quick }, cls: 'btn-small', title: `Give ${quick} points` }),
                actionBtn('score.adjust', `−${quick}`, null, { args: { teamId: t.id, amount: -quick }, cls: 'btn-small', title: `Deduct ${quick} points` }),
                h('button', { type: 'button', class: 'btn btn-small btn-ghost', title: 'More…', onclick: () => teamMenu(t.id) }, '⋯'),
              ),
            );
            setTeamColor(row, t.color);
            return row;
          }),
        )
      : h('p', { class: 'muted' }, `No teams yet. Players join at ${g.joinUrl}`),
  );
}

async function teamMenu(teamId) {
  const team = teamById(S.game, teamId);
  if (!team) return;
  const choice = await openDialog({
    title: team.name,
    body: h('p', { class: 'muted' }, `${team.score} points · ${team.online ? 'online' : 'offline'}`),
    buttons: [
      { label: 'Mark correct', class: 'btn-success', value: 'correct' },
      { label: 'Mark wrong', class: 'btn-danger', value: 'wrong' },
      { label: 'Adjust score…', value: 'adjust' },
      { label: 'Rename…', value: 'rename' },
      { label: 'Remove team', class: 'btn-ghost', value: 'kick' },
    ],
  });
  if (choice === 'correct') {
    if (S.game.question?.type === 'feud') feudAnswerFor(team);
    else cmd('judge.correct', { teamId });
  } else if (choice === 'wrong') cmd('judge.wrong', { teamId });
  else if (choice === 'adjust') adjustDialog(team);
  else if (choice === 'rename') renameDialog(team);
  else if (choice === 'kick' && (await confirmDialog(`Remove "${team.name}" from the game? Their phone is disconnected and the name becomes free again.`, { okLabel: 'Remove', danger: true }))) {
    cmd('team.kick', { teamId });
  }
}

/** Family Feud without buzzing: which answer did this team name? */
async function feudAnswerFor(team) {
  const options = S.admin.question?.options ?? [];
  const slots = S.game.question?.feud?.slots ?? [];
  const open = options.map((o, i) => ({ o, i })).filter(({ i }) => (slots[i]?.state ?? 'hidden') === 'hidden');
  if (!open.length) return toast('All answers are already on the board.');
  const position = await openDialog({
    title: `Which answer did ${team.name} name?`,
    body: h('p', { class: 'muted' }, 'It flips on the board and the team gets its points.'),
    buttons: [
      ...open.map(({ o, i }) => ({ label: `${i + 1}. ${o.text} (${o.points})`, class: 'btn-success', value: i })),
      { label: 'Cancel', class: 'btn-ghost', value: null },
    ],
  });
  if (position !== null) cmd('feud.answer', { position, teamId: team.id });
}

function adjustDialog(team) {
  const amount = h('input', { type: 'number', min: -10000, max: 10000, value: '', placeholder: 'e.g. 5 or -5', required: true });
  const note = h('input', { type: 'text', maxlength: 200, placeholder: 'e.g. best costume' });
  openDialog({
    title: `Adjust score - ${team.name}`,
    body: h('div', {}, h('label', {}, 'Points (negative to deduct)', amount), h('label', {}, 'Note (optional, shown in the score log)', note)),
    buttons: [
      { label: 'Cancel', class: 'btn-ghost', value: null },
      { label: 'Apply', class: 'btn-primary', value: true },
    ],
    onSubmit: async () => {
      const res = await sendCmd('score.adjust', { teamId: team.id, amount: Number(amount.value), note: note.value });
      if (!res.ok) throw new Error(res.error);
    },
  });
}

function renameDialog(team) {
  const name = h('input', { type: 'text', maxlength: 24, value: team.name, required: true });
  openDialog({
    title: 'Rename team',
    body: h('label', {}, 'Team name', name),
    buttons: [
      { label: 'Cancel', class: 'btn-ghost', value: null },
      { label: 'Rename', class: 'btn-primary', value: true },
    ],
    onSubmit: async () => {
      const res = await sendCmd('team.rename', { teamId: team.id, name: name.value });
      if (!res.ok) throw new Error(res.error);
    },
  });
}

function renderLog() {
  const log = S.admin.scoreLog;
  fill($('#logCard'), 
    h('div', { class: 'card-title' }, 'Score log'),
    log.length
      ? h('ul', { class: 'log-list' },
          log.map((e) =>
            h('li', {},
              h('span', { class: `amt ${e.amount < 0 ? 'neg' : 'pos'}` }, formatPoints(e.amount)),
              ' ',
              h('b', {}, e.teamName),
              h('span', { class: 'muted' }, ` · ${REASON_LABEL[e.reason] ?? e.reason}${e.questionNumber ? ` · Q${e.questionNumber}` : ''}${e.note ? ` · ${e.note}` : ''}`),
            ),
          ),
        )
      : h('p', { class: 'muted' }, 'No points awarded yet.'),
  );
}

let settingsGameId = null;
let liveSettings = null;
function renderSettings(g) {
  const card = $('#settingsCard');
  if (settingsGameId !== g.id) {
    settingsGameId = g.id;
    liveSettings = settingsFields(S.admin.settings, (partial) => cmd('game.settings', { settings: partial }));
    fill(card, 
      h('div', { class: 'card-title' }, 'Settings (this game)'),
      h('div', { class: 'settings-grid' }, liveSettings.nodes),
      h('div', { class: 'btn-row' }, actionBtn('sound.test', 'Test projector sound', null, { title: 'Plays two sounds on the projector' })),
    );
  } else if (!isEditing(card)) {
    liveSettings.set(S.admin.settings);
  }
}

// ---- Live projector preview ----------------------------------------------------------------------

function updatePreview() {
  const hidden = storage.get(PREVIEW_KEY) === true;
  const iframe = $('#previewIframe');
  $('#previewFrame').classList.toggle('hidden', hidden);
  $('#previewToggle').textContent = hidden ? 'Show' : 'Hide';
  if (hidden) {
    if (iframe.getAttribute('src')) iframe.removeAttribute('src'); // stops its connection
  } else if (!iframe.getAttribute('src')) {
    iframe.src = '/display?preview=1';
  }
}
$('#previewToggle').addEventListener('click', () => {
  storage.set(PREVIEW_KEY, !(storage.get(PREVIEW_KEY) === true));
  updatePreview();
});

// ---- History -------------------------------------------------------------------------------------------

async function loadHistory() {
  const panel = $('#tab-history');
  try {
    const games = await api('GET', '/api/admin/games');
    const fmt = (d) => (d ? new Date(d).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '–');
    fill(panel, 
      h('div', { class: 'card' },
        h('div', { class: 'card-title' }, 'Past games'),
        games.length
          ? h('div', { class: 'table-wrap' },
              h('table', { class: 'history' },
                h('thead', {}, h('tr', {}, ['Started', 'Quiz', 'Code', 'Status', 'Final ranking'].map((x) => h('th', {}, x)))),
                h('tbody', {},
                  games.map((gm) =>
                    h('tr', {},
                      h('td', {}, fmt(gm.startedAt ?? gm.createdAt)),
                      h('td', {}, gm.quizTitle),
                      h('td', {}, gm.code),
                      h('td', {}, gm.status),
                      h('td', {}, gm.teams.length ? gm.teams.map((t, i) => `${i + 1}. ${t.name} (${t.score})`).join('   ') : '–'),
                    ),
                  ),
                ),
              ),
            )
          : h('p', { class: 'muted' }, 'No games played yet.'),
      ),
    );
  } catch (err) {
    toast(err.message, 'error');
  }
}

// ---- Quizzes ---------------------------------------------------------------------------------------------

async function loadQuizzes() {
  try {
    quizzes = await api('GET', '/api/admin/quizzes');
  } catch (err) {
    toast(err.message, 'error');
  }
  startPanelSig = null;
  renderGame();
}

const editor = createQuizEditor($('#tab-quizzes'), {
  getSession: () => session,
  onQuizzesChanged: (list) => {
    quizzes = list;
    startPanelSig = null;
    renderGame();
  },
});

// ---- Public address check ------------------------------------------------------------------------------------

/**
 * The QR code and the join link use PUBLIC_BASE_URL from .env. When the admin
 * page is open at another address, that setting is most likely wrong - e.g.
 * .env was edited but the container only restarted (`docker compose restart`
 * doesn't re-read .env; `docker compose up -d` does).
 */
function checkPublicUrl() {
  const box = $('#urlWarning');
  const configured = session.publicBaseUrl;
  const here = location.origin;
  const pair = `${configured} ${here}`;
  if (!configured || configured === here || storage.get(URL_WARNING_KEY) === pair) {
    box.classList.add('hidden');
    return;
  }
  fill(box,
    h('div', { class: 'card-title' }, 'Check the address in the QR code'),
    h('p', {}, 'The QR code and the join link send phones to ', h('strong', {}, configured), ', but this page is open at ', h('strong', {}, here), '.'),
    h('p', { class: 'muted' },
      'If the phones should use ', h('strong', {}, here), ': on the server, set ', h('code', {}, `PUBLIC_BASE_URL=${here}`),
      ' in .env and run ', h('code', {}, 'docker compose up -d'), ' (a plain restart does not re-read .env). Then reload the projector page.'),
    h('div', { class: 'btn-row' },
      h('button', {
        type: 'button',
        class: 'btn btn-small',
        onclick: () => {
          storage.set(URL_WARNING_KEY, pair);
          box.classList.add('hidden');
        },
      }, 'Ignore - the QR address is intended'),
    ),
  );
  box.classList.remove('hidden');
}

// ---- Start -------------------------------------------------------------------------------------------------

(async () => {
  try {
    session = await api('GET', '/api/admin/session');
    checkPublicUrl();
  } catch (err) {
    toast(err.message, 'error');
  }
  await loadQuizzes();
  const fromHash = location.hash.slice(1);
  showTab(['game', 'quizzes', 'history'].includes(fromHash) ? fromHash : 'game');
})();
