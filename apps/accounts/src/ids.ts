const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

/** 128 random bits. Access never depends on an ID being hard to guess. */
export function newId(): string {
  return hex(crypto.getRandomValues(new Uint8Array(16)));
}

/**
 * A request's number, which is also its charge's and its row's in the private
 * ledger. The public routes refuse the `private-` prefix (design 58 §5.4).
 */
export function newRequestId(): string {
  return `private-${crypto.randomUUID()}`;
}

/** 256 random bits for a cookie. Only `sha256Hex` of it is stored. */
export function newToken(): string {
  return hex(crypto.getRandomValues(new Uint8Array(32)));
}

const ACCOUNT_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const ACCOUNT_NO = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;

/** `7K3M-92QD`: shown to the person for questions, useless for signing in. */
export function newAccountNo(): string {
  const c = Array.from(
    crypto.getRandomValues(new Uint8Array(8)),
    (b) => ACCOUNT_ALPHABET[b % 32] as string,
  ).join("");
  return `${c.slice(0, 4)}-${c.slice(4)}`;
}

export async function sha256Hex(text: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));
}

export async function hmacHex(secret: string, text: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return hex(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text))));
}
