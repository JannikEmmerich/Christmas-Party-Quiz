# Custom sound effects (optional)

The projector synthesizes all sound effects in the browser (Web Audio API), so
this folder can stay empty.

To use your own sounds, put audio files here, named after the effect they replace:

| File name     | Played when                                   |
|---------------|-----------------------------------------------|
| `buzz.*`      | a team buzzes in                              |
| `correct.*`   | an answer is marked correct                   |
| `wrong.*`     | an answer is marked wrong (multiple choice / open) |
| `ding.*`      | a team finds a Family Feud answer             |
| `strike.*`    | a wrong Family Feud answer (the big X)        |
| `fanfare.*`   | the game ends (podium)                        |
| `join.*`      | a team joins in the lobby                     |
| `queue.*`     | a team buzzes after the first one (gets in line / "also buzzed") |
| `open.*`      | the buzzers open                              |
| `reveal.*`    | an answer, the answer options or the scoreboard is shown |
| `question.*`  | a new question appears                        |

Supported extensions: `.mp3`, `.ogg`, `.wav`, `.m4a`.

`docker-compose.yml` mounts this folder read-only into the container, so new
files are picked up when the projector page is reloaded (no rebuild needed).
Only use sounds you have the right to use.
