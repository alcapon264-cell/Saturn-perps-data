-- r225 trading ledger: normalized, idempotent transaction events + per-wallet sync checkpoints. Additive only (no existing table is touched).
CREATE TABLE IF NOT EXISTS ledger_events (
  id         text PRIMARY KEY,                 -- chain|wallet|signature|asset : the same transaction can never be stored twice
  chain      text NOT NULL,
  wallet     text NOT NULL,
  asset      text NOT NULL,
  kind       text NOT NULL CHECK (kind IN ('buy','sell','receive','send','other')),
  qty        double precision NOT NULL,        -- decimal-adjusted token units
  sol        double precision NOT NULL DEFAULT 0,
  fee        double precision NOT NULL DEFAULT 0,
  ts         bigint,                           -- block time (unix s)
  sig        text NOT NULL,
  cp         text,                             -- counterparty owner for transfers, when known
  why        text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ledger_events_wallet_asset_ts ON ledger_events (wallet, asset, ts);
CREATE INDEX IF NOT EXISTS ledger_events_sig ON ledger_events (sig);
CREATE TABLE IF NOT EXISTS ledger_sync (
  wallet     text PRIMARY KEY,
  state      jsonb NOT NULL,                   -- {newest, before, done, failed, status, err, txCount, eventCount}
  updated_at timestamptz NOT NULL DEFAULT now()
);
