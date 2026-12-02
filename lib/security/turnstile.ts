// Cloudflare Turnstile: server-side token check plus a short-lived signed
// "human pass" cookie, so a visitor solves one challenge per session instead
// of one per chat message.
//
// Enforcement is on only when TURNSTILE_SECRET_KEY is set. Set it (and
// NEXT_PUBLIC_TURNSTILE_SITE_KEY) in every deployed environment before launch.
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

export const HUMAN_PASS_COOKIE = "mcd_human";
export const HUMAN_PASS_TTL_SECONDS = 30 * 60;
const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export function turnstileEnforced(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(env.TURNSTILE_SECRET_KEY);
}

function sign(payload: string, secret: string): string {
  return createHmac("sha256", secret).update(`human-pass-v1:${payload}`).digest("hex");
}

// Value: "<expiresAtSeconds>.<nonce>.<hmac>"
export function signHumanPass(secret: string, nowSeconds = Math.floor(Date.now() / 1000)): string {
  const payload = `${nowSeconds + HUMAN_PASS_TTL_SECONDS}.${randomUUID()}`;
  return `${payload}.${sign(payload, secret)}`;
}

export function verifyHumanPass(value: string | undefined, secret: string, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
  if (!value || value.length > 200) return false;
  const parts = value.split(".");
  if (parts.length !== 3) return false;
  const [expires, nonce, signature] = parts;
  if (!/^\d{10}$/.test(expires) || !/^[0-9a-f-]{36}$/i.test(nonce) || !/^[a-f0-9]{64}$/.test(signature)) return false;
  if (Number(expires) <= nowSeconds) return false;
  const expected = sign(`${expires}.${nonce}`, secret);
  return timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(expected, "hex"));
}

type Fetch = typeof fetch;

// Returns true only when Cloudflare confirms the token. Network or parse
// errors count as failure (fail closed).
export async function verifyTurnstileToken(
  token: unknown,
  secret: string,
  remoteIp: string | null,
  fetchImpl: Fetch = fetch,
): Promise<boolean> {
  if (typeof token !== "string" || !token || token.length > 2048) return false;
  try {
    const body = new URLSearchParams({ secret, response: token });
    if (remoteIp) body.set("remoteip", remoteIp);
    const res = await fetchImpl(SITEVERIFY_URL, { method: "POST", body });
    if (!res.ok) return false;
    const data = (await res.json()) as { success?: boolean };
    return data.success === true;
  } catch {
    return false;
  }
}
