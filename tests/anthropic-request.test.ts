import assert from "node:assert/strict";
import test from "node:test";

// @ts-expect-error Node's type-stripping test runner requires the extension.
import { postAnthropicMessages } from "../lib/anthropic-request.ts";

function withFetch(responses: (Response | Error)[]) {
  const calls: RequestInit[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
    calls.push(init);
    const next = responses.shift();
    if (!next) throw new Error("unexpected extra request");
    if (next instanceof Error) throw next;
    return next;
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}
const json = (status: number, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ status }), { status, headers });
const fast = { apiKey: "test", baseDelayMs: 1 };

test("returns the first success without retrying", async () => {
  const mock = withFetch([json(200)]);
  try {
    const response = await postAnthropicMessages({ model: "m" }, fast);
    assert.equal(response.status, 200);
    assert.equal(mock.calls.length, 1);
    assert.equal((mock.calls[0].headers as Record<string, string>)["x-api-key"], "test");
  } finally { mock.restore(); }
});

test("retries overloaded, rate-limited and dropped requests, then succeeds", async () => {
  const mock = withFetch([json(529), json(429, { "retry-after": "0" }), new TypeError("fetch failed"), json(200)]);
  try {
    const response = await postAnthropicMessages({ model: "m" }, fast);
    assert.equal(response.status, 200);
    assert.equal(mock.calls.length, 4);
  } finally { mock.restore(); }
});

test("does not retry a request the provider rejected as invalid", async () => {
  const mock = withFetch([json(400)]);
  try {
    assert.equal((await postAnthropicMessages({ model: "m" }, fast)).status, 400);
    assert.equal(mock.calls.length, 1);
  } finally { mock.restore(); }
});

test("gives back the last busy response once attempts run out", async () => {
  const mock = withFetch([json(529), json(529)]);
  try {
    assert.equal((await postAnthropicMessages({ model: "m" }, { ...fast, maxAttempts: 2 })).status, 529);
    assert.equal(mock.calls.length, 2);
  } finally { mock.restore(); }
});

test("stops retrying when the time budget would be exceeded", async () => {
  const mock = withFetch([json(529, { "retry-after": "20" })]);
  try {
    assert.equal((await postAnthropicMessages({ model: "m" }, { ...fast, retryBudgetMs: 5_000 })).status, 529);
    assert.equal(mock.calls.length, 1);
  } finally { mock.restore(); }
});

test("rethrows a network error when attempts run out", async () => {
  const mock = withFetch([new TypeError("fetch failed")]);
  try {
    await assert.rejects(postAnthropicMessages({ model: "m" }, { ...fast, maxAttempts: 1 }), /fetch failed/);
  } finally { mock.restore(); }
});
