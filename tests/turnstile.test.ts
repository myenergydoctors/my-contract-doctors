import assert from "node:assert/strict";
import test from "node:test";

// @ts-expect-error Node's type-stripping test runner requires the extension.
import { HUMAN_PASS_TTL_SECONDS, signHumanPass, turnstileEnforced, verifyHumanPass, verifyTurnstileToken } from "../lib/security/turnstile.ts";
import { loadRoute } from "./helpers/load-route.mjs";

const SECRET = "test-secret-not-real";
const NOW = 1_800_000_000;

test("a signed pass verifies until it expires, and only with the same secret", () => {
  const pass = signHumanPass(SECRET, NOW);
  assert.equal(verifyHumanPass(pass, SECRET, NOW + 10), true);
  assert.equal(verifyHumanPass(pass, SECRET, NOW + HUMAN_PASS_TTL_SECONDS), false);
  assert.equal(verifyHumanPass(pass, "other-secret", NOW + 10), false);
});

test("tampered or malformed passes are rejected", () => {
  const pass = signHumanPass(SECRET, NOW);
  const [exp, nonce, sig] = pass.split(".");
  for (const bad of [
    undefined, "", "x", `${Number(exp) + 9999}.${nonce}.${sig}`, `${exp}.${nonce}.${"0".repeat(64)}`,
    `${exp}.${nonce}`, `${pass}.extra`, `${exp}.${nonce}.${sig.toUpperCase()}`,
  ]) assert.equal(verifyHumanPass(bad, SECRET, NOW + 10), false, String(bad));
});

test("enforcement follows the secret env var", () => {
  assert.equal(turnstileEnforced({}), false);
  assert.equal(turnstileEnforced({ TURNSTILE_SECRET_KEY: "x" }), true);
});

test("siteverify: success only on success:true, fails closed on errors", async () => {
  const reply = (body: unknown, ok = true) => (async () => ({ ok, json: async () => body })) as unknown as typeof fetch;
  assert.equal(await verifyTurnstileToken("tok", SECRET, "1.2.3.4", reply({ success: true })), true);
  assert.equal(await verifyTurnstileToken("tok", SECRET, null, reply({ success: false })), false);
  assert.equal(await verifyTurnstileToken("tok", SECRET, null, reply({ success: true }, false)), false);
  assert.equal(await verifyTurnstileToken("tok", SECRET, null, (async () => { throw new Error("down"); }) as never), false);
  assert.equal(await verifyTurnstileToken("", SECRET, null, reply({ success: true })), false);
  assert.equal(await verifyTurnstileToken(undefined, SECRET, null, reply({ success: true })), false);
});

test("/api/chat refuses to call the AI without a pass or a valid token", async () => {
  const saved = { ...process.env };
  process.env.TURNSTILE_SECRET_KEY = SECRET;
  process.env.ANTHROPIC_API_KEY = "test-key";
  const realFetch = globalThis.fetch;
  const called: string[] = [];
  globalThis.fetch = (async (url: string) => {
    called.push(String(url));
    if (String(url).includes("siteverify")) return { ok: true, json: async () => ({ success: false }) };
    return { ok: true, json: async () => ({ content: [{ text: "hi" }] }) };
  }) as never;
  try {
    const route = loadRoute("app/api/chat/route.ts", {
      "@/lib/security/rate-limit": {
        checkRateLimit: async () => ({ allowed: true }),
        rateLimitResponse: () => null,
        clientAddress: () => "1.2.3.4",
      },
    });
    const req = (body: unknown, cookie?: string) => ({
      json: async () => body,
      headers: new Headers(),
      cookies: { get: (name: string) => (cookie && name === "mcd_human" ? { value: cookie } : undefined) },
    });
    const messages = [{ role: "user", content: "hello" }];

    const blocked = await route.POST(req({ messages, turnstileToken: "bad" }));
    assert.equal(blocked.status, 403);
    assert.equal(called.some(u => u.includes("anthropic")), false);

    const passed = await route.POST(req({ messages }, signHumanPass(SECRET)));
    assert.equal(passed.status, 200);
    assert.equal(called.some(u => u.includes("anthropic")), true);
  } finally {
    globalThis.fetch = realFetch;
    process.env = saved;
  }
});
