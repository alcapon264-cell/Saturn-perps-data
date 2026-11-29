-- r230 Pulse publishing queue: qualifying activity is stored durably, then published in controlled cycles (max 3 per cycle). Additive only.
CREATE TABLE IF NOT EXISTS pulse_events (
  id           text PRIMARY KEY,                 -- idempotent event id (the same transaction / milestone can never be stored twice)
  cat          text NOT NULL CHECK (cat IN ('token','perp','stock','prediction')),
  cls          text NOT NULL CHECK (cls IN ('trade','realized','unrealized','other')),
  mag          double precision NOT NULL DEFAULT 0,  -- USD size of the trade or of the profit (ranking only)
  at           bigint NOT NULL,                  -- event time (unix ms): chronological order
  status       text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','published','expired')),
  payload      jsonb NOT NULL,
  cycle        bigint,
  created_at   timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz
);
CREATE INDEX IF NOT EXISTS pulse_events_status_at ON pulse_events (status, at);
