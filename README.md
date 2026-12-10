# Christmas Party Quiz

A self-hosted, buzzer-based quiz for Christmas parties. You run the game from a
laptop or phone (**admin**), the questions appear on the beamer (**projector**),
and every team uses a phone as a **buzzer**. No accounts, no app installs, no
cloud services (except an optional Cloudflare Tunnel). Runs in Docker on a
Raspberry Pi, a mini PC or a small VPS.

- Three question types: **multiple choice**, **open questions**, **Family Feud**
  (board with flip animations; every buzz is one answer, points right away).
- Optional per game: **hide each question** (and the multiple-choice answer
  options) until you show it, and **open the buzzers automatically** once it's
  shown.
- Optional **buzz queue**: several teams can buzz, and they answer one after
  another in the order they buzzed.
- The **server** decides who buzzed first. Buzzing is in-memory and atomic, and
  feels instant over WebSockets, with a long-polling fallback.
- The projector view gets a festive theme (snow, fairy lights, red/green/gold),
  a QR-code lobby, a scoreboard and a podium. Sound effects are synthesized in
  the browser, so there are no audio files and no licensing issues.
- Phones survive screen locks and reloads (reconnect token), keep the screen on
  with the Screen Wake Lock API (HTTPS only), and vibrate. A new phone can
  **rejoin an existing team** once the admin allows it.
- Restarting the app mid-game resumes the current question with correct scores.
  Everything that matters is in PostgreSQL, including images, so one `pg_dump`
  backs up everything.

---

## Contents

1. [Architecture](#architecture)
2. [Quick start (try it locally)](#quick-start-try-it-locally)
3. [Setup on a fresh Linux server](#setup-on-a-fresh-linux-server)
4. [Configuration (.env)](#configuration-env)
5. [Start, stop, update, logs](#start-stop-update-logs)
6. [Building for ARM (Raspberry Pi)](#building-for-arm-raspberry-pi)
7. [HTTPS with nginx](#https-with-nginx)
8. [HTTPS with a Cloudflare Tunnel](#https-with-a-cloudflare-tunnel)
9. [Opening the views](#opening-the-views)
10. [Running the game](#running-the-game)
11. [Quiz JSON format, import & export](#quiz-json-format-import--export)
12. [Backup & restore](#backup--restore)
13. [Troubleshooting](#troubleshooting)
14. [Security](#security)
15. [Design decisions & assumptions](#design-decisions--assumptions)
16. [Project structure & development](#project-structure--development)

Before the party, work through the **[pre-party test checklist](docs/TEST-CHECKLIST.md)**.

---

## Architecture

```
 phones   /join  ──┐                                          ┌──────────────┐
 beamer   /display ┼── HTTPS ──> nginx or cloudflared ─ HTTP ─>│ app (Node.js)│── internal ──> PostgreSQL
 admin    /admin ──┘            (TLS ends here)                │ Express +    │   network     (volume pgdata)
                                                               │ Socket.IO    │
                                                               └──────────────┘
```

**Stack and why:**
- **Node.js 24 + Express 5 + Socket.IO 4**: Socket.IO gives WebSockets with an
  automatic HTTP long-polling fallback, heartbeats and auto-reconnect. That is
  exactly what you need through nginx, Cloudflare and flaky party Wi-Fi.
- **PostgreSQL + `pg`**, plain SQL, no ORM or query builder. The queries are
  simple and readable (`src/quizStore.js`, `src/gameStore.js`).
- **Plain HTML/CSS/JavaScript modules**: no framework and no build step. Socket.IO
  serves its own client file. The QR code is rendered as SVG on the server.
  There are no CDNs at runtime.
- **5 runtime dependencies**: `express`, `socket.io`, `pg`, `qrcode-generator`,
  `proxy-addr`. The image is about 65 MB compressed. The app uses about 80 MB of
  RAM and Postgres about 40 MB.

**How buzzing stays fair:** the live game state lives in memory inside one
`GameService` (`src/game.js`). A buzz is handled by a completely **synchronous**
function: "is the buzzer open and nobody first yet?" → "you are first". Node.js
runs one event handler at a time, so two near-simultaneous buzzes can never both
win, and buzzes while locked are simply ignored (no queue). Admin commands run
one at a time through a small promise queue, so a double-click can't award
points twice.

**What is persisted:**

| In memory only (lost on restart)                      | Written to PostgreSQL                                       |
|-------------------------------------------------------|-------------------------------------------------------------|
| who buzzed first, locked-out teams, open/locked state | games (status, current question, screen, settings)          |
| online/offline status of teams, open rejoin requests  | teams (name, color, hashed reconnect tokens - one per phone) |
|                                                       | every point change (`score_events`, scores = SUM)           |
|                                                       | per question: answer revealed, question/options shown, Feud board incl. who found which answer (`game_rounds`) |
|                                                       | quizzes, questions, options, images (`bytea`)               |

After a restart the game continues at the current question with the right
scores. The buzzers are locked until the host opens them again, and the phones
and the projector reconnect by themselves.

**Database schema** (`migrations/*.sql`, applied automatically at startup):
- `quizzes` 1─n `questions` 1─n `question_options`
  - Multiple choice: `is_correct`.
  - Family Feud: `points`, with `position` as the rank.
- `questions.image_id` → `images` (uuid, `bytea`, mime type).
- `games` → `teams` → `score_events`; also `games` → `game_rounds` (JSONB state per question).
- `team_tokens`: extra reconnect tokens of phones that rejoined a team (`002_team_tokens.sql`).
- Unique constraints:
  - the game code among active games;
  - only one active game at a time;
  - team name (case-insensitive) and color within a game;
  - one correct option per question.
- A composite FK makes sure a score event's team belongs to the same game.

**WebSocket API:** three namespaces, see the header of `src/sockets.js`.
- `/team` (`team:lookup`, `team:join`, `team:resume`, `team:rejoin`, `buzz`)
- `/display` (read-only `state` + `fx`)
- `/admin` (`cmd {action,...}` with acknowledgements)

The state sent to phones and the projector **never contains unrevealed answers**,
and a hidden question isn't sent at all (see `GameService.publicState()`).

---

## Quick start (try it locally)

Requires Docker with the Compose plugin.

```bash
cp .env.example .env
# edit .env: set ADMIN_PASSWORD, SESSION_SECRET, POSTGRES_PASSWORD and
#            PUBLIC_BASE_URL=http://localhost:3000
docker compose up -d --build
```

Open <http://localhost:3000/admin>, log in, click **Add the Christmas sample
quiz**, then **Start new game**. Click **Projector** and open the link in a second
window, then join from a phone browser or another browser window at
<http://localhost:3000>. On a phone in the same Wi-Fi, use your computer's IP
address: set `BIND_ADDRESS=0.0.0.0` and `PUBLIC_BASE_URL=http://<ip>:3000`.
(Over plain `http://` the phones can't keep their screens on - browsers only
allow that on HTTPS pages. Fine for testing; at the party use your HTTPS domain.)

---

## Setup on a fresh Linux server

Any 64-bit Linux with Docker works, e.g. Debian, Ubuntu or Raspberry Pi OS **64-bit**.

1. **Install Docker** (Engine and Compose plugin):
   ```bash
   curl -fsSL https://get.docker.com | sudo sh
   sudo usermod -aG docker $USER      # log out and in again afterwards
   docker compose version             # should print v2.x
   ```
2. **Get the code** onto the server (git clone, or copy the folder with `scp`/`rsync`):
   ```bash
   git clone <your-repo-url> christmas-quiz && cd christmas-quiz
   ```
3. **Configure**:
   ```bash
   cp .env.example .env
   openssl rand -hex 32      # -> SESSION_SECRET
   openssl rand -hex 16      # -> POSTGRES_PASSWORD
   nano .env                 # also set ADMIN_PASSWORD and PUBLIC_BASE_URL=https://quiz.example.com
   ```
   Use letters and digits for secrets (hex is perfect). A `$` in `.env` values
   needs single quotes.
4. **Start**:
   ```bash
   docker compose up -d --build
   docker compose ps                        # app and db: "healthy"
   curl http://127.0.0.1:3000/health        # {"status":"ok","db":"ok",...}
   ```
5. **Make it reachable over HTTPS**, using [nginx](#https-with-nginx) or a
   [Cloudflare Tunnel](#https-with-a-cloudflare-tunnel). Phones need HTTPS for
   the screen wake lock and the secure admin cookie.
6. **Add questions**: in the admin's Quizzes tab, or import the sample with one command:
   ```bash
   docker compose exec app node src/cli/import.js seed/christmas-quiz.json
   ```

Both containers use `restart: unless-stopped`, so they come back after a reboot.

---

## Configuration (.env)

| Variable | Default | Meaning |
|---|---|---|
| `ADMIN_PASSWORD` | (required) | Admin login, at least 8 characters. Changing it logs out all admin sessions. |
| `SESSION_SECRET` | (required) | At least 32 characters (`openssl rand -hex 32`). Signs the admin cookie and derives the projector link key. |
| `PUBLIC_BASE_URL` | `http://localhost:3000` | Public URL as the phones see it, e.g. `https://quiz.example.com`. Used for the QR code, the join URL and the origin check. No path, no trailing slash. The app refuses to start while it's still an `example.com` address. |
| `BIND_ADDRESS` | `127.0.0.1` | Host interface the app port is published on (`0.0.0.0` = all). |
| `APP_PORT` | `3000` | Host port. |
| `TRUST_PROXY` | `loopback,linklocal,uniquelocal` | Proxies allowed to set `X-Forwarded-*` ([Express syntax](https://expressjs.com/en/guide/behind-proxies.html)). The default covers nginx on the host and a cloudflared container. |
| `COOKIE_SECURE` | `auto` | `auto` = Secure flag when the request came via HTTPS (`X-Forwarded-Proto`); or `true`/`false`. |
| `SESSION_TTL_HOURS` | `24` | Admin login lifetime. |
| `MAX_UPLOAD_MB` | `5` | Max image size. |
| `MAX_IMPORT_MB` | `50` | Max quiz JSON import size (JSON can contain images). |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`. |
| `POSTGRES_DB` / `POSTGRES_USER` / `POSTGRES_PASSWORD` | `quiz` / `quiz` / (required) | Database credentials. The app gets them as `PGHOST/PGUSER/...`. |
| `DATABASE_URL` | (empty) | Optional connection string that overrides the above (e.g. external Postgres). |
| `CLOUDFLARE_TUNNEL_TOKEN` | (empty) | Only for the optional `cloudflared` service. |

The app refuses to start (with a clear log message) while `ADMIN_PASSWORD` or
`SESSION_SECRET` is missing, too short, or still the placeholder from
`.env.example`. After changing `.env`, run `docker compose up -d`. That
recreates the containers; a plain `restart` does not re-read `.env`.

---

## Start, stop, update, logs

```bash
docker compose up -d --build       # start (build if needed)
docker compose ps                  # status + health
docker compose logs -f app         # follow the app log (Ctrl+C to stop following)
docker compose restart app         # restart the app (a running game resumes)
docker compose stop                # stop everything (data stays)
docker compose down                # stop and remove the containers (data stays in the volume)
docker compose down -v             # DANGER: also deletes the database volume (all quizzes and games)
```

**Update to a new version:**
```bash
docker compose exec -T db pg_dump -U quiz -d quiz -Fc > backups/before-update.dump   # backup first
git pull                           # or copy the new files
docker compose up -d --build       # rebuilds the app; migrations run automatically
docker image prune -f              # optional: remove old images
```

The Postgres image is pinned to major version 17 (`postgres:17-alpine`). To
move to a newer major version later, do a dump and restore into a fresh volume;
don't just change the tag.

---

## Building for ARM (Raspberry Pi)

The images work on **amd64** and **arm64**. Use a 64-bit OS on the Raspberry Pi
(Raspberry Pi 3/4/5 with Raspberry Pi OS 64-bit).

- **Build on the Pi itself:** just run `docker compose up -d --build`. It builds
  natively for arm64.
- **Cross-build a multi-arch image** on a fast machine and push it to a registry:
  ```bash
  docker buildx create --name multiarch --use          # once (Docker Desktop: not needed)
  docker buildx build --platform linux/amd64,linux/arm64 \
    -t registry.example.com/christmas-quiz:latest --push .
  ```
  On the server, set `image: registry.example.com/christmas-quiz:latest` for the
  `app` service in `docker-compose.yml` (and remove `build: .`), then run
  `docker compose pull && docker compose up -d`.
- **Without a registry:** build a single-arch image into a file and copy it over:
  ```bash
  docker buildx build --platform linux/arm64 -t christmas-quiz:latest \
    --output type=docker,dest=christmas-quiz-arm64.tar .
  scp christmas-quiz-arm64.tar pi@raspberrypi:~
  ssh pi@raspberrypi 'docker load -i christmas-quiz-arm64.tar'
  ```
  Then use `docker compose up -d` on the Pi, without `--build`.

All npm dependencies are pure JavaScript. The `npm ci` stage of the Dockerfile
runs on the build machine's native platform, so cross-builds don't need slow
QEMU emulation.

---

## HTTPS with nginx

Use this when nginx runs on the same host. The app listens on `127.0.0.1:3000`
(from `BIND_ADDRESS` and `APP_PORT`).

1. Point the DNS record of `quiz.example.com` to the server. Get a certificate
   **before** enabling the site; the sample config references the certificate
   files, so `nginx -t` fails while they don't exist:
   ```bash
   sudo apt install nginx certbot python3-certbot-nginx
   sudo certbot certonly --nginx -d quiz.example.com
   ```
   If port 80 is not served by nginx, use `--standalone` instead of `--nginx`.
2. Copy the sample config, replace `quiz.example.com` with your domain, enable it and reload:
   ```bash
   sudo cp deploy/nginx/quiz.example.com.conf /etc/nginx/sites-available/quiz.example.com
   sudo nano /etc/nginx/sites-available/quiz.example.com
   sudo ln -s /etc/nginx/sites-available/quiz.example.com /etc/nginx/sites-enabled/
   sudo nginx -t && sudo systemctl reload nginx
   ```
3. Set `PUBLIC_BASE_URL=https://quiz.example.com` in `.env` and run `docker compose up -d`.

The config's WebSocket essentials, already in the sample:
- `proxy_http_version 1.1` plus the `Upgrade` and `Connection` headers (via the `map` block).
- `X-Forwarded-For` and `X-Forwarded-Proto` for real client IPs and the Secure cookie.
- `proxy_read_timeout 120s`, well above Socket.IO's 25-second ping interval, so
  idle connections aren't cut. The default ping interval is kept on purpose.
- `client_max_body_size 50m` for image uploads and quiz imports.

Behind nginx, browsers use a separate HTTP/1.1 connection for the WebSocket even
when HTTP/2 is on. That's normal.

---

## HTTPS with a Cloudflare Tunnel

An alternative to nginx that needs no open ports and no certificates on your server.

1. In the Cloudflare dashboard, go to **Zero Trust → Networks → Tunnels → Create
   a tunnel** (type *Cloudflared*). Name it and copy the **token** from the
   install command shown (the long string after `--token`).
2. Add a **Public Hostname**: `quiz.example.com` → service type **HTTP**, URL **`app:3000`**.
   The tunnel runs inside the Compose network, so `app` is the container name.
3. Put the token into `.env` as `CLOUDFLARE_TUNNEL_TOKEN=...` and set
   `PUBLIC_BASE_URL=https://quiz.example.com`.
4. Uncomment the `cloudflared` service in `docker-compose.yml` and run `docker compose up -d`.
5. Optional: remove the `ports:` section of `app`. The tunnel reaches it from inside.

**WebSocket notes:** WebSockets are enabled by default for Cloudflare zones
(dashboard → your domain → Network → WebSockets). Cloudflare closes idle
connections after 100 seconds, and Socket.IO pings every 25 seconds, so
connections stay open. Long-polling also works through the tunnel. The default
`TRUST_PROXY` trusts the cloudflared container, so client IPs in the logs and
rate limits are correct.

---

## Opening the views

| View | URL | Who |
|---|---|---|
| **Admin** | `https://quiz.example.com/admin` | you. Log in with `ADMIN_PASSWORD`; works on laptop and phone. |
| **Projector** | Admin → **Projector** button → open the link | the beamer PC. The link contains a secret key (`/display?key=...`). |
| **Teams** | `https://quiz.example.com` (or `/join`) | phones. Scan the QR code on the projector; it pre-fills the game code. |

**Projector:** open the link on the beamer computer and click **Start projector
view**. This enables sound (browsers block audio until a click) and fullscreen
(F11 also works). The key is removed from the address bar and remembered in that
browser. The projector is read-only and needs no login, but **don't share its
link with players**, because the lobby shows the game code. In a browser where
you're logged in as admin, plain `/display` works too. The admin page also shows
a small **live preview** of the projector.

---

## Running the game

**Before the party:**
1. Create a quiz in the Quizzes tab, or import a JSON file or the sample.
2. Click **Start new game** and choose the settings.
3. The projector shows the **join screen** with the QR code and game code, plus
   the joined teams. You can bring it back at any time (**Join screen**) for
   latecomers.

**A normal question (multiple choice or open):**

| Step | Key | What happens |
|---|---|---|
| Next question | **N** / **→** | Question appears; buzzers are **locked** (grey). |
| Show question | **Q** | Only with *Hide each question*: the projector shows "Get ready…" until you press Q. With *Hide the answer options*, the next Q shows the options A–D. |
| Open buzzers | **O** | Phones turn red: "BUZZ!" (automatic with *Open the buzzers automatically*, as soon as the question and its options are visible). |
| A team buzzes | (none) | Everybody else locks instantly; projector and admin show the team, big, with its reaction time. Teams that press a moment later are listed as *Also buzzed* (2nd, 3rd… with their times) and their phones show it - they don't get a turn. |
| Correct | **C** | Points for the team, buzzers locked, answer shown (setting). |
| Wrong | **W** | Optional penalty; the team is locked out; buzzers reopen for the others (setting). |
| Reveal answer | **A** | Correct option highlighted / answer shown (also shows a hidden question). Revealing locks the buzzers. |
| Reset buzzers | **R** | Clears who buzzed and all lock-outs, and reopens. |

**Family Feud round:** every buzz is **one** answer.
1. Press **N** (and **Q** if questions are hidden), then **O** (or let the buzzers
   open automatically). The board shows the numbered, hidden answers.
2. A team buzzes and names one answer:
   - **On the board:** click **✓ Team** next to that answer in the admin, or press
     its number **1–8**. The card flips (ding), the team gets that answer's points
     right away, and its points box on the board turns the team's color.
   - **Not on the board:** press **W**. A big red X, optional penalty.
3. Either way the buzzers reopen for **everybody**, the same team included
   (setting *Reopen the buzzers after a wrong answer*; with it off, press **O**).
   With *Family Feud: only one answer per team and question*, a team that has
   answered is locked out for the rest of the question.
4. When all answers are found, the buzzers lock. Or press **A** to reveal the
   remaining answers: they appear grey and give nobody points.

Fixing mistakes: **Undo** next to a found answer hides it again and takes the
points back; **Show** reveals an answer without points. A team that called out
an answer without buzzing: **⋯ → Mark correct** in the team list and pick the answer.

**Several teams can buzz (queue mode, setting):** a buzz no longer locks the
other teams. Everybody who buzzes gets in line, in buzz order. The projector
shows the team that's answering plus *Next in line*, and each phone shows its
place (#2, #3…) and vibrates when its turn comes.
- **Multiple choice / open:** **W** → that team is locked out and the next team
  in line answers. **C** → points; the rest of the line doesn't get a turn.
- **Family Feud:** after every answer, right (click it / **1–8**) or wrong (**W**),
  the next team in line answers. A team that has answered can buzz again to get
  back in line at the end (not with *only one answer per team*).
- The buzzers stay open while teams answer, so more teams can get in line.
  **L** stops that (the line stays), **O** lets teams in again, **R** clears the
  line and all lock-outs.

**Scores:**
- Quick **+N / −N** buttons per team.
- The **⋯** menu per team: mark correct or wrong without buzzing, adjust the
  score with a note, rename, or remove the team.
- Every change is listed in the **score log**.

Press **S** to toggle the scoreboard. **End game** shows the podium on the
projector and the final placement on every phone.

**Keyboard shortcuts** (Game tab; press **?** in the admin for the list):

| Key | Action |
|---|---|
| N / → | Next question |
| P / ← | Previous question |
| Q | Show the hidden question, then the hidden answer options |
| O / L / R | Open / lock / reset buzzers |
| C | Correct (multiple choice / open question) |
| W | Wrong |
| A | Reveal answer (Feud: reveal remaining answers) |
| 1–8 | Feud: the team that buzzed named answer #n (nobody buzzed: just show it) |
| S | Scoreboard on/off |
| M | Mute/unmute projector sound |

**Settings (per game, editable at any time):**

| Setting | Default |
|---|---|
| Maximum number of teams (up to 12, one per color) | 8 |
| Penalty points | 5 |
| Hide each question until I show it (Q) | off |
| Hide the answer options (multiple choice) until I show them (Q) | off |
| Open the buzzers automatically when the question is shown | off |
| Several teams can buzz: they answer one after another, in buzz order | off |
| Reopen the buzzers after a wrong answer (Family Feud: after every answer) | on |
| Deduct the penalty points for wrong answers | off |
| Family Feud: only one answer per team and question | off |
| Show the answer when marked correct | on |
| Sound effects on the projector (same as the 🔊 button) | on |

Hiding applies to questions you navigate to after switching it on. A question
you come back to keeps whatever you had shown.

**A phone dies or a team switches phones:** on the join page, after entering the
code, tap **Already playing? Rejoin your team** and pick the team. The admin gets
a **Rejoin requests** card (and a notification) with **Allow** / **Deny**. An
allowed phone plays for that team with the same score; the team's other phones
keep working too. Requests vanish if the phone disconnects or the game ends.

**Sounds:** all effects are synthesized (`public/js/sounds.js`):
- buzz, correct, wrong;
- Family Feud ding and strike (the big X);
- fanfare, team joined, whoosh, reveal.

To use your own audio files, drop them into `sounds/` (see `sounds/README.md`).
No rebuild is needed. Use **Settings → Test projector sound** to check the
speakers.

---

## Quiz JSON format, import & export

Export a quiz from the Quizzes tab (**Export JSON**); images are embedded as
data URIs. Import with **Import JSON…** (always creates a new quiz) or from the
command line:

```bash
docker compose exec app node src/cli/import.js /path/inside/container.json
# for a file on the host:
docker compose cp my-quiz.json app:/tmp/my-quiz.json
docker compose exec app node src/cli/import.js /tmp/my-quiz.json
```

The format is easy to write by hand:

```json
{
  "format": "christmas-quiz",
  "version": 1,
  "quiz": {
    "title": "Christmas Classics",
    "description": "optional",
    "questions": [
      {
        "type": "multiple_choice",
        "text": "Which country started the Christmas tree tradition?",
        "points": 10,
        "options": [
          { "text": "Germany", "correct": true },
          { "text": "England" },
          { "text": "Norway" }
        ]
      },
      { "type": "open", "text": "What is the name of the Grinch's dog?", "answer": "Max", "points": 10 },
      {
        "type": "feud",
        "text": "Name something you find under a Christmas tree.",
        "answers": [ { "text": "Presents", "points": 42 }, { "text": "Pine needles", "points": 18 }, { "text": "The cat", "points": 12 } ]
      }
    ]
  }
}
```

Rules:
- **Multiple choice:** 2–6 `options`, exactly one with `"correct": true`.
- **Open:** an `answer` is required.
- **Family Feud:** 3–8 `answers`, sorted by points automatically. A Feud question has no `points` field.
- `points`: 0–1000.
- Optional `"image": "data:image/png;base64,..."` (PNG, JPEG, GIF or WebP).
- Question text: up to 500 characters. Option and answer text: up to 200.

If a file is invalid, the error names the question number. The sample quiz is
`seed/christmas-quiz.json`.

---

## Backup & restore

Everything (quizzes, images, games, teams, scores) is in the database. Back up
with `pg_dump` in compressed custom format. Use `-T` so Docker doesn't mangle
the binary output.

```bash
mkdir -p backups
docker compose exec -T db pg_dump -U quiz -d quiz -Fc > backups/quiz-$(date +%F-%H%M).dump
```

If you changed `POSTGRES_USER` or `POSTGRES_DB`, use your values instead of `quiz`.

**Restore** into the running stack. This replaces the current data:
```bash
docker compose stop app
docker compose exec -T db pg_restore -U quiz -d quiz --clean --if-exists --no-owner < backups/quiz-2026-12-24-2300.dump
docker compose start app
```

**Restore on a new server:** set up `.env`, start only the database
(`docker compose up -d db`), run the `pg_restore` command above, then
`docker compose up -d`.

**Automatic daily backup** (crontab -e), keeping 14 days:
```cron
30 3 * * * cd /home/me/christmas-quiz && docker compose exec -T db pg_dump -U quiz -d quiz -Fc > backups/quiz-$(date +\%F).dump && find backups -name 'quiz-*.dump' -mtime +14 -delete
```

The JSON export of a quiz is a handy second backup of the questions.

---

## Troubleshooting

**Check first:** `docker compose ps` (both healthy?), `docker compose logs --tail=100 app`, and `https://quiz.example.com/health`.

**WebSockets through the proxy**
- Symptoms: the buzzer reacts slowly, "Reconnecting…" flickers, or the browser
  console shows `400`/`502` for `/socket.io/`. In DevTools, Network → filter
  "WS": you should see a `101 Switching Protocols` for `/socket.io/?EIO=4&transport=websocket`.
- nginx: you need `proxy_http_version 1.1` and both `Upgrade` and `Connection`
  headers (the `map` block must be in the `http` context, which sites-enabled
  files are). Reload with `sudo nginx -t && sudo systemctl reload nginx`.
- Timeouts: `proxy_read_timeout` must be longer than 25 seconds (the sample uses 120s).
- Cloudflare: make sure *Network → WebSockets* is on.
- Without working WebSockets, Socket.IO falls back to long-polling. It still
  works, just slightly slower.

**Mixed content / "blocked" requests**
- All app URLs are relative, so this only happens when `PUBLIC_BASE_URL` says
  `http://` while the site runs on `https://`. Then the QR code and the
  WebSocket origin are wrong. Set `PUBLIC_BASE_URL=https://...` and run
  `docker compose up -d`.
- The proxy must send `X-Forwarded-Proto: https`. The nginx sample does;
  Cloudflare does automatically.

**The QR code / join URL points to the wrong address** (example.com, localhost, an IP, http)
- Fix `PUBLIC_BASE_URL` in `.env` **on the server**, then run `docker compose up -d`
  (recreate; `restart` is not enough) and reload the projector page.
- The admin shows a *Check the address in the QR code* box when it's open at a
  different address than `PUBLIC_BASE_URL`.
- Check what the running container uses: `docker compose exec app printenv PUBLIC_BASE_URL`.
  The startup log prints it too: `... listening ... {"publicBaseUrl": ...}`.
- With an `example.com` address the app doesn't start at all;
  `docker compose logs app` says so.

**Database connection errors**
- The log says `Waiting for database (attempt n/30)`: the app retries for about
  a minute, then exits, and Docker restarts it. Check `docker compose logs db`.
- `password authentication failed`: Postgres sets the password only when the
  volume is **first created**. If you changed `POSTGRES_PASSWORD` later, either
  change it back, or update it in the database:
  ```bash
  docker compose exec db psql -U quiz -d quiz -c "ALTER USER quiz PASSWORD 'the-new-password';"
  docker compose up -d
  ```
- `/health` returns 503: the database isn't reachable. Buzzing keeps working
  from memory, but admin commands fail until the database is back. Fix it, then
  carry on; the game state is preserved.

**Admin login works but you're sent back to the login page**
- You're using plain `http://` (e.g. an IP address) with `COOKIE_SECURE=true`.
  Use `COOKIE_SECURE=auto`, or HTTPS.

**"This projector link is not valid"**
- `SESSION_SECRET` changed. Open the new link from the admin's **Projector** button.

**Phones can't join**
- Wrong code (codes are 5 letters, no vowels), the game is full (raise *Maximum
  number of teams*), the name or color is taken, or too many wrong codes (30 per
  10 minutes per IP address).

**No sound on the projector**
- Click **Start projector view** (browsers need a click).
- Check the 🔊 button and the computer's volume, then use **Test projector sound**.

**Phone screens go dark**
- The phones ask the browser to keep the screen on (Screen Wake Lock API: Chrome,
  Edge, Samsung Internet, Firefox, Safari 16.4+). Browsers only allow this on
  **HTTPS** pages, so it doesn't work when you test via `http://<ip>:3000`.
  Battery-saver modes can refuse it too. When the screen can't be kept on, the
  phone shows a hint to turn off auto-lock.
- Even if a screen locks, the buzzer reconnects to the same team when it's unlocked.

**A team lost its phone (battery, wrong tab, "Leave")**
- On another phone: open the join page, enter the code, tap **Already playing?
  Rejoin your team**, and pick the team. Then click **Allow** in the admin's
  *Rejoin requests* card.

**After an app restart, nobody can buzz**
- By design, buzzers are locked after a restart. Press **O**.

---

## Security

- **Admin:** password from `.env`, compared in constant time. Logins are
  rate-limited to 10 failures per IP per 15 minutes, with a small delay. The
  session is a signed (HMAC-SHA256), stateless cookie:
  - `HttpOnly`, `SameSite=Lax`, and `Secure` behind HTTPS;
  - expires after `SESSION_TTL_HOURS`;
  - invalidated when the password or secret changes.
  - State-changing requests and WebSocket handshakes from other origins are rejected.
- **Teams:**
  - Joining requires the 5-letter game code. Wrong codes are rate-limited per IP.
  - Reconnect tokens are random 192-bit values, stored only as SHA-256 hashes.
  - Team events are rate-limited per connection.
- **Projector:** needs the display key or an admin session. Unrevealed answers
  are never sent to the projector or the phones; they are filtered on the server.
- **Input:** every input is validated and normalized on the server:
  - lengths and ranges;
  - control and bidi characters stripped;
  - one correct answer per multiple-choice question.

  The pages render all user text as text, never as HTML, under a strict
  Content-Security-Policy (no inline scripts, no third-party sources).
- **Uploads:** at most `MAX_UPLOAD_MB`. The type is detected from the file's
  bytes (PNG, JPEG, GIF, WebP; no SVG). Images get random UUIDs.
- **Infrastructure:**
  - Postgres is on an internal Docker network with no published port.
  - The app runs as a non-root user, and its files are read-only for it.
  - The app port is bound to `127.0.0.1` by default.
- TLS and HSTS are handled by your proxy or tunnel.
- If you publish the app port directly on a LAN (`BIND_ADDRESS=0.0.0.0`) without
  a proxy, set `TRUST_PROXY=loopback`. Otherwise clients in private networks
  count as trusted proxies and could fake their IP address via
  `X-Forwarded-For`, which only weakens the rate limits.

---

## Design decisions & assumptions

Where the requirements left room, I chose the simplest sensible option:

1. **One game at a time.** The projector shows "the" game. Starting a new game
   ends the current one. Old games are never deleted (History tab).
2. **The projector link has a secret key**, so strangers who guess `/display`
   don't see the game code. It is derived from `SESSION_SECRET`; no extra setting.
3. **Game code:** 5 consonants, e.g. `BRKNT`. That's easy to read out, forms no
   accidental words, and gives 3.2 million combinations.
4. **Team colors are unique** within a game. There are 12 projector-friendly
   colors, so at most 12 teams.
5. **New question → buzzers locked**; the host opens them (O), unless *Open the
   buzzers automatically* is on. Then they open once the question - and, for
   multiple choice, its answer options - is visible, and only if the answer
   isn't revealed yet. **Reset (R)** clears lock-outs and reopens. **Revealing
   an answer locks the buzzers** and also shows a hidden question.
6. **"Correct" also reveals the answer** by default (setting).
7. **The wrong-answer penalty applies to all question types**, Family Feud included.
8. **Family Feud:**
   - Every buzz is one answer. A right answer gives its points to the team that
     buzzed immediately (score log: "Family Feud · Q3 · Presents"). The
     question's own point value is not used.
   - After every answer, right or wrong, the buzzers reopen for all teams
     (the *reopen* setting) - the same team may buzz again, unless *only one
     answer per team* is on.
   - **C** (Correct) isn't used for Feud: the host clicks the answer instead, so
     the right number of points is awarded.
   - Answers revealed with *Show* or *reveal remaining* are grey and give no points.
   - The classic face-off/control/strikes/steal flow was replaced by these rules.
9. **Hidden questions** (setting): the question text, image and answer options
   aren't sent to the projector or the phones until shown, the same way hidden
   answers aren't. Whatever was shown is saved per question.
10. **Single buzzer, late buzzes:** teams that press while the first team
    answers are recorded in order (with their reaction times) and shown as
    *Also buzzed*, so they know their buzz counted. They don't get a turn: after
    a wrong answer everybody buzzes again as usual. (For turns in buzz order,
    use queue mode.)
11. **Queue mode** (*several teams can buzz*):
    - Multiple choice / open: a team that answered wrong stays locked out for the
      question, as with a single buzzer - otherwise it could simply try every option.
    - Family Feud: a team that has answered (right or wrong) may buzz again and
      goes to the end of the line, like the same team may buzz again with a single
      buzzer.
    - A team can be in line only once at a time. The order is the order the buzzes
      reached the server, with each team's reaction time.
    - *Reopen the buzzers after a wrong answer* only matters when you locked the
      buzzers and the line runs empty: then they open again.
    - The line is memory only, like the buzz winner (forgotten after a restart).
12. **Rejoin** needs the admin's approval every time, because whoever has the
    game code could otherwise take over another team. An approved phone gets its
    own reconnect token, so a team can play on several phones at once.
13. **After a restart**, buzz winner, line, lock-outs and open rejoin requests are
    forgotten (memory only, as specified). Everything else is restored.
14. **Editing a quiz during a game** updates the running game immediately. The
    current question is re-rendered, and progress on the Feud board is kept.
15. **Kicked teams** are hidden but kept in the database for history. Their name
    and color become free again. Teams can't rename themselves; the admin can.
    "Leave" on a phone only forgets the team on that phone (it can rejoin).
16. **After the game ends**, the podium stays on the projector until a new game
    starts, also after a restart within 12 hours.
17. A quiz used by the running game can't be deleted. Finished games keep the quiz title.
18. **Stateless signed cookie** instead of a session table: fewer moving parts,
    and it survives restarts.
19. The app must be served at the **root of a (sub)domain**, not under a path.
20. **Single instance**: the live game is in memory, so don't scale the app
    container horizontally. One instance easily handles a party.

---

## Project structure & development

```
├── Dockerfile, docker-compose.yml, .env.example
├── deploy/nginx/quiz.example.com.conf   sample nginx server block
├── docs/TEST-CHECKLIST.md               pre-party test checklist
├── migrations/                          schema (001, 002...; run automatically on start)
├── seed/christmas-quiz.json             sample quiz (3 x multiple choice, open, Feud)
├── sounds/                              optional custom sound files
├── scripts/fake-teams.js                bot teams that buzz automatically (testing)
├── scripts/check-syntax.js              npm run check
├── src/
│   ├── server.js        startup: config → DB (retry, migrations) → HTTP + Socket.IO
│   ├── config.js        environment variables
│   ├── db.js, migrate.js
│   ├── auth.js          admin cookie, password check, display key
│   ├── security.js      headers/CSP, origin check, rate limiters
│   ├── validate.js      input validation
│   ├── quizStore.js     quizzes/questions/images, import/export (SQL)
│   ├── gameStore.js     games/teams/scores/rounds (SQL)
│   ├── game.js          GameService: live state, buzzer logic, Family Feud, scoring
│   ├── sockets.js       Socket.IO namespaces /admin /display /team
│   ├── qr.js            QR code → SVG
│   ├── routes/          admin REST API, public routes (pages, /health, images, QR)
│   └── cli/             import.js, migrate.js
└── public/
    ├── admin.html, display.html, team.html, login.html
    ├── css/             base (theme), admin, display, team
    └── js/              admin.js, admin-editor.js, display.js, team.js, sounds.js, snow.js, common.js
```

**Run without Docker** (Node.js ≥ 20.11, 24 recommended, and a PostgreSQL ≥ 13):
```bash
npm install
export DATABASE_URL=postgres://quiz:secret@localhost:5432/quiz
export ADMIN_PASSWORD=... SESSION_SECRET=$(openssl rand -hex 32) PUBLIC_BASE_URL=http://localhost:3000
npm start            # http://localhost:3000
npm run seed         # import the sample quiz
npm run check        # syntax check of all JS files
npm run fake-teams -- --code ABCDE --teams 3     # bot teams for testing
```

Tweaking:
- Colors and the theme are CSS variables at the top of `public/css/base.css`.
- The projector layout is a fixed 1920×1080 stage (`public/css/display.css`).
- Sound recipes are in `public/js/sounds.js`.
- Team colors and default settings are at the top of `src/game.js`.
