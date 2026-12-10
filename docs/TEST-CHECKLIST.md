# Pre-party test checklist

Do this a few days before the party, on the real server, through the real public
URL (HTTPS via nginx or the Cloudflare Tunnel), with the projector laptop and a few
phones. Tick the boxes as you go. Allow about 30 minutes.

Tip: `npm run fake-teams -- --url https://quiz.example.com --code ABCDE --teams 3`
(from a laptop with Node.js, after `npm install`) adds bot teams that buzz automatically.

## 1. Server & setup

- [ ] `docker compose ps` shows `app` and `db` as **healthy**.
- [ ] `https://quiz.example.com/health` returns `{"status":"ok","db":"ok",...}`.
- [ ] The browser shows a valid certificate (padlock) for the public URL.
- [ ] `https://quiz.example.com/admin` asks for the password; a wrong password is rejected,
      the right one logs you in.
- [ ] Postgres is not reachable from outside: `nc -zv <server-ip> 5432` fails.

## 2. Quiz content

- [ ] Your quiz is complete (Quizzes tab): every question has the right type, points,
      correct answer / Family Feud answers, images where wanted.
- [ ] Export the quiz as JSON and keep the file somewhere safe (second backup).
- [ ] Spell-check the questions on the big screen (start a test game and click through).

## 3. Projector

- [ ] Admin → **Projector** → open the link on the projector laptop → click **Start**.
- [ ] Fullscreen works (F11 as fallback) and the layout fits the beamer (16:9, readable from the back).
- [ ] Admin → Settings → **Test projector sound**: the ding and buzz are audible through the room speakers.
- [ ] The **mute** button (🔊) in the admin header silences the projector.
- [ ] The lobby shows the QR code, the URL and the game code. **Scanning the QR code with a phone
      opens the public URL** (not example.com / localhost / an IP address) with the code pre-filled.
      The admin shows no *Check the address in the QR code* box.

## 4. Phones (at least 3, ideally iPhone + Android, on mobile data AND venue Wi-Fi)

- [ ] Each phone joins via QR code; one joins by typing the URL and code.
- [ ] A duplicate team name and an already taken color are rejected.
- [ ] Team names and colors appear on the projector lobby and in the admin team list (online dot).
- [ ] The phone screen stays on while waiting (wake lock, needs HTTPS) - leave one phone untouched
      for 5 minutes. If a phone shows the hint "can't keep your screen on", its players should turn
      off auto-lock.

## 5. Buzzers

- [ ] New question → buzzers are **locked** (grey) on all phones; pressing does nothing.
- [ ] Open buzzers (**O**) → all phones turn bright red.
- [ ] Two or three people press at the **same moment** (count down "3-2-1"): exactly one phone shows
      "You're first!", the others show the faster team's name and "you buzzed 2nd (… s later)";
      the projector shows one team, big, and the others under *Also buzzed*.
- [ ] **W** (wrong): that team shows "Locked out", the others can buzz again (auto-reopen setting).
- [ ] **C** (correct): points are added, the answer is shown (setting "show answer when correct"),
      all buzzers lock.
- [ ] Buzzing while locked has no effect, also when hammering the button.
- [ ] **R** (reset) clears the lock-outs and reopens the buzzers for everybody.
- [ ] If you use them: with **Hide each question** on, a new question shows "Get ready…" on the
      projector and phones; **Q** shows it. With **Hide the answer options** on, the next **Q** shows the
      options A-D. With **Open the buzzers automatically** on, the phones turn red as soon as
      everything is visible.
- [ ] If you use **Several teams can buzz**: three phones buzz one after another → the projector shows
      the first team plus *Next in line*, the phones show #2 / #3. **W** → the next team's phone
      vibrates ("Your turn!"). In Family Feud, a team that has answered can buzz again and goes to the
      end of the line.

## 6. Reconnects

- [ ] Lock a phone's screen for 1-2 minutes, unlock: it shows the buzzer again (same team, same score)
      within a few seconds, and can buzz.
- [ ] Reload the page on a phone: same team, same score.
- [ ] Switch a phone between Wi-Fi and mobile data: it reconnects.
- [ ] Reload the projector page: it comes back to the current screen (click Start again for sound).
- [ ] Rejoin: on a second phone, open the join page, enter the code, tap **Already playing? Rejoin
      your team**, pick a team → the admin shows a **Rejoin requests** card → **Allow** → the phone
      plays for that team (same score). Try **Deny** once too.

## 7. App restart in the middle of a game

- [ ] During a question with points already awarded, run `docker compose restart app`.
- [ ] Projector and phones show "Reconnecting…" briefly and then recover by themselves.
- [ ] The game continues at the **same question** with the **same scores** (buzzers are locked
      after the restart - press **O** again). Family Feud: the found answers (with the team colors)
      are still on the board. Rejoined phones reconnect too.

## 8. A full Family Feud round

- [ ] The board shows numbered hidden slots; no answers visible on the projector or phones.
- [ ] **O**, a team buzzes and names an answer on the board → press its number (**1-8**) or click
      **✓ Team**: the card flips (ding), its points box turns the team's color, the team's score goes
      up right away, and the buzzers reopen for everybody.
- [ ] A team names something that isn't on the board → **W**: big red X + sound, buzzers reopen
      (the same team may buzz again unless "only one answer per team" is on).
- [ ] **Undo** next to a found answer hides it and takes the points back (score log shows "Undo: …").
- [ ] **A** reveals the remaining answers (grey, no points). Scores are correct on the scoreboard (**S**).

## 9. Scores & end

- [ ] Manual adjustments (team ⋯ menu → Adjust score) appear in the score log with the note.
- [ ] Rename a team and kick a (test) team: the kicked phone returns to the join form.
- [ ] **End game** → the podium and the final placements appear on the projector and the phones.
- [ ] The History tab lists the game with its final ranking.

## 10. Backup & restore

- [ ] Create a backup: `docker compose exec -T db pg_dump -U quiz -d quiz -Fc > backups/test.dump`
      (non-empty file).
- [ ] Restore it on a test machine (or the same server after a fresh backup) as described in the
      README - the quizzes, images and old games are back.
- [ ] Plan a backup right before the party and one afterwards.

## On the day

- [ ] Server running, `docker compose ps` healthy; backup taken.
- [ ] Projector laptop: power cable, sleep/screensaver disabled, sound tested.
- [ ] Start the game early so teams can join while people arrive (lobby screen).
- [ ] Keep this checklist's restart tip in mind: if something hangs, `docker compose restart app` -
      the game resumes.
