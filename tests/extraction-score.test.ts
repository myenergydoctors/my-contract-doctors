import assert from "node:assert/strict";
import test from "node:test";

// @ts-expect-error Node's type-stripping test runner requires the extension.
import { draftKeyFromResponse, scoreDocument, summarize, type AnswerKey } from "../lib/eval/extraction-score.ts";

const key: AnswerKey = {
  file: "sample.pdf",
  status: "verified",
  invoices: [{
    invoice_number: "4161234567",
    invoice_date: "2023-07-21",
    vendor_slug: "cintas",
    total_due_cents: 15320,
    lines: [
      { raw_label: "SHIRT WORK LS", vendor_item_code: "X56-12", line_type: "charge", quantity: 11, unit_price_cents: 45, line_total_cents: 495 },
      { raw_label: "MAT 3X5 LOGO", vendor_item_code: "M35L", line_type: "charge", quantity: 2, unit_price_cents: 450, line_total_cents: 900 },
      { raw_label: "SERVICE CHARGE", line_type: "charge", quantity: 1, unit_price_cents: 1999, line_total_cents: 1999 },
    ],
  }],
};

const perfect = {
  document_type: "invoice",
  invoices: [{
    invoice_number: "4161234567", invoice_date: "2023-07-21", vendor_slug: "cintas", total_due_cents: 15320,
    line_items: key.invoices[0].lines.map(l => ({ ...l })),
  }],
};

test("a perfect extraction scores 1 everywhere", () => {
  const s = scoreDocument(key, perfect as never);
  assert.equal(s.overall, 1);
  assert.equal(s.invoices[0].lineTotalDiffCents, 0);
  assert.deepEqual(s.invoices[0].mismatches, []);
});

test("missing, extra and wrong lines are counted and named", () => {
  const got = structuredClone(perfect);
  got.invoices[0].invoice_number = "416-123-4567"; // punctuation-only difference still matches
  got.invoices[0].total_due_cents = 15000;
  got.invoices[0].line_items.pop(); // drop service charge
  got.invoices[0].line_items[1].quantity = 3; // wrong quantity on the mat
  got.invoices[0].line_items.push({ raw_label: "INVOICE TOTAL", line_type: "other", line_total_cents: 15320 } as never);

  const s = scoreDocument(key, got as never);
  const inv = s.invoices[0];
  assert.equal(inv.matched, true);
  assert.equal(inv.lines.expected, 3);
  assert.equal(inv.lines.predicted, 3);
  assert.equal(inv.lines.matched, 2);
  assert.equal(inv.header.total_due_cents.correct, 0);
  assert.equal(inv.header.invoice_number.correct, 1);
  assert.equal(inv.lineFields.quantity.correct, 1);
  assert.ok(inv.mismatches.some(m => m.includes('missing line "SERVICE CHARGE"')));
  assert.ok(inv.mismatches.some(m => m.includes('extra line "INVOICE TOTAL"')));
  assert.ok(s.overall < 1 && s.overall > 0.5);
});

test("returning the wrong number of invoices is penalized", () => {
  const twice = { ...perfect, invoices: [perfect.invoices[0], perfect.invoices[0]] };
  assert.equal(scoreDocument(key, twice as never).overall < 0.6, true);
  assert.equal(scoreDocument(key, { document_type: "invoice", invoices: [] } as never).invoices[0].matched, false);
});

test("draft keys mirror the model output and are never marked verified", () => {
  const draft = draftKeyFromResponse("sample.pdf", perfect as never);
  assert.equal(draft.status, "draft");
  assert.equal(draft.invoices[0].lines.length, 3);
  assert.equal(scoreDocument({ ...draft, status: "verified" }, perfect as never).overall, 1);
});

test("failed documents pull the run average down", () => {
  const s = scoreDocument(key, perfect as never);
  assert.equal(summarize([s], 0).meanOverall, 1);
  assert.equal(summarize([s], 1).meanOverall, 0.5);
  assert.equal(summarize([], 2).meanOverall, 0);
});

test("a key may list more than one acceptable product category", () => {
  const either = structuredClone(key);
  either.invoices[0].lines[0].product_slug = ["shirt-buttondown", "shirt-mechanic"];
  const got = structuredClone(perfect);
  (got.invoices[0].line_items[0] as { product_slug?: string }).product_slug = "shirt-mechanic";
  assert.equal(scoreDocument(either, got as never).overall, 1);
  (got.invoices[0].line_items[0] as { product_slug?: string }).product_slug = "shirt-polo";
  assert.ok(scoreDocument(either, got as never).overall < 1);
});
