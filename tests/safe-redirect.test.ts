import test from "node:test";
import assert from "node:assert/strict";

// @ts-expect-error Node's type-stripping test runner requires the extension.
import { safeRedirectPath } from "../lib/security/safe-redirect.ts";

test("keeps same-site paths, including query and hash", () => {
  assert.equal(safeRedirectPath("/dashboard", "/x"), "/dashboard");
  assert.equal(safeRedirectPath("/dashboard/invoices/abc?tab=lines#top", "/x"), "/dashboard/invoices/abc?tab=lines#top");
  assert.equal(safeRedirectPath("/onboarding", "/x"), "/onboarding");
});

test("falls back for anything that could leave the site", () => {
  for (const value of [
    null,
    undefined,
    "",
    "dashboard",
    "https://evil.example",
    "//evil.example",
    "/%09/evil.example",
    "/\t/evil.example",
    "/\\evil.example",
    "/%5Cevil.example",
    "/%2F/evil.example",
    "/%2f%2fevil.example",
    "/\n/evil.example",
    "/%E0%A4%A",
  ]) {
    assert.equal(safeRedirectPath(value, "/fallback"), "/fallback", String(value));
  }
});
