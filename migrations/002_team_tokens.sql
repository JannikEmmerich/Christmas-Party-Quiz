-- Rejoin: a team can play on more than one device. The phone that created the
-- team keeps teams.token_hash; every phone the admin later lets "rejoin" the
-- team gets its own reconnect token here (only the SHA-256 hash is stored).

CREATE TABLE team_tokens (
    token_hash  text        PRIMARY KEY,
    team_id     integer     NOT NULL REFERENCES teams (id) ON DELETE CASCADE,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX team_tokens_team_idx ON team_tokens (team_id);
