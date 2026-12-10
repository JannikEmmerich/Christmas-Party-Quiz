#!/usr/bin/env node
// Bot teams for testing: they join a game and buzz automatically (random delay)
// whenever the buzzers open. Great for testing simultaneous buzzes with a few
// real phones in the mix.
//
//   npm install                      # once, installs the dev dependency socket.io-client
//   npm run fake-teams -- --url https://quiz.example.com --code BRKNT --teams 4
//
// Options:
//   --url       base URL of the quiz           (default http://localhost:3000)
//   --code      game code from the projector   (required)
//   --teams     number of bot teams            (default 3)
//   --min-delay / --max-delay  reaction time in ms after the buzzers open (default 0 / 400)
//   --prefix    team name prefix               (default "Bot")
//
// Stop with Ctrl+C. The bots stay in the game as teams - kick them in the admin panel.

import { parseArgs } from 'node:util';
import { io } from 'socket.io-client';

const { values } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://localhost:3000' },
    code: { type: 'string' },
    teams: { type: 'string', default: '3' },
    'min-delay': { type: 'string', default: '0' },
    'max-delay': { type: 'string', default: '400' },
    prefix: { type: 'string', default: 'Bot' },
  },
});

if (!values.code) {
  console.error('Usage: npm run fake-teams -- --code <GAMECODE> [--url http://localhost:3000] [--teams 3]');
  process.exit(2);
}

const base = values.url.replace(/\/$/, '');
const count = Number(values.teams);
const minDelay = Number(values['min-delay']);
const maxDelay = Math.max(minDelay, Number(values['max-delay']));
const ack = (socket, event, payload) => new Promise((resolve) => socket.timeout(8000).emit(event, payload, (err, res) => resolve(err ? null : res)));

async function startBot(index) {
  const name = `${values.prefix} ${index + 1}`;
  const socket = io(`${base}/team`);
  let token = null;
  let teamId = null;
  let pending = false;

  socket.on('connect', async () => {
    if (token) {
      const res = await ack(socket, 'team:resume', { token });
      if (res?.ok) return console.log(`${name}: reconnected`);
    }
    const info = await ack(socket, 'team:lookup', { code: values.code });
    if (!info?.ok) return console.error(`${name}: ${info?.error ?? 'no answer'}`);
    const color = info.colors.filter((c) => !c.taken)[index % Math.max(1, info.colors.filter((c) => !c.taken).length)]?.hex;
    const res = await ack(socket, 'team:join', { code: values.code, name, color });
    if (!res?.ok) return console.error(`${name}: ${res?.error ?? 'no answer'}`);
    token = res.token;
    teamId = res.teamId;
    console.log(`${name}: joined as team #${teamId}`);
  });

  socket.on('state', (state) => {
    const b = state.game?.buzzer;
    if (!teamId || !b?.open || b.winner || b.lockedOut.includes(teamId) || pending) return;
    pending = true;
    const delay = minDelay + Math.random() * (maxDelay - minDelay);
    setTimeout(async () => {
      const res = await ack(socket, 'buzz', {});
      pending = false;
      console.log(`${name}: buzz after ${Math.round(delay)} ms -> ${res?.first ? 'FIRST!' : res?.ok ? `#${res.position}` : res?.reason ?? 'no answer'}`);
    }, delay);
  });

  socket.on('kicked', () => {
    console.log(`${name}: kicked`);
    socket.close();
  });
  socket.on('ended', () => {
    console.log(`${name}: game ended`);
    socket.close();
  });
  socket.on('disconnect', (reason) => console.log(`${name}: disconnected (${reason})`));
}

for (let i = 0; i < count; i++) await startBot(i);
console.log(`${count} bot team(s) started - open the buzzers in the admin panel. Ctrl+C to stop.`);
