import assert from "node:assert/strict";
import test from "node:test";

// @ts-expect-error Node's type-stripping test runner requires the extension.
import { checkInvoiceNumbersAgainstText, lineMathMismatch, normalizeServiceZip, reconcileInvoice } from "../lib/invoice-reconciliation.ts";

// Cintas 4156790865: rows 272.25 + service charge 11.96 = 284.21, tax 1.48, total 285.69.
const rows = () => [
  { raw_label: "STRIPE SWIPE TOWEL", line_type: "charge" as const, quantity: 200, unit_rate: 0.377, line_total_cents: 7540 },
  { raw_label: "OTHER ROWS", line_type: "charge" as const, line_total_cents: 19685 },
  { raw_label: "SERVICE CHARGE", line_type: "charge" as const, line_total_cents: 1196 },
  { raw_label: "SALES TAX", line_type: "tax" as const, line_total_cents: 148 },
];

test("cuts ZIP+4 to five digits and leaves other values as printed", () => {
  assert.equal(normalizeServiceZip("29650-1241"), "29650");
  assert.equal(normalizeServiceZip(" 04101 2407 "), "04101");
  assert.equal(normalizeServiceZip("04005"), "04005");
  assert.equal(normalizeServiceZip("K1A 0B1"), "K1A 0B1");
  assert.equal(normalizeServiceZip(""), null);
});

test("corrects a misread pre-tax subtotal when the rows and the bottom line agree", () => {
  const result = reconcileInvoice({ gross_charges_cents: 29421, taxes_cents: 148, total_due_cents: 28569, line_items: rows() });
  assert.equal(result.gross_charges_cents, 28421);
  assert.match(result.reconciliation_notes[0], /read as 29421, corrected to 28421/);
});

test("keeps a printed subtotal that matches and adds no notes", () => {
  const result = reconcileInvoice({ gross_charges_cents: 28421, taxes_cents: 148, total_due_cents: 28569, line_items: rows(), service_zip: "04101-2407" });
  assert.equal(result.gross_charges_cents, 28421);
  assert.equal(result.service_zip, "04101");
  assert.equal(result.reconciliation_notes, undefined);
});

test("fills a missing subtotal only when two sources agree", () => {
  assert.equal(reconcileInvoice({ taxes_cents: 148, total_due_cents: 28569, line_items: rows() }).gross_charges_cents, 28421);
  assert.equal(reconcileInvoice({ taxes_cents: 148, total_due_cents: 30000, line_items: rows() }).gross_charges_cents, null);
});

test("flags, but does not change, a subtotal no other number supports", () => {
  const result = reconcileInvoice({ gross_charges_cents: 50000, taxes_cents: 148, total_due_cents: 30000, line_items: rows() });
  assert.equal(result.gross_charges_cents, 50000);
  assert.match(result.reconciliation_notes[0], /does not match/);
});

test("unlinks $0 garment emblem rows from the program fee, keeps real program lines", () => {
  const emblem = { raw_label: "PRESCOTT DD/WHT/WHT/PCK", vendor_item_code: "XLXEMB", line_type: "charge" as const, quantity: 1, line_total_cents: 0, product_slug: "fee-emblem-program" };
  const waived = { raw_label: "EMBLEM ADVANTAGE", line_type: "charge" as const, quantity: 300, line_total_cents: 0, product_slug: "fee-emblem-program" };
  const paid = { raw_label: "EMBLEM ADVANTAGE", line_type: "charge" as const, quantity: 300, unit_rate: 0.09, line_total_cents: 2700, product_slug: "fee-emblem-program" };
  const result = reconcileInvoice({ total_due_cents: 2700, line_items: [emblem, waived, paid] });
  assert.deepEqual(result.line_items.map(line => line.product_slug), [null, "fee-emblem-program", "fee-emblem-program"]);
  assert.match(result.reconciliation_notes.join(" "), /1 \$0 row\(s\) unlinked/);
});

test("marks a row whose quantity x rate misses its total for review", () => {
  // Jul 23: printed 1 x 1.91 = 1.91, read as 0.99.
  const misread = { raw_label: "FR COAT 5XLLS", line_type: "charge" as const, quantity: 1, unit_rate: 0.99, unit_price_cents: 99, line_total_cents: 191, extraction_confidence: 0.95 };
  assert.equal(lineMathMismatch(misread), true);
  assert.equal(lineMathMismatch(rows()[0]), false);
  // No-charge rows that still print a rate are normal.
  assert.equal(lineMathMismatch({ raw_label: "EMBLEM", quantity: 1, unit_rate: 2.5, line_total_cents: 0 }), false);
  const result = reconcileInvoice({ gross_charges_cents: 191, total_due_cents: 191, line_items: [misread] });
  assert.equal(result.line_items[0].extraction_confidence, 0.5);
  assert.match(result.line_items[0].review_notes[0], /does not equal/);
  assert.equal(result.line_items[0].unit_rate, 0.99);
});

test("flags invoice numbers missing from the PDF text layer without rewriting them", () => {
  const pages = ["CINTAS INVOICE 4156790865 DATE 07/21/23", "INVOICE 4156790866 PAGE 2", ""];
  const [fixed, sibling] = checkInvoiceNumbersAgainstText([
    { invoice_number: "4156290865", source_page_start: 1, source_page_end: 1 },
    { invoice_number: "4156790866", source_page_start: 2, source_page_end: 2 },
  ], pages);
  const [found] = checkInvoiceNumbersAgainstText([{ invoice_number: "4156790865", source_page_start: 1, source_page_end: 1 }], pages);
  // OCR text layers can be the wrong side, so the number is flagged, never changed.
  assert.equal(fixed.invoice_number, "4156290865");
  assert.match(fixed.reconciliation_notes[0], /4156290865 is not in the PDF text layer \(close match: 4156790865\)/);
  assert.equal(sibling.reconciliation_notes, undefined);
  assert.equal(found.reconciliation_notes, undefined);
});

test("never suggests another invoice in the file, and skips scans with no text", () => {
  const pages = ["INVOICE 4156790866"];
  // 4156790867 is one digit from 4156790866, but that is the other invoice in the file.
  const [a] = checkInvoiceNumbersAgainstText([
    { invoice_number: "4156790867", source_page_start: 1, source_page_end: 1 },
    { invoice_number: "4156790866", source_page_start: 1, source_page_end: 1 },
  ], pages);
  assert.equal(a.invoice_number, "4156790867");
  assert.match(a.reconciliation_notes[0], /not in the PDF text layer/);
  const [b] = checkInvoiceNumbersAgainstText([{ invoice_number: "4156290865" }], ["INVOICE 4156790865"]);
  assert.equal(b.invoice_number, "4156290865");
  assert.match(b.reconciliation_notes[0], /check it against the document/);
  const scan = [{ invoice_number: "4156290865", source_page_start: 1, source_page_end: 1 }];
  assert.deepEqual(checkInvoiceNumbersAgainstText(scan, [" "]), scan);
});
