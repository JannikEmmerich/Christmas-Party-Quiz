-- 001_initial.sql - initial schema of the Christmas quiz.
--
-- Migrations are plain SQL files that run automatically when the app starts
-- (see src/migrate.js). Each file runs once, inside a transaction, in file name
-- order. Never edit a migration that has already been applied - add a new
-- numbered file (002_something.sql) instead.

-- ---------------------------------------------------------------------------
-- Quiz content
-- ---------------------------------------------------------------------------

CREATE TABLE quizzes (
    id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    title       text        NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
    description text        NOT NULL DEFAULT '' CHECK (char_length(description) <= 1000),
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Uploaded images are stored in the database (bytea), so a single pg_dump
-- backs up everything. ids are random UUIDs so images cannot be enumerated.
CREATE TABLE images (
    id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    mime_type   text        NOT NULL CHECK (mime_type IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp')),
    data        bytea       NOT NULL,
    byte_size   integer     NOT NULL CHECK (byte_size > 0),
    created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE questions (
    id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    quiz_id     integer     NOT NULL REFERENCES quizzes (id) ON DELETE CASCADE,
    type        text        NOT NULL CHECK (type IN ('multiple_choice', 'open', 'feud')),
    text        text        NOT NULL CHECK (char_length(text) BETWEEN 1 AND 500),
    -- Correct answer of an open question (only shown to the admin until revealed).
    answer      text        NOT NULL DEFAULT '' CHECK (char_length(answer) <= 300),
    -- Points for a correct answer. Family Feud ignores this (sum of revealed answers).
    points      integer     NOT NULL DEFAULT 10 CHECK (points BETWEEN 0 AND 1000),
    sort_order  integer     NOT NULL DEFAULT 0,
    image_id    uuid        REFERENCES images (id) ON DELETE SET NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX questions_quiz_order_idx ON questions (quiz_id, sort_order, id);
CREATE INDEX questions_image_idx ON questions (image_id) WHERE image_id IS NOT NULL;

-- Multiple choice: the answer options (exactly one has is_correct = true).
-- Family Feud: the survey answers with their points; position 0 = top answer.
CREATE TABLE question_options (
    id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    question_id integer NOT NULL REFERENCES questions (id) ON DELETE CASCADE,
    position    integer NOT NULL CHECK (position BETWEEN 0 AND 7),
    text        text    NOT NULL CHECK (char_length(text) BETWEEN 1 AND 200),
    is_correct  boolean NOT NULL DEFAULT false,
    points      integer NOT NULL DEFAULT 0 CHECK (points BETWEEN 0 AND 1000),
    UNIQUE (question_id, position)
);
-- At most one correct option per question.
CREATE UNIQUE INDEX question_options_one_correct_uq ON question_options (question_id) WHERE is_correct;

-- ---------------------------------------------------------------------------
-- Games
-- ---------------------------------------------------------------------------

CREATE TABLE games (
    id                  integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    quiz_id             integer     REFERENCES quizzes (id) ON DELETE SET NULL,
    quiz_title          text        NOT NULL,  -- copied so the game history survives quiz deletion
    code                text        NOT NULL CHECK (code ~ '^[A-Z0-9]{4,8}$'),
    status              text        NOT NULL DEFAULT 'lobby' CHECK (status IN ('lobby', 'running', 'finished')),
    screen              text        NOT NULL DEFAULT 'lobby' CHECK (screen IN ('lobby', 'question', 'scoreboard', 'podium')),
    current_question_id integer     REFERENCES questions (id) ON DELETE SET NULL,
    settings            jsonb       NOT NULL DEFAULT '{}'::jsonb,
    created_at          timestamptz NOT NULL DEFAULT now(),
    started_at          timestamptz,
    finished_at         timestamptz
);
-- Game codes are unique among games that are still active ...
CREATE UNIQUE INDEX games_active_code_uq ON games (code) WHERE status <> 'finished';
-- ... and the app runs one game at a time (the projector shows "the" game).
CREATE UNIQUE INDEX games_single_active_uq ON games ((true)) WHERE status <> 'finished';
CREATE INDEX games_created_idx ON games (created_at DESC);

CREATE TABLE teams (
    id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    game_id     integer     NOT NULL REFERENCES games (id) ON DELETE CASCADE,
    name        text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 24),
    color       text        NOT NULL CHECK (color ~ '^#[0-9a-f]{6}$'),
    -- SHA-256 of the reconnect token stored in the team's phone (localStorage).
    token_hash  text        NOT NULL UNIQUE,
    created_at  timestamptz NOT NULL DEFAULT now(),
    kicked_at   timestamptz,               -- kicked teams are kept for the history
    UNIQUE (id, game_id)                    -- target of the composite FK in score_events
);
CREATE INDEX teams_game_idx ON teams (game_id);
-- Names (case-insensitive) and colors are unique among the teams still in a game.
CREATE UNIQUE INDEX teams_game_name_uq ON teams (game_id, lower(name)) WHERE kicked_at IS NULL;
CREATE UNIQUE INDEX teams_game_color_uq ON teams (game_id, color) WHERE kicked_at IS NULL;

-- Every point change. A team's score is SUM(amount), so every manual
-- correction stays traceable.
CREATE TABLE score_events (
    id          bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    game_id     integer     NOT NULL,
    team_id     integer     NOT NULL,
    question_id integer     REFERENCES questions (id) ON DELETE SET NULL,
    amount      integer     NOT NULL CHECK (amount BETWEEN -100000 AND 100000),
    reason      text        NOT NULL CHECK (reason IN ('correct', 'wrong', 'feud', 'manual')),
    note        text        NOT NULL DEFAULT '' CHECK (char_length(note) <= 200),
    created_at  timestamptz NOT NULL DEFAULT now(),
    -- The team must belong to the same game.
    FOREIGN KEY (team_id, game_id) REFERENCES teams (id, game_id) ON DELETE CASCADE
);
CREATE INDEX score_events_game_team_idx ON score_events (game_id, team_id);

-- Persisted progress of each question within a game: answer revealed, Family
-- Feud board (revealed answers, strikes, controlling team, awarded points).
-- Volatile buzzer state (who buzzed, locked-out teams) stays in memory.
CREATE TABLE game_rounds (
    game_id     integer     NOT NULL REFERENCES games (id) ON DELETE CASCADE,
    question_id integer     NOT NULL REFERENCES questions (id) ON DELETE CASCADE,
    state       jsonb       NOT NULL DEFAULT '{}'::jsonb,
    updated_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (game_id, question_id)
);
