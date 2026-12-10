// Projector view. Read-only: it renders whatever state the server broadcasts and
// plays effects ("fx" events). It never sends commands. Socket.IO reconnects
// automatically; on reconnect the server sends the full state again.
//
// Each screen is a small "view" object { el, update(game) }: it is built once
// when the screen changes and then patched on every state update, so CSS
// animations (card flips, banners) only play when something actually changes.

import { io } from '/socket.io/socket.io.esm.min.js';
import { $, confetti, fitText, formatSeconds, h, icon, rankTeams, setTeamColor, storage } from './common.js';
import { sounds } from './sounds.js';
import { startSnow } from './snow.js';

const params = new URLSearchParams(location.search);
const PREVIEW = params.has('preview'); // small live preview inside the admin page
const KEY_STORE = 'xmasquiz.displayKey';

// The projector link contains ?key=... - remember it and hide it from the address bar.
let displayKey = params.get('key');
if (displayKey) {
  storage.set(KEY_STORE, displayKey);
  history.replaceState(null, '', PREVIEW ? '/display?preview=1' : '/display');
} else {
  displayKey = storage.get(KEY_STORE) ?? '';
}

const stage = $('#stage');
const screenEl = $('#screen');
const fxLayer = $('#fx');
let state = null;
let current = { key: null, view: null };

// ---- Stage scaling (fixed 1920x1080 layout, letterboxed) -----------------------------
function fitStage() {
  const scale = Math.min(window.innerWidth / 1920, window.innerHeight / 1080);
  stage.style.setProperty('--scale', String(scale));
}
window.addEventListener('resize', fitStage);
fitStage();

buildLights();

if (PREVIEW) {
  document.body.classList.add('preview');
  $('#startOverlay').remove();
} else {
  startSnow($('#snow'));
  $('#startBtn').addEventListener('click', () => {
    sounds.unlock(); // browsers only allow audio after a click
    $('#startOverlay').remove();
    document.documentElement.requestFullscreen?.().catch(() => {});
  });
  // Hide the mouse pointer when it isn't moving.
  let cursorTimer = null;
  window.addEventListener('mousemove', () => {
    document.body.classList.remove('hide-cursor');
    clearTimeout(cursorTimer);
    cursorTimer = setTimeout(() => document.body.classList.add('hide-cursor'), 2500);
  });
}

// ---- Connection ------------------------------------------------------------------------

const socket = io('/display', { auth: { key: displayKey } });
let offlineTimer = null;

socket.on('connect', () => {
  clearTimeout(offlineTimer);
  $('#connBadge').classList.add('hidden');
});
socket.on('disconnect', showOffline);
socket.on('connect_error', (err) => {
  if (err.message === 'unauthorized') {
    $('#authError').classList.remove('hidden');
    $('#startOverlay')?.remove();
    return;
  }
  showOffline();
});
function showOffline() {
  clearTimeout(offlineTimer);
  offlineTimer = setTimeout(() => $('#connBadge').classList.remove('hidden'), 1000);
}

socket.on('state', (s) => {
  state = s;
  render();
});
socket.on('fx', handleFx);

// ---- Rendering --------------------------------------------------------------------------

function screenKey(g) {
  if (!g) return 'idle';
  if (g.status === 'finished') return `podium:${g.id}`;
  if (g.status === 'lobby' || g.screen === 'lobby') return `lobby:${g.id}`;
  if (g.screen === 'scoreboard') return `scoreboard:${g.id}`;
  if (g.question) return `question:${g.id}:${g.question.id}:${g.question.type}`;
  return `between:${g.id}`;
}

const VIEWS = { idle: IdleView, lobby: LobbyView, scoreboard: ScoreboardView, podium: PodiumView, question: QuestionView, between: BetweenView };

function render() {
  const g = state?.game ?? null;
  const key = screenKey(g);
  if (key !== current.key) {
    const view = VIEWS[key.split(':')[0]](g);
    screenEl.replaceChildren(view.el);
    current = { key, view };
  }
  current.view.update(g);
}

const teamById = (g, id) => g?.teams.find((t) => t.id === id) ?? null;

/** Shows the image of a question (or hides the wrapper). */
function setImage(wrap, url) {
  const img = wrap.querySelector('img');
  if (url) {
    if (img.getAttribute('src') !== url) img.src = url;
    wrap.classList.remove('hidden');
  } else {
    wrap.classList.add('hidden');
    img.removeAttribute('src');
  }
}

const imageBox = () => h('div', { class: 'q-image hidden' }, h('img', { alt: '' }));
const afterLayout = (fn) => requestAnimationFrame(() => requestAnimationFrame(fn));

// ---- Idle / between --------------------------------------------------------------------

function IdleView() {
  const el = h('section', { class: 'view view-idle' },
    icon('tree', 'idle-tree'),
    h('h1', { class: 'title-xl' }, 'Christmas Quiz'),
    h('p', { class: 'subtitle' }, 'Waiting for the quiz master to start a game…'),
  );
  return { el, update() {} };
}

function BetweenView() {
  const title = h('h1', { class: 'title-xl' });
  const el = h('section', { class: 'view view-between' },
    icon('gift', 'idle-tree'),
    title,
    h('p', { class: 'subtitle' }, 'Get ready for the next question…'),
  );
  return { el, update: (g) => (title.textContent = g.quizTitle) };
}

// ---- Lobby -------------------------------------------------------------------------------

function LobbyView() {
  const title = h('h1', { class: 'lobby-title' });
  const qr = h('img', { class: 'qr', alt: 'QR code to join the game' });
  const host = h('strong', { class: 'join-host' });
  const tiles = h('div', { class: 'code-tiles' });
  const count = h('span', { class: 'teams-count' });
  const chips = h('div', { class: 'team-chips' });
  const waiting = h('div', { class: 'waiting-teams' }, 'Waiting for the first team to join…');
  const el = h('section', { class: 'view view-lobby' },
    h('header', { class: 'lobby-head' }, icon('star'), title, icon('star')),
    h('div', { class: 'lobby-main' },
      h('div', { class: 'qr-card' }, qr, h('div', { class: 'qr-caption' }, 'Scan to join')),
      h('div', { class: 'join-steps' },
        h('div', { class: 'join-step' }, h('span', { class: 'step-num' }, '1'), h('span', {}, 'Open ', host)),
        h('div', { class: 'join-step' }, h('span', { class: 'step-num' }, '2'), h('span', {}, 'Enter the game code')),
        tiles,
        h('div', { class: 'join-step' }, h('span', { class: 'step-num' }, '3'), h('span', {}, 'Pick a team name & color')),
      ),
    ),
    h('footer', { class: 'lobby-teams' }, h('div', { class: 'teams-label' }, 'Teams', count), chips, waiting),
  );
  const known = new Map(); // teamId -> chip element

  return {
    el,
    update(g) {
      title.textContent = g.quizTitle;
      host.textContent = g.joinHost;
      if (tiles.dataset.code !== g.code) {
        tiles.dataset.code = g.code;
        tiles.replaceChildren(...[...g.code].map((c) => h('span', { class: 'code-tile' }, c)));
        qr.src = `/api/qr.svg?code=${encodeURIComponent(g.code)}`;
      }
      count.textContent = `${g.teams.length} / ${g.maxTeams}`;
      const ids = new Set(g.teams.map((t) => t.id));
      for (const [id, chip] of known) {
        if (!ids.has(id)) {
          chip.remove();
          known.delete(id);
        }
      }
      for (const t of g.teams) {
        let chip = known.get(t.id);
        if (!chip) {
          chip = h('span', { class: 'team-chip pop' });
          known.set(t.id, chip);
        }
        chip.textContent = t.name;
        setTeamColor(chip, t.color);
        chip.classList.toggle('offline', !t.online);
        chips.append(chip); // (re)appending keeps join order
      }
      waiting.classList.toggle('hidden', g.teams.length > 0);
    },
  };
}

// ---- Question -----------------------------------------------------------------------------

function QuestionView(g0) {
  const type = g0.question.type;
  const quizEl = h('div', { class: 'q-quiz' });
  const countEl = h('div', { class: 'q-count' });
  const pointsEl = h('div', { class: 'q-points' });
  const textEl = h('h1', { class: 'q-text' });
  const body = h('div', { class: `q-body q-body-${type}` });
  const footer = h('footer', { class: 'q-footer' });
  // Shown instead of text and body while the host keeps the question hidden.
  const concealed = h('div', { class: 'q-concealed' },
    icon('gift', 'concealed-icon'),
    h('div', { class: 'concealed-text' }, 'Get ready…'),
  );
  const el = h('section', { class: `view view-question type-${type}` },
    h('header', { class: 'q-top' }, quizEl, countEl, pointsEl),
    concealed,
    textEl,
    body,
    footer,
  );
  const bodyView = type === 'multiple_choice' ? McBody(body) : type === 'open' ? OpenBody(body) : FeudBody(body);
  const footerView = Footer(footer);
  let lastText = null;
  let wasHidden = null;

  return {
    el,
    update(g) {
      const q = g.question;
      quizEl.replaceChildren(icon('star'), h('span', {}, g.quizTitle));
      countEl.replaceChildren('Question ', h('b', {}, String(g.questionNumber)), ` / ${g.questionCount}`);
      pointsEl.textContent = type === 'feud' ? 'Family Feud' : `${q.points} ${q.points === 1 ? 'point' : 'points'}`;
      el.classList.toggle('concealed', q.hidden);
      // The question appears with an animation when the host shows it.
      if (wasHidden && !q.hidden) {
        el.classList.remove('appear');
        void el.offsetWidth;
        el.classList.add('appear');
      }
      wasHidden = q.hidden;
      if (!q.hidden) {
        if (q.text !== lastText) {
          lastText = q.text;
          textEl.textContent = q.text;
          afterLayout(() => fitText(textEl, { max: type === 'feud' ? 62 : 76, min: 34 }));
        }
        bodyView.update(g, q);
      }
      footerView.update(g);
    },
  };
}

function McBody(body) {
  const img = imageBox();
  const list = h('div', { class: 'options' });
  body.append(img, list);
  let signature = null;
  return {
    update(g, q) {
      setImage(img, q.imageUrl);
      body.classList.toggle('with-image', Boolean(q.imageUrl));
      // While the choices are hidden, only the empty tiles (A, B, C...) are shown.
      const options = q.options ?? q.optionLabels.map((label) => ({ label, text: '' }));
      const sig = JSON.stringify([q.optionsHidden, options.map((o) => o.text)]);
      if (sig !== signature) {
        const appear = signature !== null && !q.optionsHidden; // the host just showed the choices
        signature = sig;
        list.replaceChildren(
          ...options.map((o, i) =>
            h('div', { class: `opt${q.optionsHidden ? ' pending' : ''}${appear ? ' appear' : ''}`, style: { '--i': String(i) } },
              h('span', { class: 'opt-label' }, o.label),
              h('span', { class: 'opt-text' }, o.text),
            ),
          ),
        );
        afterLayout(() => list.querySelectorAll('.opt-text').forEach((t) => fitText(t, { max: 46, min: 24 })));
      }
      list.classList.toggle('revealed', q.revealed);
      [...list.children].forEach((optEl, i) => optEl.classList.toggle('correct', Boolean(q.options?.[i]?.correct)));
    },
  };
}

function OpenBody(body) {
  const img = imageBox();
  const placeholder = h('div', { class: 'open-placeholder', 'aria-hidden': 'true' }, '?');
  const answerText = h('div', { class: 'answer-text' });
  const answer = h('div', { class: 'answer-card hidden' }, h('div', { class: 'answer-label' }, 'Answer'), answerText);
  body.append(img, placeholder, answer);
  return {
    update(g, q) {
      setImage(img, q.imageUrl);
      body.classList.toggle('with-image', Boolean(q.imageUrl));
      const show = q.revealed && typeof q.answer === 'string';
      placeholder.classList.toggle('hidden', Boolean(q.imageUrl) || show);
      answer.classList.toggle('hidden', !show);
      if (show && answerText.textContent !== q.answer) {
        answerText.textContent = q.answer;
        afterLayout(() => fitText(answerText, { max: 84, min: 36 }));
      }
    },
  };
}

function FeudBody(body) {
  const board = h('div', { class: 'feud-board' });
  const img = imageBox();
  const side = h('aside', { class: 'feud-side hidden' }, img);
  body.append(board, side);
  let slots = [];

  function buildSlots(count) {
    const cols = count <= 4 ? 1 : 2;
    board.style.setProperty('--cols', String(cols));
    board.style.setProperty('--rows', String(Math.ceil(count / cols)));
    slots = Array.from({ length: count }, (_, i) => {
      const text = h('span', { class: 'slot-text' });
      const points = h('span', { class: 'slot-points' });
      const el = h('div', { class: 'slot instant' },
        h('div', { class: 'slot-inner' },
          h('div', { class: 'slot-front' }, h('span', { class: 'slot-num' }, String(i + 1))),
          h('div', { class: 'slot-back' }, text, points),
        ),
      );
      return { el, text, points, key: 'hidden' };
    });
    board.replaceChildren(...slots.map((s) => s.el));
    // Slots revealed before this screen was built appear without the flip animation.
    afterLayout(() => slots.forEach((s) => s.el.classList.remove('instant')));
  }

  return {
    update(g, q) {
      const f = q.feud;
      if (f.slots.length !== slots.length) buildSlots(f.slots.length);
      f.slots.forEach((s, i) => {
        const slot = slots[i];
        // The points box of a found answer has the color of the team that found it.
        const team = s.teamId ? teamById(g, s.teamId) : null;
        const key = `${s.state}:${s.text ?? ''}:${s.points}:${team?.color ?? ''}`;
        if (slot.key === key) return;
        slot.key = key;
        slot.el.classList.toggle('revealed', s.state !== 'hidden');
        slot.el.classList.toggle('shown', s.state === 'shown');
        slot.el.classList.toggle('scored', Boolean(team));
        if (team) setTeamColor(slot.el, team.color);
        if (s.state !== 'hidden') {
          slot.text.textContent = s.text;
          slot.points.textContent = String(s.points);
          afterLayout(() => fitText(slot.text, { max: 46, min: 22 }));
        }
      });
      setImage(img, q.imageUrl);
      side.classList.toggle('hidden', !q.imageUrl);
    },
  };
}

/**
 * Next to the banner of the team that's answering: the teams that buzzed after
 * it, in order, with their reaction times. Shows at most 3 rows.
 *  - Queue mode: "Next in line" - they answer next (shown the whole time).
 *  - Single buzzer: "Also buzzed" - so those teams see they were 2nd, 3rd...
 */
function linePanel(g, b) {
  const entries = (b.queue ?? []).map((e) => ({ ...e, team: teamById(g, e.teamId) })).filter((e) => e.team);
  const shown = entries.length > 3 ? entries.slice(0, 2) : entries;
  const rows = shown.map((e, i) => {
    const row = h('li', { class: 'team-chip' },
      h('span', { class: 'line-pos' }, String(i + 2)),
      h('span', { class: 'line-name' }, e.team.name),
      e.ms != null ? h('span', { class: 'line-ms' }, formatSeconds(e.ms)) : null,
    );
    setTeamColor(row, e.team.color);
    return row;
  });
  if (entries.length > shown.length) rows.push(h('li', { class: 'line-more' }, `+${entries.length - shown.length} more`));
  return h('div', { class: 'line' },
    h('div', { class: 'line-title' }, b.queueMode ? 'Next in line' : 'Also buzzed'),
    rows.length
      ? h('ol', { class: 'line-list' }, rows)
      : h('div', { class: 'line-empty' }, b.open ? 'Buzz to get in line!' : 'Nobody'),
  );
}

/**
 * Bottom area: who buzzed or the buzzer state. Rebuilt only when it changes;
 * the panel next to the banner (linePanel) updates on its own, so a late buzz
 * doesn't replay the banner animation.
 */
function Footer(el) {
  let key = null;
  let slot = null; // container for the line panel (only next to a banner)
  let slotKey = null;
  return {
    update(g) {
      const q = g.question;
      const b = g.buzzer;
      let next;
      let build;
      if (b?.winner) {
        const t = teamById(g, b.winner.teamId);
        const points = b.winner.points ?? q?.points;
        const correct = b.judged === 'correct';
        next = `winner:${b.winner.teamId}:${b.judged}:${points}:${t?.name}:${t?.color}:${b.winner.first}`;
        build = () => {
          let sub;
          if (correct) sub = [icon('check'), `Correct!${points ? `  +${points}` : ''}`];
          else if (b.winner.first === false) sub = [icon('bell'), 'your turn!']; // queue mode: next in line
          else sub = [icon('bell'), `buzzed first!${b.winner.ms != null ? `  ·  ${formatSeconds(b.winner.ms)}` : ''}`];
          const banner = h('div', { class: `banner${correct ? ' correct' : ''}` },
            h('div', { class: 'banner-main' }, t?.name ?? '?'),
            h('div', { class: 'banner-sub' }, sub),
          );
          if (t) setTeamColor(banner, t.color);
          slot = h('div', { class: 'line-slot' });
          return h('div', { class: 'footer-row' }, banner, slot);
        };
      } else {
        const lockedOut = (b?.lockedOut ?? []).map((id) => teamById(g, id)).filter(Boolean);
        next = `buzz:${b?.open}:${q?.revealed}:${lockedOut.map((t) => `${t.id}/${t.name}`).join(',')}`;
        build = () => {
          slot = null;
          const parts = [];
          if (b?.open) parts.push(h('div', { class: 'pill open' }, icon('bell'), 'Buzzers open - buzz now!'));
          else if (!q?.revealed) parts.push(h('div', { class: 'pill locked' }, icon('lock'), 'Get ready to buzz…'));
          if (lockedOut.length) {
            parts.push(
              h('div', { class: 'lockouts' }, 'Already answered:', lockedOut.map((t) => {
                const chip = h('span', { class: 'team-chip' }, t.name);
                setTeamColor(chip, t.color);
                return chip;
              })),
            );
          }
          return h('div', { class: 'buzz-status' }, parts);
        };
      }
      if (next !== key) {
        key = next;
        slotKey = null;
        el.replaceChildren(build());
      }
      if (slot) {
        // Queue mode: while the question is open. Single buzzer: once another team buzzed too.
        const queue = b.queue ?? [];
        const show = b.judged !== 'correct' && (b.queueMode || queue.length > 0);
        const nextSlot = show
          ? `${b.queueMode}:${b.open}:${queue.map((e) => `${e.teamId}/${e.ms}/${teamById(g, e.teamId)?.name}/${teamById(g, e.teamId)?.color}`).join(',')}`
          : '';
        if (nextSlot !== slotKey) {
          slotKey = nextSlot;
          slot.replaceChildren(...(show ? [linePanel(g, b)] : []));
        }
      }
    },
  };
}

// ---- Scoreboard ---------------------------------------------------------------------------

function ScoreboardView() {
  const list = h('div', { class: 'score-list' });
  const hint = h('footer', { class: 'join-hint' });
  const el = h('section', { class: 'view view-scoreboard' },
    h('h1', { class: 'title-l' }, icon('trophy'), 'Scoreboard'),
    list,
    hint,
  );
  const rows = new Map(); // teamId -> { el, rank, name, fill, value }
  return {
    el,
    update(g) {
      const ranked = rankTeams(g.teams);
      const max = Math.max(1, ...ranked.map((t) => t.score));
      list.style.setProperty('--rows', String(Math.max(ranked.length, 4)));
      const ids = new Set(ranked.map((t) => t.id));
      for (const [id, row] of rows) {
        if (!ids.has(id)) {
          row.el.remove();
          rows.delete(id);
        }
      }
      for (const t of ranked) {
        let row = rows.get(t.id);
        if (!row) {
          row = {
            rank: h('span', { class: 'score-rank' }),
            name: h('span', { class: 'score-name' }),
            fill: h('span', { class: 'score-fill' }),
            value: h('span', { class: 'score-value' }),
          };
          row.el = h('div', { class: 'score-row' }, row.rank, row.name, h('span', { class: 'score-bar' }, row.fill), row.value);
          rows.set(t.id, row);
        }
        row.rank.textContent = `${t.place}.`;
        row.name.textContent = t.name;
        row.value.textContent = String(t.score);
        row.value.classList.toggle('negative', t.score < 0);
        row.el.classList.toggle('first', t.place === 1 && t.score > 0);
        setTeamColor(row.el, t.color);
        list.append(row.el);
        const width = `${Math.max(0, (t.score / max) * 100)}%`;
        afterLayout(() => row.fill.style.setProperty('--w', width)); // animate from the previous width
      }
      hint.textContent = g.status === 'finished' ? '' : `Join: ${g.joinHost} · code ${g.code}`;
    },
  };
}

// ---- Podium -----------------------------------------------------------------------------

function PodiumView() {
  const el = h('section', { class: 'view view-podium' });
  let signature = null;
  return {
    el,
    update(g) {
      const ranked = rankTeams(g.teams);
      const sig = JSON.stringify(ranked.map((t) => [t.id, t.name, t.score, t.color]));
      if (sig === signature) return;
      const firstBuild = signature === null;
      signature = sig;

      const winners = ranked.filter((t) => t.place === 1);
      const title = !ranked.length
        ? 'Thanks for playing!'
        : winners.length > 1
          ? `It's a tie: ${winners.map((t) => t.name).join(' & ')}!`
          : `${winners[0].name} wins!`;
      const top = ranked.slice(0, 3);
      const order = [top[1], top[0], top[2]]; // 2nd - 1st - 3rd
      const podium = h('div', { class: 'podium' },
        order.map((t, i) => {
          if (!t) return null;
          const slot = ['p2', 'p1', 'p3'][i];
          const block = h('div', { class: 'podium-block' },
            h('span', { class: 'podium-rank' }, String(t.place)),
            h('span', { class: 'podium-score' }, `${t.score} pts`),
          );
          setTeamColor(block, t.color);
          return h('div', { class: `podium-place ${slot}` }, h('div', { class: 'podium-name' }, t.name), block);
        }),
      );
      const rest = h('div', { class: 'podium-rest' }, ranked.slice(3).map((t) => h('span', {}, `${t.place}. ${t.name} (${t.score})`)));
      el.replaceChildren(h('h1', { class: 'podium-title' }, title), podium, rest);
      if (firstBuild) setTimeout(() => confetti(fxLayer, { count: 180 }), 900);
    },
  };
}

// ---- Effects --------------------------------------------------------------------------------

function addFx(node, ms) {
  fxLayer.append(node);
  setTimeout(() => node.remove(), ms);
}

function handleFx(fx) {
  const g = state?.game;
  const team = teamById(g, fx.teamId);
  // Sound follows the game setting (admin mute button); the sound test always plays.
  const soundOn = !PREVIEW && (fx.type === 'test' || (g ? g.sound : true));
  const play = (name) => soundOn && sounds.play(name);

  switch (fx.type) {
    case 'buzz': {
      // Queue mode: a team got in line behind the one that's answering - softer.
      if (fx.position > 1) {
        play('queue');
        break;
      }
      play('buzz');
      if (team) {
        const flash = h('div', { class: 'fx-flash' });
        setTeamColor(flash, team.color);
        addFx(flash, 800);
      }
      break;
    }
    case 'correct': {
      play('correct');
      addFx(
        h('div', { class: 'fx-center' },
          h('div', { class: 'fx-circle ok' }, icon('check')),
          h('div', { class: 'fx-label' }, 'Correct!'),
          fx.points ? h('div', { class: 'fx-points' }, `+${fx.points}`) : null,
        ),
        1700,
      );
      confetti(fxLayer, { count: 90, colors: team ? [team.color, '#f5c84c', '#ffffff'] : undefined });
      break;
    }
    case 'wrong': {
      if (g?.question?.type === 'feud') {
        play('strike');
        addFx(h('div', { class: 'fx-x' }, icon('x')), 1550);
      } else {
        play('wrong');
        addFx(
          h('div', { class: 'fx-center' },
            h('div', { class: 'fx-circle bad' }, icon('x')),
            h('div', { class: 'fx-label' }, 'Wrong!'),
            fx.points ? h('div', { class: 'fx-points' }, String(fx.points)) : null,
          ),
          1600,
        );
      }
      break;
    }
    case 'ding': {
      // Family Feud: a team found an answer - the card flips, the team gets its points.
      play('ding');
      if (team) {
        const label = h('div', { class: 'fx-team' }, team.name);
        setTeamColor(label, team.color);
        addFx(h('div', { class: 'fx-center fx-low' }, label, fx.points ? h('div', { class: 'fx-points' }, `+${fx.points}`) : null), 1900);
        confetti(fxLayer, { count: 70, colors: [team.color, '#f5c84c', '#ffffff'] });
      }
      break;
    }
    case 'reveal':
    case 'revealAll':
    case 'options':
    case 'scoreboard':
      play('reveal');
      break;
    case 'open':
      play('open');
      break;
    case 'join':
    case 'newgame':
      play('join');
      break;
    case 'question':
      play('question');
      break;
    case 'fanfare':
      play('fanfare');
      break;
    case 'test':
      play('ding');
      setTimeout(() => play('buzz'), 800);
      addFx(h('div', { class: 'fx-center' }, h('div', { class: 'fx-text' }, sounds.ready ? 'Sound check' : 'Click the projector page to enable sound')), 2200);
      break;
    default:
      break;
  }
}

// ---- Decoration: a string of fairy lights along the top edge ----------------------------------

function buildLights() {
  const count = 26;
  const step = 1920 / count;
  let wire = 'M0 4';
  let bulbs = '';
  for (let i = 0; i < count; i++) {
    const x = i * step;
    wire += ` Q ${x + step / 2} 34 ${x + step} 4`;
    const cx = x + step / 2;
    bulbs +=
      `<g class="bulb c${i % 4} d${i % 5}" transform="translate(${cx.toFixed(1)} 19)">` +
      '<rect x="-4" y="-2" width="8" height="8" rx="2" fill="#2d4a3e"/><ellipse cx="0" cy="15" rx="7" ry="10"/></g>';
  }
  $('#lights').innerHTML = `<svg viewBox="0 0 1920 60" preserveAspectRatio="none"><path class="wire" d="${wire}"/>${bulbs}</svg>`;
}
