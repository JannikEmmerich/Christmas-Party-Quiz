// Small helpers shared by all pages. No framework: plain DOM.
// Security note: h() puts strings into text nodes, never into innerHTML, so
// team names and question texts can never inject markup.

export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

/**
 * Creates an element: h('button', { class: 'btn', onclick: fn, dataset: {...} }, 'Text', childNode)
 * - strings/numbers become text nodes (XSS-safe)
 * - `style` takes an object; keys starting with "--" are CSS custom properties
 * - on* keys with functions become event listeners
 */
export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') el.className = value;
      else if (key === 'style') {
        for (const [prop, v] of Object.entries(value)) {
          if (prop.startsWith('--')) el.style.setProperty(prop, v);
          else el.style[prop] = v;
        }
      } else if (key === 'dataset') Object.assign(el.dataset, value);
      else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value);
      else if (key === 'value' || key === 'checked' || key === 'selected' || key === 'indeterminate') el[key] = value;
      else if (value === true) el.setAttribute(key, '');
      else el.setAttribute(key, String(value));
    }
  }
  append(el, children);
  return el;
}

/** Replaces the children of `el`; like h(), skips null/false and turns strings into text nodes. */
export function fill(el, ...children) {
  el.replaceChildren();
  append(el, children);
  return el;
}

function append(el, children) {
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

/** Black or white text, whichever is more readable on the given background color. */
export function readableTextColor(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex ?? '');
  if (!m) return '#ffffff';
  const n = parseInt(m[1], 16);
  const channel = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const lum = 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
  return lum > 0.4 ? '#1a1305' : '#ffffff';
}

/** Sets --team / --team-text on an element for team-colored styling. */
export function setTeamColor(el, color) {
  el.style.setProperty('--team', color);
  el.style.setProperty('--team-text', readableTextColor(color));
}

/**
 * Shrinks the font size of `el` until its content fits its box (needs a fixed/max size).
 * Heavy fonts with a tight line-height stick out of their line boxes by a few
 * pixels, so a little vertical overflow is tolerated - real overflow is at least
 * a whole extra line.
 */
export function fitText(el, { max, min, step = 2 }) {
  let size = max;
  const overflows = () =>
    el.scrollHeight > el.clientHeight + Math.ceil(size * 0.25) || el.scrollWidth > el.clientWidth + 2;
  el.style.fontSize = `${size}px`;
  while (size > min && overflows()) {
    size -= step;
    el.style.fontSize = `${size}px`;
  }
  return size;
}

export const formatSeconds = (ms) => (typeof ms === 'number' ? `${(ms / 1000).toFixed(2)} s` : '');

export const formatPoints = (n) => `${n > 0 ? '+' : ''}${n}`;

/** localStorage that never throws (private mode, blocked storage...). */
export const storage = {
  get(key) {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? null : JSON.parse(raw);
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* storage unavailable */
    }
  },
  remove(key) {
    try {
      localStorage.removeItem(key);
    } catch {
      /* storage unavailable */
    }
  },
};

/** Team ranking with shared places for equal scores (1, 2, 2, 4). */
export function rankTeams(teams) {
  const sorted = [...teams].sort((a, b) => b.score - a.score || a.id - b.id);
  let place = 0;
  return sorted.map((t, i) => {
    if (i === 0 || t.score !== sorted[i - 1].score) place = i + 1;
    return { ...t, place };
  });
}

/** JSON fetch for the admin API. Redirects to the login page when the session expired. */
export async function api(method, url, body) {
  const options = { method, credentials: 'same-origin', headers: {} };
  if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(url, options);
  } catch {
    throw new Error('The server is not reachable.');
  }
  if (res.status === 401) {
    location.href = '/admin/login';
    throw new Error('Please log in again.');
  }
  const data = (res.headers.get('content-type') ?? '').includes('application/json') ? await res.json() : null;
  if (!res.ok) throw new Error(data?.error ?? `Request failed (${res.status}).`);
  return data;
}

/** Socket.IO emit with acknowledgement + timeout, as a promise. Resolves null on timeout. */
export function emitAck(socket, event, payload, timeoutMs = 8000) {
  return new Promise((resolve) => {
    socket.timeout(timeoutMs).emit(event, payload ?? {}, (err, res) => resolve(err ? null : res));
  });
}

// ---- Icons (static, trusted SVG markup) -----------------------------------------

const ICONS = {
  star: '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M12 2.5l2.9 6 6.6.9-4.8 4.6 1.2 6.5L12 17.4l-5.9 3.1 1.2-6.5L2.5 9.4l6.6-.9z"/></svg>',
  tree:
    '<svg viewBox="0 0 64 64"><path fill="#f5c84c" d="M32 2l3.2 6.6 7.2 1-5.2 5 1.3 7.1L32 18.3l-6.5 3.4 1.3-7.1-5.2-5 7.2-1z"/><path fill="#2fa55a" d="M32 16L18 34h7L13 48h38L39 34h7z"/><rect x="27" y="48" width="10" height="9" rx="2" fill="#8d6e63"/><circle cx="27" cy="31" r="2.6" fill="#e53935"/><circle cx="37" cy="40" r="2.6" fill="#f5c84c"/><circle cx="24" cy="43" r="2.6" fill="#4dd0e1"/><circle cx="35" cy="27" r="2.2" fill="#fff"/></svg>',
  check: '<svg viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round" d="M4.5 12.5l5 5L19.5 7"/></svg>',
  x: '<svg viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" d="M6 6l12 12M18 6L6 18"/></svg>',
  lock: '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M7 10V7a5 5 0 0110 0v3h1.5A1.5 1.5 0 0120 11.5v8a1.5 1.5 0 01-1.5 1.5h-13A1.5 1.5 0 014 19.5v-8A1.5 1.5 0 015.5 10zm2 0h6V7a3 3 0 00-6 0z"/></svg>',
  bell: '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M12 22a2.5 2.5 0 002.4-2h-4.8a2.5 2.5 0 002.4 2zm7-5l-1.5-1.5V11a5.5 5.5 0 00-4.5-5.4V4.5a1 1 0 00-2 0v1.1A5.5 5.5 0 006.5 11v4.5L5 17v1h14z"/></svg>',
  gift: '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M20 7h-2.2A3 3 0 0012 3.8 3 3 0 006.2 7H4a1 1 0 00-1 1v3a1 1 0 001 1h7V7h2v5h7a1 1 0 001-1V8a1 1 0 00-1-1zM9 7a1 1 0 110-2c.9 0 1.6.9 2 2zm6 0h-2c.4-1.1 1.1-2 2-2a1 1 0 110 2zM4 13v7a1 1 0 001 1h6v-8zm9 8h6a1 1 0 001-1v-7h-7z"/></svg>',
  trophy: '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M18 3H6v2H3v3a4 4 0 004 4h.4A6 6 0 0011 15.9V19H8v2h8v-2h-3v-3.1a6 6 0 003.6-3.9h.4a4 4 0 004-4V5h-3zM5 8V7h1v3a2 2 0 01-1-2zm14 0a2 2 0 01-1 2V7h1z"/></svg>',
  snowflake:
    '<svg viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" d="M12 2v20M3.3 7l17.4 10M3.3 17L20.7 7M9 3.5L12 6l3-2.5M9 20.5l3-2.5 3 2.5M3 10.5l3.9.6L5.6 15M21 13.5l-3.9-.6 1.3-3.9M3.6 9l2.9 2.5-2.9 2.5M20.4 15l-2.9-2.5 2.9-2.5"/></svg>',
};

/** <span class="icon icon-NAME"> with an inline SVG icon. */
export function icon(name, className = '') {
  const span = document.createElement('span');
  span.className = `icon icon-${name} ${className}`.trim();
  span.setAttribute('aria-hidden', 'true');
  span.innerHTML = ICONS[name] ?? '';
  return span;
}

// ---- Confetti ---------------------------------------------------------------------

const CONFETTI_COLORS = ['#f5c84c', '#e53935', '#2fa55a', '#ffffff', '#4dd0e1', '#f06292'];

/** Drops `count` confetti pieces over `container` (position: relative/absolute/fixed). */
export function confetti(container, { count = 80, colors = CONFETTI_COLORS, fall = null } = {}) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const height = fall ?? container.clientHeight + 60;
  for (let i = 0; i < count; i++) {
    const piece = document.createElement('div');
    piece.className = 'confetti-piece';
    const s = piece.style;
    s.left = `${Math.random() * 100}%`;
    s.background = colors[i % colors.length];
    s.setProperty('--dx', `${(Math.random() - 0.5) * 300}px`);
    s.setProperty('--fall', `${height}px`);
    s.setProperty('--rot', `${(Math.random() - 0.5) * 1440}deg`);
    s.setProperty('--dur', `${2 + Math.random() * 1.6}s`);
    s.setProperty('--delay', `${Math.random() * 0.4}s`);
    if (Math.random() < 0.4) s.borderRadius = '50%';
    container.append(piece);
    setTimeout(() => piece.remove(), 4500);
  }
}

// ---- Toasts & dialogs (admin) ---------------------------------------------------------

export function toast(message, type = 'info', ms = 3200) {
  let box = $('#toasts');
  if (!box) {
    box = h('div', { id: 'toasts', class: 'toasts', 'aria-live': 'polite' });
    document.body.append(box);
  }
  const el = h('div', { class: `toast toast-${type}`, role: type === 'error' ? 'alert' : 'status' }, message);
  box.append(el);
  setTimeout(() => el.classList.add('out'), ms);
  setTimeout(() => el.remove(), ms + 450);
}

/**
 * Opens a modal <dialog>. `body` is a node; `buttons` = [{ label, class, value }].
 * Resolves with the clicked button's value (null when closed with Esc).
 * `onSubmit(value)` may return false (or a promise of false) to keep the dialog open.
 */
export function openDialog({ title, body, buttons = [{ label: 'OK', class: 'btn-primary', value: true }], wide = false, onSubmit }) {
  return new Promise((resolve) => {
    const form = h('form', { method: 'dialog' });
    const dialog = h('dialog', { class: `modal${wide ? ' wide' : ''}` }, form);
    const errorEl = h('p', { class: 'error', role: 'alert' });
    form.append(
      h('div', { class: 'modal-head' },
        h('h2', {}, title),
        h('button', { type: 'button', class: 'btn btn-ghost btn-icon', 'aria-label': 'Close', onclick: () => dialog.close() }, icon('x')),
      ),
      h('div', { class: 'modal-body' }, body, errorEl),
      h('div', { class: 'modal-foot' },
        buttons.map((b) =>
          h('button', { type: b.value === null ? 'button' : 'submit', class: `btn ${b.class ?? ''}`, value: String(b.value), dataset: { idx: String(buttons.indexOf(b)) }, onclick: b.value === null ? () => dialog.close() : null }, b.label),
        ),
      ),
    );
    let result = null;
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const idx = e.submitter?.dataset.idx;
      const value = idx !== undefined ? buttons[Number(idx)].value : buttons.find((b) => b.value !== null)?.value;
      if (onSubmit) {
        errorEl.textContent = '';
        try {
          const keepOpen = (await onSubmit(value, form)) === false;
          if (keepOpen) return;
        } catch (err) {
          errorEl.textContent = err.message;
          return;
        }
      }
      result = value;
      dialog.close();
    });
    dialog.addEventListener('close', () => {
      dialog.remove();
      resolve(result);
    });
    document.body.append(dialog);
    dialog.showModal();
    const first = form.querySelector('.modal-body input, .modal-body textarea, .modal-body select');
    if (first) first.focus();
  });
}

export async function confirmDialog(message, { title = 'Are you sure?', okLabel = 'OK', danger = false } = {}) {
  const value = await openDialog({
    title,
    body: h('p', {}, message),
    buttons: [
      { label: 'Cancel', class: 'btn-ghost', value: null },
      { label: okLabel, class: danger ? 'btn-danger' : 'btn-primary', value: true },
    ],
  });
  return value === true;
}
