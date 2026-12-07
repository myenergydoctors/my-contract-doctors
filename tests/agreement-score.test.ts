import assert from "node:assert/strict";
import test from "node:test";

import type { AgreementKey } from "../lib/eval/agreement-score.ts";
import { loadRoute } from "./helpers/load-route.mjs";

// The scorer imports other lib modules, so load it the way the eval script does.
const { draftAgreementKey, phraseMatches, scoreAgreement, summarizeAgreements } = loadRoute("lib/eval/agreement-score.ts", {});

const clause = (kind: string, page: number, text: string, extra: Record<string, unknown> = {}) => ({
  id: `${kind}-1`, kind, title: kind, risk: "medium", sourcePage: page, contractText: text,
  plainEnglish: "", recommendedAction: "", noticeDays: null, deadline: null, estimatedFinancialExposureCents: null,
  assessment: "obligation", sourceVerified: true, ...extra,
}) as never;

const key: AgreementKey = {
  file: "sample.pdf",
  status: "verified",
  document_type: "agreement",
  expiration_date: "2026-03-01",
  clauses: [
    { kind: "auto_renewal", phrase: "shall automatically renew for successive", source_page: 2, notice_days: 90, assessment: "obligation" },
    { kind: "minimum_commitment", phrase: "no minimum weekly charge applies", source_page: 3, assessment: "protection" },
  ],
};
const result = { document_type: "agreement", expiration_date: "2026-03-01" };

test("phrase matching tolerates spacing, quotes, case and a dropped word", () => {
  assert.equal(phraseMatches("shall automatically renew for successive", "This Agreement SHALL  automatically renew for successive 60-month terms"), true);
  assert.equal(phraseMatches("Customer’s “written notice” of termination", 'customer\'s "written notice" of termination by certified mail'), true);
  assert.equal(phraseMatches("shall automatically renew for successive terms", "shall automatically renew for successive"), true);
  assert.equal(phraseMatches("shall automatically renew", "may be terminated at any time"), false);
});

test("a perfect extraction scores 100%", () => {
  const score = scoreAgreement(key, result, [
    clause("auto_renewal", 2, "This Agreement shall automatically renew for successive terms", { noticeDays: 90 }),
    clause("minimum_commitment", 3, "No minimum weekly charge applies.", { assessment: "protection" }),
  ]);
  assert.equal(score.overall, 1);
  assert.equal(score.mismatches.length, 0);
});

test("a missed clause, a wrong kind, a wrong field and an extra are each reported", () => {
  const score = scoreAgreement(key, { ...result, expiration_date: "2026-03-02" }, [
    clause("other", 2, "shall automatically renew for successive terms", { noticeDays: 90 }),
    clause("fee_rights", 4, "Customer shall pay an energy surcharge"),
  ]);
  assert.equal(score.matched, 0);
  assert.equal(score.recall, 0);
  assert.equal(score.precision, 0);
  assert.match(score.mismatches.join("\n"), /expiration_date/);
  assert.match(score.mismatches.join("\n"), /auto_renewal .* found as other/);
  assert.match(score.mismatches.join("\n"), /missed minimum_commitment/);
  assert.equal(score.extras.length, 2);

  const fields = scoreAgreement(key, result, [
    clause("auto_renewal", 2, "shall automatically renew for successive terms", { noticeDays: 60 }),
    clause("minimum_commitment", 3, "no minimum weekly charge applies", { assessment: "obligation" }),
  ]);
  assert.equal(fields.recall, 1);
  assert.equal(fields.fieldAccuracy, 3 / 5);
  assert.match(fields.mismatches.join("\n"), /notice_days: expected 90, got 60/);
  assert.match(fields.mismatches.join("\n"), /assessment: expected "protection", got "obligation"/);
});

test("draft keys copy the run, start as draft, and failed docs pull the mean down", () => {
  const draft = draftAgreementKey("a.pdf", result, [clause("auto_renewal", 2, "This Agreement shall automatically renew for successive terms of sixty months unless either party gives notice", { noticeDays: 90 })]);
  assert.equal(draft.status, "draft");
  assert.equal(draft.clauses[0].phrase.split(" ").length, 14);
  assert.equal(draft.clauses[0].notice_days, 90);
  const perfect = scoreAgreement(key, result, [
    clause("auto_renewal", 2, "shall automatically renew for successive", { noticeDays: 90 }),
    clause("minimum_commitment", 3, "no minimum weekly charge applies", { assessment: "protection" }),
  ]);
  assert.equal(summarizeAgreements([perfect], 1).meanOverall, 0.5);
});
