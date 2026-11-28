-- Device provisioning (docs/design/device-provisioning.md). One secret per
-- device, handed out once through a short-lived, single-use code.

-- Active and revoked device secrets. Ingest verifies against the active ones;
-- a delivery signed with a revoked one gets 410.
CREATE TABLE webhook_secrets (
  id TEXT PRIMARY KEY,          -- random id, shown by `pnpm devices`
  label TEXT,                   -- the device's name, from `pnpm provision --label`
  install_id TEXT NOT NULL,     -- the install that redeemed it; must match the events' source
  secret_enc TEXT NOT NULL,     -- the whsec_ secret, AES-GCM under SECRETS_KEY
  created_at TEXT NOT NULL,
  last_seen_at TEXT,            -- the last delivery that verified with it
  revoked_at TEXT               -- set on revoke; revoked secrets never verify
);

-- Codes waiting to be redeemed. Deleted on redemption.
CREATE TABLE provisioning_codes (
  code TEXT PRIMARY KEY,        -- 8 characters, uppercase
  secret_enc TEXT NOT NULL,     -- the secret this code hands out, encrypted as above
  delivery TEXT NOT NULL,       -- the delivery mode the link names: batch or single
  replaces_id TEXT,             -- webhook_secrets.id for a reconnect or rotate; NULL adds a device
  label TEXT,                   -- label for the new secret; NULL keeps the replaced one's
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
