const MAX_AGE_SECONDS = 3600;
const encoder = new TextEncoder();

export function telegramId(id: unknown): string | null {
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? String(id) : null;
}

export function sameSecret(expected: string | undefined, actual: string | null): boolean {
  if (!expected || !actual || actual.length !== expected.length) return false;
  let difference = 0;
  for (let index = 0; index < expected.length; index++) {
    difference |= expected.charCodeAt(index) ^ actual.charCodeAt(index);
  }
  return difference === 0;
}

async function hmacKey(secret: Uint8Array<ArrayBuffer>) {
  return crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export async function verifyInitData(raw: string, botToken: string, now: number): Promise<{ id: string; issuedAt: number } | null> {
  if (!botToken || !raw || raw.length > 8192) return null;
  const params = new URLSearchParams(raw);
  const fields = new Map<string, string>();
  for (const [key, value] of params) {
    if (!/^[a-z_]+$/.test(key) || /[\r\n]/.test(value) || fields.has(key)) return null;
    fields.set(key, value);
  }
  const hash = fields.get("hash");
  const authDate = fields.get("auth_date");
  if (!hash || !/^[0-9a-f]{64}$/i.test(hash) || !authDate || !/^\d{1,12}$/.test(authDate)) return null;
  const age = Math.floor(now / 1000) - Number(authDate);
  if (age > MAX_AGE_SECONDS || age < -60) return null;
  fields.delete("hash");
  const signed = [...fields.keys()].sort().map((key) => `${key}=${fields.get(key)}`).join("\n");
  const seed = await hmacKey(encoder.encode("WebAppData"));
  const secret = await crypto.subtle.sign("HMAC", seed, encoder.encode(botToken));
  const signature = Uint8Array.from(hash.match(/../g)!, (hex) => Number.parseInt(hex, 16));
  if (!await crypto.subtle.verify("HMAC", await hmacKey(new Uint8Array(secret)), signature, encoder.encode(signed))) {
    return null;
  }
  try {
    const id = telegramId(JSON.parse(fields.get("user") ?? "null")?.id);
    return id ? { id, issuedAt: Number(authDate) * 1000 } : null;
  } catch {
    return null;
  }
}
