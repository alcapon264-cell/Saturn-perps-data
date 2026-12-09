-- r320 Saturn pays the Arbitrum gas for a trader's first Hyperliquid deposit. Additive only.
-- perps_gas_key: the sponsor wallet's private key, AES-256-GCM encrypted with a server-only secret (never returned by any endpoint).
CREATE TABLE IF NOT EXISTS perps_gas_key (
  id      smallint PRIMARY KEY CHECK (id = 1),
  address text     NOT NULL,
  enc     text     NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- perps_gas_grants: one row per wallet that got a gas top-up (wallet is unique: one free top-up each).
CREATE TABLE IF NOT EXISTS perps_gas_grants (
  wallet     text        PRIMARY KEY,
  wei        text        NOT NULL,
  tx_hash    text        NULL,
  state      text        NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','sent','failed')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS perps_gas_grants_created ON perps_gas_grants (created_at);
