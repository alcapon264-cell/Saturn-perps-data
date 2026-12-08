-- r249 Pulse history: every Pulse row (perp / stock / prediction / big token trade) is kept so the feed can scroll back without a limit. Additive only.
CREATE TABLE IF NOT EXISTS pulse_hist (
  id      text PRIMARY KEY,
  kind    text NOT NULL,
  at      bigint NOT NULL,           -- event time, unix ms
  payload jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS pulse_hist_at ON pulse_hist (at DESC);
