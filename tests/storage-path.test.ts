import test from "node:test";
import assert from "node:assert/strict";

// @ts-expect-error Node's type-stripping test runner requires the extension.
import { isOwnStoragePath } from "../lib/security/storage-path.ts";

const me = "11111111-2222-4333-8444-555555555555";
const victim = "99999999-8888-4777-8666-555555555555";

test("accepts the upload paths the app actually creates", () => {
  assert.equal(isOwnStoragePath(me, `${me}/1733160000000-Cintas_Invoice_Jul_23.pdf`), true);
  assert.equal(isOwnStoragePath(me, `${me}/agreement-1733160000000-Rental_Agreement.pdf`), true);
});

test("rejects traversal, encoding and nesting tricks that reach another customer", () => {
  for (const path of [
    `${me}/../${victim}/1733160000000-invoice.pdf`,
    `${me}/%2e%2e/${victim}/invoice.pdf`,
    `${me}/..%2f${victim}%2finvoice.pdf`,
    `${me}/..\\${victim}\\invoice.pdf`,
    `${me}//${victim}/invoice.pdf`,
    `${me}/sub/invoice.pdf`,
    `${me}/..`,
    `${me}/.hidden.pdf`,
    `${me}/`,
    `${victim}/invoice.pdf`,
    `${me}x/invoice.pdf`,
    `/${me}/invoice.pdf`,
  ]) {
    assert.equal(isOwnStoragePath(me, path), false, path);
  }
  assert.equal(isOwnStoragePath(me, undefined), false);
  assert.equal(isOwnStoragePath("", "/invoice.pdf"), false);
});
