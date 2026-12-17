import type { PluginContext, PluginRouteRequestInput } from './types.ts';

export const KV_TOKEN_SALT = 'auth:token_salt';
export const KV_TOKEN_HASH = 'auth:token_hash';
export const KV_TOKEN_HINT = 'auth:token_hint';

const encoder = new TextEncoder();

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

function fromHex(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
    return null;
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/**
 * Constant-time comparison of equal-length byte buffers (Web Crypto safe).
 */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

/**
 * Computes HMAC-SHA256 hex digest using Web Crypto `crypto.subtle`.
 */
export async function hmacSha256Hex(keyString: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(keyString),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return toHex(new Uint8Array(sig));
}

/**
 * Computes SHA-256 hex digest using Web Crypto `crypto.subtle`.
 */
export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(input));
  return toHex(new Uint8Array(digest));
}

/**
 * Generates a fresh 256-bit `agb_...` bridge token, storing ONLY the salted HMAC-SHA256 hash in `ctx.kv`.
 */
export async function rotateBridgeToken(ctx: PluginContext): Promise<{ token: string; hint: string }> {
  const tokenBytes = new Uint8Array(32);
  const saltBytes = new Uint8Array(32);
  crypto.getRandomValues(tokenBytes);
  crypto.getRandomValues(saltBytes);

  const token = `agb_${toHex(tokenBytes)}`;
  const salt = toHex(saltBytes);
  const hash = await hmacSha256Hex(salt, token);
  const hint = `${token.slice(0, 12)}...`;

  await ctx.kv.set(KV_TOKEN_SALT, salt);
  await ctx.kv.set(KV_TOKEN_HASH, hash);
  await ctx.kv.set(KV_TOKEN_HINT, hint);

  return { token, hint };
}

/**
 * Verifies `X-Bridge-Token` in constant time over HTTPS with ZERO KV writes on failed auth attempts (Fable A16).
 */
export async function authorizeBridgeRequest(
  ctx: PluginContext,
  req: PluginRouteRequestInput,
  allowInsecureLocal = false,
): Promise<{ ok: true } | { ok: false; status: number; code: string; message: string }> {
  let protocol = '';
  try {
    protocol = new URL(req.url).protocol;
  } catch {
    protocol = '';
  }

  if (protocol !== 'https:' && !allowInsecureLocal) {
    return {
      ok: false,
      status: 403,
      code: 'https_required',
      message: 'HTTPS is required for bridge authentication.',
    };
  }

  const headerValue = extractHeaderCaseInsensitive(req.headers, 'x-bridge-token');

  if (!headerValue || headerValue.length < 16 || headerValue.length > 256) {
    return {
      ok: false,
      status: 401,
      code: 'unauthorized',
      message: 'Valid X-Bridge-Token header required.',
    };
  }

  const [salt, storedHash] = await Promise.all([
    ctx.kv.get<string>(KV_TOKEN_SALT),
    ctx.kv.get<string>(KV_TOKEN_HASH),
  ]);

  if (!salt || !storedHash) {
    return {
      ok: false,
      status: 401,
      code: 'unauthorized',
      message: 'Bridge token is not configured.',
    };
  }

  const candidateHash = await hmacSha256Hex(salt, headerValue.trim());
  const a = fromHex(storedHash);
  const b = fromHex(candidateHash);

  if (!a || !b || !constantTimeEqual(a, b)) {
    // Strictly zero KV writes on failed auth attempts so unauthenticated scanners cannot exhaust KV quotas.
    return {
      ok: false,
      status: 401,
      code: 'unauthorized',
      message: 'Valid X-Bridge-Token header required.',
    };
  }

  return { ok: true };
}

export function extractHeaderCaseInsensitive(
  headers: Record<string, string | undefined>,
  name: string,
): string | null {
  const needle = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === needle && typeof v === 'string' && v.trim() !== '') {
      return v.trim();
    }
  }
  return null;
}

/**
 * Computes canonical v2 webhook HMAC signature binding integrationId:
 *   sha256=HMAC-SHA256("{integrationId}.{timestamp}.{deliveryId}.{body}", secret)
 */
export async function signWebhookV2(
  integrationId: string,
  timestamp: string,
  deliveryId: string,
  body: string,
  secret: string,
): Promise<string> {
  const canonical = `${integrationId}.${timestamp}.${deliveryId}.${body}`;
  return `sha256=${await hmacSha256Hex(secret, canonical)}`;
}
