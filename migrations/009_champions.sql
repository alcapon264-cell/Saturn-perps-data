-- r310 Champions: signed daily check-ins (one row per wallet per UTC day). Additive only.
CREATE TABLE IF NOT EXISTS champ_checkins (
  wallet text   NOT NULL,
  day    text   NOT NULL,           -- UTC date YYYY-MM-DD
  ts     bigint NOT NULL,           -- server receive time (unix ms)
  PRIMARY KEY (wallet, day)
);
CREATE INDEX IF NOT EXISTS champ_checkins_day ON champ_checkins (day);
