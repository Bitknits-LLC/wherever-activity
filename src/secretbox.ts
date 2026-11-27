// AES-GCM for webhook secrets at rest, keyed by SECRETS_KEY. HMAC verification
// needs the secret itself, so it is stored encrypted rather than hashed.
//
// Shared by the Worker and the owner CLI (scripts/provision.mjs runs this file
// under Node's type stripping), so it uses only Web Crypto and has no imports.
//
// Format: `v1.<iv>.<ciphertext>`, both base64url. The AES-256 key is the
// SHA-256 of SECRETS_KEY, so any long random string works as the key.

const VERSION = 'v1';
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const keys = new Map<string, Promise<CryptoKey>>();

function aesKey(secretsKey: string): Promise<CryptoKey> {
  let key = keys.get(secretsKey);
  if (!key) {
    key = crypto.subtle
      .digest('SHA-256', encoder.encode(secretsKey))
      .then((raw) => crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']));
    keys.set(secretsKey, key);
  }
  return key;
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text: string): Uint8Array {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

export async function encryptSecret(secretsKey: string, plaintext: string): Promise<string> {
  if (!secretsKey) throw new Error('SECRETS_KEY is empty');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(secretsKey), encoder.encode(plaintext));
  return `${VERSION}.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(ct))}`;
}

/** The plaintext, or null when the value is malformed or was sealed under another key. */
export async function decryptSecret(secretsKey: string, sealed: string): Promise<string | null> {
  if (!secretsKey) return null;
  const [version, iv, ct, ...rest] = sealed.split('.');
  if (version !== VERSION || !iv || !ct || rest.length) return null;
  try {
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromBase64Url(iv) },
      await aesKey(secretsKey),
      fromBase64Url(ct),
    );
    return decoder.decode(pt);
  } catch {
    return null;
  }
}

/** A Standard Webhooks secret: `whsec_` and 32 random bytes, base64. */
export function generateWebhookSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return `whsec_${btoa(binary)}`;
}

/** Unambiguous uppercase letters and digits: no 0/O, 1/I/L, or U. */
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';
export const CODE_LENGTH = 8;

export function randomString(alphabet: string, length: number): string {
  // Rejection sampling keeps every character equally likely.
  const limit = 256 - (256 % alphabet.length);
  let out = '';
  while (out.length < length) {
    for (const b of crypto.getRandomValues(new Uint8Array(length * 2))) {
      if (b < limit && out.length < length) out += alphabet[b % alphabet.length];
    }
  }
  return out;
}

export function generateCode(): string {
  return randomString(CODE_ALPHABET, CODE_LENGTH);
}
