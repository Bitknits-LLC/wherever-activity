export interface Env {
  DB: D1Database;
  /**
   * A `whsec_…` secret (Standard Webhooks) set by hand, accepted alongside the
   * provisioned device secrets. Optional once every device is provisioned.
   */
  WEBHOOK_SECRET: string;
  /** Encrypts device secrets in D1 (AES-GCM); the owner keeps a local copy for `pnpm provision`. */
  SECRETS_KEY: string;
  /** Bearer token for GET /activity/*. */
  READ_TOKEN: string;
  /** HMAC key for private-URL hashing in read responses. */
  HASH_KEY: string;
  /** Origins allowed to deliver, comma-separated; see cors.ts. */
  ALLOWED_ORIGINS: string;
  /** IANA zone for time-of-day and day-of-week shapes. */
  TIMEZONE: string;
  /** This Worker's public origin; the MCP resource is `${PUBLIC_ORIGIN}/mcp`. Unset: no OAuth or MCP. */
  PUBLIC_ORIGIN: string;
  /** Optional: the only redirect URIs MCP clients may use, comma-separated. Empty: any HTTPS or loopback callback. */
  MCP_REDIRECT_URIS?: string;
  /** Approves an OAuth grant on the consent page. */
  MCP_OWNER_SECRET: string;
  /** OAuth clients, grants, and tokens (hashed), kept by workers-oauth-provider. */
  OAUTH_KV: KVNamespace;
}
