// Scores one invoice extraction against a human-checked answer key.
// Pure functions only: the eval runner, tests and (later) the promotion gate
// all use this, so a prompt or model change is judged the same way every time.
import type { AIInvoice, AILineItem, AIResponse } from "../invoice-extraction";

export type KeyLine = {
  raw_label: string;
  vendor_item_code?: string | null;
  line_type?: string | null;
  quantity?: number | null;
  unit_price_cents?: number | null;
  line_total_cents?: number | null;
  /** A list means any of these is right (a garment that fits two categories). */
  product_slug?: string | string[] | null;
  source_page?: number | null;
};

export type KeyInvoice = {
  invoice_number?: string | null;
  invoice_date?: string | null;
  vendor_slug?: string | null;
  period_start?: string | null;
  period_end?: string | null;
  service_zip?: string | null;
  gross_charges_cents?: number | null;
  taxes_cents?: number | null;
  total_due_cents?: number | null;
  lines: KeyLine[];
};

export type AnswerKey = {
  file: string;
  status: "draft" | "verified";
  document_type?: string;
  invoices: KeyInvoice[];
};

export const HEADER_FIELDS = [
  "invoice_number", "invoice_date", "vendor_slug", "period_start", "period_end",
  "service_zip", "gross_charges_cents", "taxes_cents", "total_due_cents",
] as const;
export const LINE_FIELDS = ["vendor_item_code", "line_type", "quantity", "unit_price_cents", "line_total_cents", "product_slug"] as const;

export type FieldTally = { correct: number; total: number };
export type InvoiceScore = {
  invoice_number: string | null;
  matched: boolean;
  header: Record<string, FieldTally>;
  lines: { expected: number; predicted: number; matched: number; precision: number; recall: number; f1: number };
  lineFields: Record<string, FieldTally>;
  lineTotalDiffCents: number | null;
  mismatches: string[];
};
export type DocumentScore = {
  file: string;
  invoicesExpected: number;
  invoicesPredicted: number;
  invoices: InvoiceScore[];
  headerAccuracy: number;
  lineF1: number;
  lineFieldAccuracy: number;
  overall: number;
};

const norm = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase().replace(/\s+/g, " ") : v);
const normCode = (v: unknown) => (typeof v === "string" ? v.replace(/[^a-z0-9]/gi, "").toLowerCase() : v);

function same(field: string, expected: unknown, actual: unknown): boolean {
  expected = expected ?? null; actual = actual ?? null; // absent and null both mean "not on the invoice"
  if (Array.isArray(expected)) return expected.some(option => same(field, option, actual));
  if (field === "invoice_number" || field === "vendor_item_code") return normCode(expected) === normCode(actual);
  if (field === "quantity" && typeof expected === "number" && typeof actual === "number") return Math.abs(expected - actual) < 1e-6;
  return norm(expected) === norm(actual);
}

function tokens(label: string): Set<string> {
  return new Set(label.toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length > 1));
}
function labelSimilarity(a: string, b: string): number {
  const ta = tokens(a), tb = tokens(b);
  if (!ta.size || !tb.size) return 0;
  let both = 0;
  for (const t of ta) if (tb.has(t)) both++;
  return both / (ta.size + tb.size - both);
}

// How strongly a predicted line looks like a key line. Below 1 is no match.
function lineAffinity(key: KeyLine, got: AILineItem): number {
  let score = 0;
  if (key.vendor_item_code && got.vendor_item_code && same("vendor_item_code", key.vendor_item_code, got.vendor_item_code)) score += 2;
  if (key.line_total_cents != null && key.line_total_cents === got.line_total_cents) score += 1.5;
  if (key.source_page != null && key.source_page === got.source_page) score += 0.25;
  score += 2 * labelSimilarity(key.raw_label, got.raw_label ?? "");
  return score;
}

function tally(into: Record<string, FieldTally>, field: string, ok: boolean) {
  const t = (into[field] ??= { correct: 0, total: 0 });
  t.total++;
  if (ok) t.correct++;
}

function ratio(t: { correct: number; total: number }[]): number {
  const total = t.reduce((s, x) => s + x.total, 0);
  return total ? t.reduce((s, x) => s + x.correct, 0) / total : 1;
}

export function scoreInvoice(key: KeyInvoice, got: AIInvoice | undefined): InvoiceScore {
  const mismatches: string[] = [];
  const header: Record<string, FieldTally> = {};
  const lineFields: Record<string, FieldTally> = {};
  const predictedLines = got?.line_items ?? [];

  for (const field of HEADER_FIELDS) {
    if (key[field] === undefined) continue; // not checked in this key
    const actual = got?.[field as keyof AIInvoice];
    const ok = same(field, key[field], actual);
    tally(header, field, ok);
    if (!ok) mismatches.push(`header ${field}: expected ${JSON.stringify(key[field])}, got ${JSON.stringify(actual ?? null)}`);
  }

  // Greedy one-to-one matching, strongest pairs first.
  const pairs: { k: number; g: number; s: number }[] = [];
  key.lines.forEach((kl, k) => predictedLines.forEach((gl, g) => {
    const s = lineAffinity(kl, gl);
    if (s >= 1) pairs.push({ k, g, s });
  }));
  pairs.sort((a, b) => b.s - a.s);
  const usedK = new Set<number>(), usedG = new Set<number>();
  const matches: [KeyLine, AILineItem][] = [];
  for (const p of pairs) {
    if (usedK.has(p.k) || usedG.has(p.g)) continue;
    usedK.add(p.k); usedG.add(p.g);
    matches.push([key.lines[p.k], predictedLines[p.g]]);
  }

  for (const [kl, gl] of matches) {
    for (const field of LINE_FIELDS) {
      if (kl[field] === undefined) continue;
      const ok = same(field, kl[field], gl[field as keyof AILineItem]);
      tally(lineFields, field, ok);
      if (!ok) mismatches.push(`line "${kl.raw_label}" ${field}: expected ${JSON.stringify(kl[field])}, got ${JSON.stringify(gl[field as keyof AILineItem] ?? null)}`);
    }
  }
  key.lines.forEach((kl, i) => { if (!usedK.has(i)) mismatches.push(`missing line "${kl.raw_label}"`); });
  predictedLines.forEach((gl, i) => { if (!usedG.has(i)) mismatches.push(`extra line "${gl.raw_label}"`); });

  const expected = key.lines.length, predicted = predictedLines.length, matched = matches.length;
  const precision = predicted ? matched / predicted : expected ? 0 : 1;
  const recall = expected ? matched / expected : 1;
  const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;

  const keySum = key.lines.every(l => typeof l.line_total_cents === "number")
    ? key.lines.reduce((s, l) => s + (l.line_total_cents as number), 0) : null;
  const gotSum = predictedLines.reduce((s, l) => s + (typeof l.line_total_cents === "number" ? l.line_total_cents : 0), 0);

  return {
    invoice_number: key.invoice_number ?? null,
    matched: !!got,
    header,
    lines: { expected, predicted, matched, precision, recall, f1 },
    lineFields,
    lineTotalDiffCents: keySum === null ? null : gotSum - keySum,
    mismatches,
  };
}

export function scoreDocument(key: AnswerKey, response: AIResponse): DocumentScore {
  const predicted = response.invoices ?? [];
  const used = new Set<number>();
  const invoices = key.invoices.map((ki, index) => {
    let at = ki.invoice_number
      ? predicted.findIndex((p, i) => !used.has(i) && same("invoice_number", ki.invoice_number, p.invoice_number))
      : -1;
    if (at < 0 && !used.has(index) && index < predicted.length) at = index;
    if (at >= 0) used.add(at);
    return scoreInvoice(ki, at >= 0 ? predicted[at] : undefined);
  });

  const headerAccuracy = ratio(invoices.flatMap(i => Object.values(i.header)));
  const lineFieldAccuracy = ratio(invoices.flatMap(i => Object.values(i.lineFields)));
  const exp = invoices.reduce((s, i) => s + i.lines.expected, 0);
  const pred = predicted.reduce((s, p) => s + (p.line_items?.length ?? 0), 0);
  const hit = invoices.reduce((s, i) => s + i.lines.matched, 0);
  const p = pred ? hit / pred : exp ? 0 : 1, r = exp ? hit / exp : 1;
  const lineF1 = p + r ? (2 * p * r) / (p + r) : 0;
  const countPenalty = predicted.length === key.invoices.length ? 1 : 0.5;

  return {
    file: key.file,
    invoicesExpected: key.invoices.length,
    invoicesPredicted: predicted.length,
    invoices,
    headerAccuracy,
    lineF1,
    lineFieldAccuracy,
    overall: countPenalty * (headerAccuracy + lineF1 + lineFieldAccuracy) / 3,
  };
}

// A draft key is the model's own answer reshaped for a person to correct.
// It is never used for scoring until its status is changed to "verified".
export function draftKeyFromResponse(file: string, response: AIResponse): AnswerKey {
  return {
    file,
    status: "draft",
    document_type: response.document_type,
    invoices: (response.invoices ?? []).map(inv => ({
      invoice_number: inv.invoice_number ?? null,
      invoice_date: inv.invoice_date ?? null,
      vendor_slug: inv.vendor_slug ?? null,
      period_start: inv.period_start ?? null,
      period_end: inv.period_end ?? null,
      service_zip: inv.service_zip ?? null,
      gross_charges_cents: inv.gross_charges_cents ?? null,
      taxes_cents: inv.taxes_cents ?? null,
      total_due_cents: inv.total_due_cents ?? null,
      lines: (inv.line_items ?? []).map(l => ({
        raw_label: l.raw_label,
        vendor_item_code: l.vendor_item_code ?? null,
        line_type: l.line_type ?? null,
        quantity: l.quantity ?? null,
        unit_price_cents: l.unit_price_cents ?? null,
        line_total_cents: l.line_total_cents ?? null,
        product_slug: l.product_slug ?? null,
        source_page: l.source_page ?? null,
      })),
    })),
  };
}

export type RunSummary = { documents: number; failed: number; meanOverall: number; meanLineF1: number; meanHeaderAccuracy: number; meanLineFieldAccuracy: number };
export function summarize(scores: DocumentScore[], failed: number): RunSummary {
  const n = scores.length || 1;
  const mean = (f: (s: DocumentScore) => number) => scores.reduce((s, d) => s + f(d), 0) / n;
  // A document that failed to parse scores zero, so failures pull the mean down.
  const withFailures = (v: number) => (scores.length ? (v * scores.length) / (scores.length + failed) : 0);
  return {
    documents: scores.length + failed,
    failed,
    meanOverall: withFailures(mean(s => s.overall)),
    meanLineF1: withFailures(mean(s => s.lineF1)),
    meanHeaderAccuracy: withFailures(mean(s => s.headerAccuracy)),
    meanLineFieldAccuracy: withFailures(mean(s => s.lineFieldAccuracy)),
  };
}
