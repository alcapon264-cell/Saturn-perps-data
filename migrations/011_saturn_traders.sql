-- r311 Champions: wallets that made at least one trade inside Saturn (recorded from the app, checked on-chain). Additive only.
CREATE TABLE IF NOT EXISTS saturn_traders (
  wallet   text   PRIMARY KEY,
  first_ts bigint NOT NULL,         -- unix ms of the first recorded Saturn trade
  last_ts  bigint NOT NULL,
  n        integer NOT NULL DEFAULT 1
);
