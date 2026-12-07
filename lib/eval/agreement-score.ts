// Scores one agreement extraction against a human-checked answer key.
// Pure functions: the agreement eval runner and tests use this, so a prompt or
// model change is judged the same way every time.
//
// A key lists the clauses a reviewer expects to be flagged. Each one names its
// kind and a short phrase copied from the contract; the model's quote only has
// to contain that phrase (or nearly all of its words), not match it exactly.
import { normalizeSourceText } from "../agreement-evidence";
import type { AIAgreementResult, VerifiedClause } from "../agreement-extraction";

export type KeyClause = {
  kind: string;
  /** A short distinctive phrase copied from the contract, e.g. "automatically renew for successive". */
  phrase: string;
  source_page?: number | null;
  notice_days?: number | null;
  assessment?: "obligation" | "protection" | "mixed" | "uncertain" | null;
  /** Free text for the reviewer; not scored. */
  note?: string;
};

export type AgreementKey = {
  file: string;
  status: "draft" | "verified";
  document_type?: string;
  vendor?: string | null;
  agreement_number?: string | null;
  effective_date?: string | null;
  expiration_date?: string | null;
  clauses: KeyClause[];
};

export const AGREEMENT_HEADER_FIELDS = ["document_type", "vendor", "agreement_number", "effective_date", "expiration_date"] as const;
export const CLAUSE_FIELDS = ["source_page", "notice_days", "assessment"] as const;

export type Tally = { correct: number; total: number };
export type AgreementScore = {
  file: string;
  expected: number;
  predicted: number;
  matched: number;
  recall: number;
  precision: number;
  header: Record<string, Tally>;
  clauseFields: Record<string, Tally>;
  headerAccuracy: number;
  fieldAccuracy: number;
  overall: number;
  mismatches: string[];
  extras: string[];
};

const words = (text: string) => normalizeSourceText(text).toLowerCase().replace(/[^a-z0-9%$ ]/g, " ").split(/\s+/).filter(Boolean);
const flat = (text: string) => words(text).join(" ");
const short = (text: string, max = 70) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** True when the model's quote contains the key phrase, or at least 80% of its words in any order. */
export function phraseMatches(phrase: string, quote: string): boolean {
  const needle = flat(phrase);
  if (!needle) return false;
  const haystack = flat(quote);
  if (haystack.includes(needle)) return true;
  const have = new Set(words(quote));
  const want = words(phrase);
  return want.filter(word => have.has(word)).length / want.length >= 0.8;
}

const ratio = (t: Tally) => (t.total ? t.correct / t.total : 1);
const sumTallies = (tallies: Record<string, Tally>) => Object.values(tallies).reduce((a, t) => ({ correct: a.correct + t.correct, total: a.total + t.total }), { correct: 0, total: 0 });
const sameText = (a: unknown, b: unknown) => (typeof a === "string" && typeof b === "string" ? flat(a) === flat(b) : a === b);

export function scoreAgreement(key: AgreementKey, result: AIAgreementResult, clauses: VerifiedClause[]): AgreementScore {
  const mismatches: string[] = [];
  const header: Record<string, Tally> = {};
  for (const field of AGREEMENT_HEADER_FIELDS) {
    const expected = key[field];
    if (expected === undefined) continue;
    const got = result[field] ?? null;
    const ok = sameText(expected, got);
    header[field] = { correct: ok ? 1 : 0, total: 1 };
    if (!ok) mismatches.push(`header ${field}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(got)}`);
  }

  const clauseFields: Record<string, Tally> = Object.fromEntries(CLAUSE_FIELDS.map(f => [f, { correct: 0, total: 0 }]));
  const used = new Set<number>();
  let matched = 0;
  for (const want of key.clauses) {
    const candidates = clauses.map((c, i) => ({ c, i })).filter(({ c, i }) => !used.has(i) && phraseMatches(want.phrase, c.contractText));
    const hit = candidates.find(({ c }) => c.kind === want.kind && c.sourcePage === want.source_page)
      ?? candidates.find(({ c }) => c.kind === want.kind);
    if (!hit) {
      const wrongKind = candidates[0];
      mismatches.push(wrongKind
        ? `${want.kind} "${short(want.phrase)}" found as ${wrongKind.c.kind}`
        : `missed ${want.kind} "${short(want.phrase)}"`);
      continue;
    }
    used.add(hit.i);
    matched++;
    const got = hit.c;
    const compare = (field: typeof CLAUSE_FIELDS[number], expected: unknown, actual: unknown) => {
      if (expected === undefined) return;
      clauseFields[field].total++;
      if (expected === (actual ?? null)) clauseFields[field].correct++;
      else mismatches.push(`${want.kind} "${short(want.phrase, 40)}" ${field}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual ?? null)}`);
    };
    compare("source_page", want.source_page, got.sourcePage);
    compare("notice_days", want.notice_days, got.noticeDays);
    compare("assessment", want.assessment, got.assessment);
  }

  const extras = clauses.filter((_, i) => !used.has(i)).map(c => `${c.kind} p${c.sourcePage} "${short(c.contractText)}"`);
  const expected = key.clauses.length;
  const predicted = clauses.length;
  const recall = expected ? matched / expected : predicted ? 0 : 1;
  const precision = predicted ? matched / predicted : expected ? 0 : 1;
  const headerAccuracy = ratio(sumTallies(header));
  const fieldAccuracy = ratio(sumTallies(clauseFields));
  // A missed clause is the costly failure (a renewal deadline nobody sees), so recall counts double.
  const overall = (2 * recall + precision + fieldAccuracy + headerAccuracy) / 5;
  return { file: key.file, expected, predicted, matched, recall, precision, header, clauseFields, headerAccuracy, fieldAccuracy, overall, mismatches, extras };
}

/** First-pass key from a model run. A person must check it against the PDF before setting status "verified". */
export function draftAgreementKey(file: string, result: AIAgreementResult, clauses: VerifiedClause[]): AgreementKey {
  return {
    file,
    status: "draft",
    document_type: result.document_type ?? null as never,
    vendor: result.vendor ?? null,
    agreement_number: result.agreement_number ?? null,
    effective_date: result.effective_date ?? null,
    expiration_date: result.expiration_date ?? null,
    clauses: clauses.map(c => ({
      kind: c.kind,
      phrase: normalizeSourceText(c.contractText).split(" ").slice(0, 14).join(" "),
      source_page: c.sourcePage,
      notice_days: c.noticeDays,
      assessment: c.assessment ?? null,
    })),
  };
}

export type AgreementRunSummary = { documents: number; failed: number; meanOverall: number; meanRecall: number; meanPrecision: number; meanFieldAccuracy: number; meanHeaderAccuracy: number };
export function summarizeAgreements(scores: AgreementScore[], failed: number): AgreementRunSummary {
  const n = scores.length || 1;
  const mean = (f: (s: AgreementScore) => number) => scores.reduce((s, d) => s + f(d), 0) / n;
  // A document that failed scores zero, so failures pull the mean down.
  const withFailures = (v: number) => (scores.length ? (v * scores.length) / (scores.length + failed) : 0);
  return {
    documents: scores.length + failed,
    failed,
    meanOverall: withFailures(mean(s => s.overall)),
    meanRecall: withFailures(mean(s => s.recall)),
    meanPrecision: withFailures(mean(s => s.precision)),
    meanFieldAccuracy: withFailures(mean(s => s.fieldAccuracy)),
    meanHeaderAccuracy: withFailures(mean(s => s.headerAccuracy)),
  };
}
