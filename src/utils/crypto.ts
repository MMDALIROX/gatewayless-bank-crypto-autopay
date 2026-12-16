const PERSIAN_ZERO_CODE = '۰'.charCodeAt(0);
const ARABIC_ZERO_CODE = '٠'.charCodeAt(0);

/**
 * Converts Persian (۰-۹) and Arabic-Indic (٠-٩) digits to ASCII (0-9).
 */
export function normalizeDigits(raw: string): string {
  return raw
    .replace(/[۰-۹]/g, (ch) => String(ch.charCodeAt(0) - PERSIAN_ZERO_CODE))
    .replace(/[٠-٩]/g, (ch) => String(ch.charCodeAt(0) - ARABIC_ZERO_CODE));
}

/**
 * Constant-time UTF-8 string comparison for webhook secrets and bearer tokens.
 */
export function timingSafeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  if (aBytes.length !== bBytes.length) {
    return false;
  }

  let diff = 0;
  for (let i = 0; i < aBytes.length; i += 1) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }
  return diff === 0;
}

/**
 * Computes a lowercase SHA-256 hex digest using Web Crypto.
 */
export async function computeSha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

/**
 * Generates a cryptographically uniform integer in [min, max] inclusive.
 */
export function secureRandomInt(min: number, max: number): number {
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || max < min) {
    throw new Error(`Invalid random range: [${min}, ${max}]`);
  }
  const span = max - min + 1;
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return min + ((buf[0] ?? 0) % span);
}

/**
 * Generates a readable unique order code (e.g. ORD-7K9M2P4X).
 */
export function generateOrderCode(prefix = 'ORD'): string {
  const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  const buf = new Uint8Array(8);
  crypto.getRandomValues(buf);
  const suffix = Array.from(
    buf,
    (byte) => alphabet[byte % alphabet.length] ?? 'X',
  ).join('');
  return `${prefix}-${suffix}`;
}
