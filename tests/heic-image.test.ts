import assert from "node:assert/strict";
import test from "node:test";

// @ts-expect-error Node's type-stripping test runner requires the extension.
import { downscale, imageForClaude, sniffImageType } from "../lib/heic-image.ts";
test("leaves images at or under the long-edge cap untouched", () => {
  const data = new Uint8ClampedArray(4 * 3 * 4).fill(200);
  const result = downscale(4, 3, data, 4);
  assert.deepEqual([result.width, result.height], [4, 3]);
  assert.equal(result.data.length, data.length);
});

test("caps a 12MP phone photo at 1568px and keeps the aspect ratio", () => {
  const result = downscale(4032, 3024, new Uint8ClampedArray(4032 * 3024 * 4).fill(255), 1568);
  assert.deepEqual([result.width, result.height], [1568, 1176]);
  assert.equal(result.data.length, 1568 * 1176 * 4);
  assert.equal(result.data[0], 255);
});

test("averages pixels instead of dropping them", () => {
  // 2x1 image, black then white, shrunk to 1x1 -> mid grey.
  const data = new Uint8ClampedArray([0, 0, 0, 255, 255, 255, 255, 255]);
  const result = downscale(2, 1, data, 1);
  assert.deepEqual([...result.data], [127, 127, 127, 255]);
});

test("reads the real image type from the bytes, not the file name", async () => {
  const jfif = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
  assert.equal(sniffImageType(jfif), "image/jpeg");
  assert.equal(sniffImageType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), "image/png");
  assert.equal(sniffImageType(new TextEncoder().encode("\0\0\0\x18ftypheic\0\0\0\0")), "image/heic");
  assert.equal(sniffImageType(new TextEncoder().encode("%PDF-1.7")), null);
  // A JPEG saved as .heic (Dropbox does this) is passed through untouched.
  const result = await imageForClaude(jfif);
  assert.equal(result.mediaType, "image/jpeg");
  assert.deepEqual([...result.data], [...jfif]);
  await assert.rejects(imageForClaude(new TextEncoder().encode("not an image")), /could not be read/);
});
