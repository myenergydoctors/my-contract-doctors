// Cross-checks the numbers an extraction returned against each other, so one
// misread digit is caught (and, where two independent sources agree, fixed)
// before it reaches review or the pricing data. Pure functions: the extract
// route and the offline eval both run this through parseInvoiceExtractionText.
import type { AIInvoice, AILineItem } from "./invoice-extraction";

const TOLERANCE_CENTS = 1;
const LOW_CONFIDENCE = 0.5;

const near = (a: number, b: number, tolerance = TOLERANCE_CENTS) => Math.abs(a - b) <= tolerance;

/** "29650-1241" and "29650 1241" become "29650"; anything else is left as printed. */
export function normalizeServiceZip(zip: string | null | undefined): string | null {
  if (zip == null) return null;
  const trimmed = zip.trim();
  if (!trimmed) return null;
  const us = /^(\d{5})(?:[-\s]?\d{4})?$/.exec(trimmed);
  return us ? us[1] : trimmed;
}

/** Pre-tax subtotal as the priced rows add up (null when credit/discount rows make it ambiguous). */
export function grossFromLines(lines: AILineItem[] | undefined): number | null {
  if (!lines?.length) return null;
  if (lines.some(line => line.line_type === "credit" || line.line_type === "discount")) return null;
  let sum = 0;
  for (const line of lines) {
    const type = line.line_type ?? "charge";
    if (type !== "charge" && type !== "other") continue;
    if (line.line_total_cents == null) return null;
    sum += line.line_total_cents;
  }
  return sum;
}

/** Pre-tax subtotal implied by the printed bottom line. */
export function grossFromTotal(invoice: AIInvoice): number | null {
  if (invoice.total_due_cents == null) return null;
  return invoice.total_due_cents
    - (invoice.taxes_cents ?? 0)
    + (invoice.credits_cents ?? 0)
    - (invoice.past_balance_cents ?? 0)
    - (invoice.late_fees_cents ?? 0);
}

/** True when the printed quantity × rate does not give the printed row total. */
export function lineMathMismatch(line: AILineItem): boolean {
  const total = line.line_total_cents;
  const quantity = line.quantity;
  const rate = line.unit_rate ?? (line.unit_price_cents != null ? line.unit_price_cents / 100 : null);
  // $0 rows with a rate (no-charge replacements, included emblems) are normal.
  if (total == null || total === 0 || quantity == null || quantity === 0 || rate == null) return false;
  // unit_price_cents alone is rounded to the cent, so allow that rounding per unit.
  const tolerance = line.unit_rate != null ? TOLERANCE_CENTS : TOLERANCE_CENTS + Math.abs(quantity) * 0.5;
  return !near(Math.round(quantity * rate * 100), total, tolerance);
}

const PROGRAM_FEE_SLUGS = new Set(["fee-garment-replacement-program", "fee-garment-prep-program", "fee-emblem-program"]);

/**
 * True for a $0 row the model filed under a per-garment program fee whose label
 * is not the program line itself, e.g. Cintas "XLXEMB" emblem rows printed under
 * a garment. Left linked, they would count as customers getting the program free.
 * A real program line printed at $0 ("EMBLEM ADVANTAGE 0.00") keeps its link.
 */
export function isIncludedItemTaggedAsProgramFee(line: AILineItem): boolean {
  return line.product_slug != null
    && PROGRAM_FEE_SLUGS.has(line.product_slug)
    && line.line_total_cents === 0
    && !/advantage|program/i.test(line.raw_label ?? "");
}

/**
 * Returns the invoice with:
 * - service_zip cut to 5 digits,
 * - gross_charges_cents corrected or filled only when the row sum and the
 *   bottom line agree with each other and the printed reading does not,
 * - rows whose quantity × rate disagrees with their total marked low confidence.
 * Every change or doubt is written to reconciliation_notes / review_notes.
 */
export function reconcileInvoice(invoice: AIInvoice): AIInvoice {
  const notes: string[] = [];
  const fromLines = grossFromLines(invoice.line_items);
  const fromTotal = grossFromTotal(invoice);
  const sourcesAgree = fromLines != null && fromTotal != null && near(fromLines, fromTotal);
  let gross = invoice.gross_charges_cents ?? null;

  if (gross == null) {
    if (sourcesAgree) {
      gross = fromLines;
      notes.push(`gross_charges_cents filled with ${fromLines}: priced rows and total due agree.`);
    }
  } else if (!(fromLines != null && near(gross, fromLines)) && !(fromTotal != null && near(gross, fromTotal))) {
    if (sourcesAgree) {
      notes.push(`gross_charges_cents read as ${gross}, corrected to ${fromLines}: priced rows and total due both give ${fromLines}.`);
      gross = fromLines;
    } else {
      notes.push(`gross_charges_cents ${gross} does not match priced rows (${fromLines ?? "n/a"}) or total due less tax (${fromTotal ?? "n/a"}).`);
    }
  } else if (fromLines != null && fromTotal != null && !sourcesAgree) {
    notes.push(`priced rows add to ${fromLines} but total due implies ${fromTotal}; a row or the tax may be misread.`);
  }

  let mismatchedRows = 0;
  let clearedProgramRows = 0;
  const lineItems = invoice.line_items?.map(original => {
    let line = original;
    if (isIncludedItemTaggedAsProgramFee(line)) {
      clearedProgramRows++;
      line = { ...line, product_slug: null };
    }
    if (!lineMathMismatch(line)) return line;
    mismatchedRows++;
    return {
      ...line,
      extraction_confidence: Math.min(line.extraction_confidence ?? 1, LOW_CONFIDENCE),
      review_notes: [...(line.review_notes ?? []), "Quantity × unit rate does not equal the printed line total; check the rate."],
    };
  });
  if (clearedProgramRows) notes.push(`${clearedProgramRows} $0 row(s) unlinked from a program fee: an item printed under a garment, not the program charge.`);
  if (mismatchedRows) notes.push(`${mismatchedRows} row(s) where quantity × rate does not equal the line total.`);

  return {
    ...invoice,
    service_zip: normalizeServiceZip(invoice.service_zip),
    gross_charges_cents: gross,
    ...(lineItems && { line_items: lineItems }),
    ...(notes.length && { reconciliation_notes: [...(invoice.reconciliation_notes ?? []), ...notes] }),
  };
}

const alnum = (value: string) => value.replace(/[^a-z0-9]/gi, "").toUpperCase();
const differsByOneCharacter = (a: string, b: string) => {
  if (a.length !== b.length) return false;
  let differences = 0;
  for (let index = 0; index < a.length; index++) if (a[index] !== b[index] && ++differences > 1) return false;
  return differences === 1;
};

/**
 * Checks each invoice number against the PDF's own text layer (read
 * independently of the model). A number found as printed is left alone.
 * Anything else gets a note naming any number on the invoice's own pages that
 * is one character away, so a reviewer can check the scan. It never rewrites
 * the number: a scanned PDF's text layer is OCR and can be the one that is
 * wrong (Invoices-1 prints 4156790865; its OCR layer says 4156290865).
 * Scans with no text layer are skipped.
 */
export function checkInvoiceNumbersAgainstText(invoices: AIInvoice[], sourcePages: string[]): AIInvoice[] {
  const allText = sourcePages.join(" ");
  if (!/\d/.test(allText)) return invoices;
  const tokensOf = (text: string) => new Set((text.match(/[A-Za-z0-9][A-Za-z0-9-]*/g) ?? []).map(alnum).filter(token => token.length >= 4));
  const everyToken = tokensOf(allText);
  const otherNumbers = new Set(invoices.map(invoice => alnum(invoice.invoice_number ?? "")).filter(Boolean));

  return invoices.map(invoice => {
    const printed = alnum(invoice.invoice_number ?? "");
    if (printed.length < 4 || everyToken.has(printed)) return invoice;
    const start = invoice.source_page_start ?? null, end = invoice.source_page_end ?? start;
    const rangeKnown = start != null && end != null && start >= 1 && end >= start && end <= sourcePages.length;
    const ownTokens = rangeKnown ? tokensOf(sourcePages.slice(start - 1, end).join(" ")) : new Set<string>();
    const candidates = [...ownTokens].filter(token => !otherNumbers.has(token) && differsByOneCharacter(token, printed));
    return {
      ...invoice,
      reconciliation_notes: [...(invoice.reconciliation_notes ?? []), `invoice_number ${invoice.invoice_number} is not in the PDF text layer${candidates.length ? ` (close match${candidates.length > 1 ? "es" : ""}: ${candidates.join(", ")})` : ""}; check it against the document.`],
    };
  });
}
