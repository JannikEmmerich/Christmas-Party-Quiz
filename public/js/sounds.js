// Sound effects, synthesized with the Web Audio API: no audio files to download,
// no licensing issues, works offline. Tweak the recipes below to taste.
//
// Custom files: put e.g. ding.mp3 or strike.mp3 into the `sounds/` folder of the
// app (see sounds/README.md); they replace the synthesized version of that sound.
//
// Browsers only allow audio after a user interaction, so the projector shows a
// "click to start" overlay that calls unlock().

let ctx = null;
let master = null;
let noiseBuffer = null;
const custom = new Map(); // name -> AudioBuffer

function setup() {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return false;
  ctx = new AudioCtx();
  const compressor = ctx.createDynamicsCompressor();
  compressor.threshold.value = -12;
  compressor.ratio.value = 4;
  master = ctx.createGain();
  master.gain.value = 0.9;
  master.connect(compressor).connect(ctx.destination);
  // One second of white noise, reused for "whoosh" and sleigh-bell sounds.
  noiseBuffer = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
  const data = noiseBuffer.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  return true;
}

async function loadCustomSounds() {
  try {
    const res = await fetch('/sounds/index.json', { cache: 'no-cache' });
    if (!res.ok) return;
    const files = await res.json();
    await Promise.all(
      Object.entries(files).map(async ([name, url]) => {
        try {
          const audio = await fetch(url);
          custom.set(name, await ctx.decodeAudioData(await audio.arrayBuffer()));
        } catch {
          /* unreadable file - keep the synthesized sound */
        }
      }),
    );
  } catch {
    /* offline or no custom sounds */
  }
}

// ---- Building blocks ------------------------------------------------------------------

/** Plucked/bell-like tone: fast attack, exponential decay. */
function pluck(type, freq, t, dur, gain = 0.25, dest = master) {
  const o = ctx.createOscillator();
  const g = ctx.createGain();
  o.type = type;
  o.frequency.setValueAtTime(freq, t);
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(gain, t + 0.008);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(g).connect(dest);
  o.start(t);
  o.stop(t + dur + 0.05);
}

/** Sustained tone with an optional pitch glide. */
function held(type, freq, t, dur, { gain = 0.2, attack = 0.01, release = 0.06, toFreq = null, dest = master } = {}) {
  const o = ctx.createOscillator();
  const g = ctx.createGain();
  o.type = type;
  o.frequency.setValueAtTime(freq, t);
  if (toFreq) o.frequency.exponentialRampToValueAtTime(toFreq, t + dur);
  g.gain.setValueAtTime(0.0001, t);
  g.gain.linearRampToValueAtTime(gain, t + attack);
  g.gain.setValueAtTime(gain, t + Math.max(attack, dur - release));
  g.gain.linearRampToValueAtTime(0.0001, t + dur);
  o.connect(g).connect(dest);
  o.start(t);
  o.stop(t + dur + 0.05);
}

function lowpass(freq) {
  const f = ctx.createBiquadFilter();
  f.type = 'lowpass';
  f.frequency.value = freq;
  f.connect(master);
  return f;
}

function noise(t, dur, { gain = 0.2, type = 'highpass', freq = 6000, toFreq = null, q = 1 } = {}) {
  const src = ctx.createBufferSource();
  src.buffer = noiseBuffer;
  const filter = ctx.createBiquadFilter();
  filter.type = type;
  filter.frequency.setValueAtTime(freq, t);
  if (toFreq) filter.frequency.exponentialRampToValueAtTime(toFreq, t + dur);
  filter.Q.value = q;
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(gain, t + 0.01);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  src.connect(filter).connect(g).connect(master);
  src.start(t);
  src.stop(t + dur + 0.05);
}

/** Bell: a few inharmonic partials with different decay times. */
function bell(freq, t, gain = 0.3, decay = 1.6) {
  pluck('sine', freq, t, decay, gain);
  pluck('sine', freq * 2, t, decay * 0.6, gain * 0.45);
  pluck('sine', freq * 2.76, t, decay * 0.4, gain * 0.25);
  pluck('sine', freq * 5.4, t, decay * 0.2, gain * 0.12);
}

// ---- The sounds ----------------------------------------------------------------------------

const NOTE = { G4: 392, C5: 523.25, E5: 659.25, G5: 783.99, A5: 880, C6: 1046.5, D6: 1174.66, E6: 1318.51, G6: 1567.98, B6: 1975.53 };

const SYNTHS = {
  /** A team buzzed in: punchy two-tone game-show beep. */
  buzz(t) {
    const f = lowpass(4000);
    held('square', 880, t, 0.1, { gain: 0.16, dest: f });
    held('square', 1318.5, t + 0.1, 0.32, { gain: 0.16, dest: f });
    held('sine', 440, t, 0.42, { gain: 0.18 });
  },

  /** Correct answer: bright rising arpeggio. */
  correct(t) {
    [NOTE.C5, NOTE.E5, NOTE.G5, NOTE.C6].forEach((f, i) => pluck('triangle', f, t + i * 0.09, i === 3 ? 1.1 : 0.5, 0.3));
    pluck('sine', NOTE.C6 * 2, t + 0.3, 0.9, 0.08);
  },

  /** Wrong answer: descending "wah-wah". */
  wrong(t) {
    const f = lowpass(1400);
    held('sawtooth', 233, t, 0.3, { gain: 0.22, toFreq: 220, dest: f });
    held('sawtooth', 196, t + 0.32, 0.65, { gain: 0.22, toFreq: 165, dest: f });
  },

  /** Family Feud: an answer flips on the board. */
  ding(t) {
    bell(NOTE.E6, t, 0.32, 1.8);
    bell(NOTE.E6 * 1.5, t + 0.002, 0.08, 1.2);
  },

  /** Family Feud wrong answer (the big X): harsh, distorted buzzer. */
  strike(t) {
    const shaper = ctx.createWaveShaper();
    const curve = new Float32Array(256);
    for (let i = 0; i < 256; i++) {
      const x = (i / 255) * 2 - 1;
      curve[i] = Math.tanh(x * 4);
    }
    shaper.curve = curve;
    const f = ctx.createBiquadFilter();
    f.type = 'lowpass';
    f.frequency.value = 2200;
    shaper.connect(f).connect(master);
    held('square', 98, t, 0.95, { gain: 0.22, dest: shaper });
    held('square', 103.5, t, 0.95, { gain: 0.22, dest: shaper });
    held('sawtooth', 196, t, 0.95, { gain: 0.12, dest: shaper });
  },

  /** End of the game: brass-like fanfare. */
  fanfare(t) {
    const f = lowpass(2600);
    const notes = [
      [NOTE.G4, 0, 0.12],
      [NOTE.G4, 0.14, 0.12],
      [NOTE.G4, 0.28, 0.12],
      [NOTE.C5, 0.44, 0.55],
      [NOTE.E5, 1.0, 0.22],
      [NOTE.G5, 1.24, 1.1],
    ];
    for (const [freq, start, dur] of notes) {
      held('sawtooth', freq, t + start, dur, { gain: 0.14, attack: 0.03, release: 0.12, dest: f });
      held('sawtooth', freq * 1.005, t + start, dur, { gain: 0.08, attack: 0.03, release: 0.12, dest: f });
    }
    [NOTE.C5, NOTE.E5, NOTE.G5].forEach((freq) => held('triangle', freq, t + 1.24, 1.1, { gain: 0.08, release: 0.5 }));
    bell(NOTE.C6 * 2, t + 1.24, 0.06, 1.6);
  },

  /** A team joined the lobby: sleigh bells. */
  join(t) {
    for (let i = 0; i < 6; i++) noise(t + i * 0.07, 0.09, { gain: 0.12, freq: 7000 });
    bell(NOTE.B6 * 1.33, t + 0.05, 0.05, 0.6);
  },

  /** Queue mode: a team got in line behind the one that's answering - a short, soft double blip. */
  queue(t) {
    const f = lowpass(2600);
    held('square', 660, t, 0.07, { gain: 0.09, dest: f });
    held('square', 990, t + 0.09, 0.12, { gain: 0.09, dest: f });
  },

  /** Buzzers opened: short rising "whoop". */
  open(t) {
    held('sine', 520, t, 0.16, { gain: 0.16, toFreq: 1040 });
    held('triangle', 1040, t + 0.15, 0.1, { gain: 0.1 });
  },

  /** Answer revealed: shimmering chime. */
  reveal(t) {
    [NOTE.E6, NOTE.G6, NOTE.B6].forEach((f, i) => pluck('sine', f, t + i * 0.06, 1.2, 0.16));
    pluck('triangle', NOTE.E5, t, 0.9, 0.12);
  },

  /** New question on screen: soft whoosh. */
  question(t) {
    noise(t, 0.45, { gain: 0.14, type: 'bandpass', freq: 400, toFreq: 4000, q: 0.8 });
    pluck('sine', NOTE.G5, t + 0.25, 0.6, 0.08);
  },
};

export const sounds = {
  /** Call from a click handler (browser autoplay policy). */
  unlock() {
    if (!ctx && !setup()) return;
    if (ctx.state === 'suspended') ctx.resume();
    if (!custom.size) loadCustomSounds();
  },

  get ready() {
    return Boolean(ctx) && ctx.state === 'running';
  },

  play(name) {
    if (!ctx || ctx.state !== 'running') return;
    const t = ctx.currentTime + 0.01;
    const buffer = custom.get(name);
    if (buffer) {
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.connect(master);
      src.start(t);
      return;
    }
    SYNTHS[name]?.(t);
  },
};
