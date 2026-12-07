#!/usr/bin/env node
// Agreement extraction eval: runs the production prompt, parser and quote check
// on private test agreements and scores them against human-checked answer keys.
//
// Usage (from the repo root):
//   node scripts/eval-agreements.mjs                    score every file that has a verified key
//   node scripts/eval-agreements.mjs --draft            write draft keys for agreements that have none
//   node scripts/eval-agreements.mjs --only "Charleston" limit to file names containing this text
//   node scripts/eval-agreements.mjs --model <id>       try another model against the same keys
//
// Test documents and keys stay OUTSIDE this repo (default: ../mcd/test-docs).
// They are customer documents and must never be committed or uploaded.
// Only Anthropic is called.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { createRequire } from "node:module";
import { loadRoute } from "../tests/helpers/load-route.mjs";
import { readPdfPageText } from "../tests/helpers/pdf-text.mjs";

const require = createRequire(import.meta.url);
const { PDFDocument } = require("pdf-lib");

const args = process.argv.slice(2);
const flag = name => args.includes(name);
const option = (name, fallback) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? args[i + 1] : fallback; };

const DOCS_DIR = resolve(option("--docs", "../mcd/test-docs"));
const EVAL_DIR = join(DOCS_DIR, "eval");
const KEYS_DIR = join(EVAL_DIR, "agreement-keys");
const RUNS_DIR = join(EVAL_DIR, "agreement-runs");
const ONLY = option("--only", "");
const DRAFT = flag("--draft");

// Sonnet: $3 in / $15 out per 1M tokens.
const INPUT_COST_PER_M = 3.0;
const OUTPUT_COST_PER_M = 15.0;

function loadEnv() {
  const env = {};
  const file = resolve(".env.local");
  if (!existsSync(file)) return env;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
  }
  return env;
}
const env = { ...loadEnv(), ...process.env };

const extraction = loadRoute("lib/agreement-extraction.ts", {});
const scoring = loadRoute("lib/eval/agreement-score.ts", {});
const { postAnthropicMessages } = loadRoute("lib/anthropic-request.ts", {});
const MODEL = option("--model", env.ANTHROPIC_MODEL || extraction.DEFAULT_AGREEMENT_MODEL);

const keyPath = file => join(KEYS_DIR, `${basename(file, ".pdf")}.json`);
const readJson = file => JSON.parse(readFileSync(file, "utf8"));

async function extract(file) {
  const bytes = new Uint8Array(readFileSync(file));
  const pages = (await PDFDocument.load(bytes)).getPageCount();
  const sourcePages = await readPdfPageText(bytes);
  const res = await postAnthropicMessages({
    model: MODEL,
    max_tokens: extraction.AGREEMENT_MAX_TOKENS,
    system: extraction.AGREEMENT_SYSTEM_PROMPT,
    messages: [{ role: "user", content: [
      { type: "document", source: { type: "base64", media_type: "application/pdf", data: Buffer.from(bytes).toString("base64") } },
      { type: "text", text: extraction.agreementUserPrompt(pages) },
    ] }],
  }, { apiKey: env.ANTHROPIC_API_KEY });
  const json = await res.json();
  if (!res.ok) throw new Error(`Anthropic ${res.status}: ${json?.error?.message || res.statusText}`);
  const usage = json.usage || {};
  const costCents = ((usage.input_tokens || 0) * INPUT_COST_PER_M + (usage.output_tokens || 0) * OUTPUT_COST_PER_M) / 10000;
  if (json.stop_reason === "max_tokens") throw Object.assign(new Error("Hit max_tokens"), { costCents });
  const text = json.content?.[0]?.text || "";
  try {
    const result = extraction.parseAgreementResponseText(text, pages);
    // Production rejects the whole document when a quote misses its page; so does the eval.
    const clauses = result.document_type === "agreement" ? extraction.verifiedAgreementClauses(result, pages, sourcePages) : [];
    const scanned = sourcePages.filter(page => !page.trim()).length;
    return { result, clauses, costCents, scanned, pages };
  } catch (error) {
    throw Object.assign(new Error(`Parse/validation failed: ${error.message}`), { costCents, text });
  }
}

function pickFiles() {
  const all = readdirSync(DOCS_DIR).filter(f => f.toLowerCase().endsWith(".pdf")).filter(f => !ONLY || f.includes(ONLY));
  if (DRAFT) return all.filter(f => !existsSync(keyPath(f)) && (ONLY || !/invoice/i.test(f)));
  return all.filter(f => existsSync(keyPath(f)) && readJson(keyPath(f)).status === "verified");
}

function previousRun() {
  if (!existsSync(RUNS_DIR)) return null;
  const runs = readdirSync(RUNS_DIR).filter(f => f.endsWith(".json")).sort();
  return runs.length ? readJson(join(RUNS_DIR, runs[runs.length - 1])) : null;
}

const pct = v => `${(v * 100).toFixed(1)}%`;

async function main() {
  if (!env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY is not set (.env.local).");
  if (!existsSync(DOCS_DIR)) throw new Error(`Test docs folder not found: ${DOCS_DIR}`);
  for (const dir of [EVAL_DIR, KEYS_DIR, RUNS_DIR]) mkdirSync(dir, { recursive: true });

  const files = pickFiles();
  if (!files.length) {
    console.log(DRAFT ? "Every matching agreement already has a key." : `No verified keys in ${KEYS_DIR}. Run with --draft, correct the drafts, then set "status": "verified".`);
    return;
  }
  console.log(`${DRAFT ? "Drafting" : "Scoring"} ${files.length} file(s) with ${MODEL}, prompt ${extraction.AGREEMENT_PROMPT_VERSION}\n`);

  const scores = [], failures = [];
  let totalCost = 0;
  for (const f of files) {
    const started = Date.now();
    try {
      const { result, clauses, costCents, scanned, pages } = await extract(join(DOCS_DIR, f));
      totalCost += costCents;
      const scanNote = scanned ? `, ${scanned}/${pages} page(s) have no text layer so quotes there are unverified` : "";
      if (DRAFT) {
        writeFileSync(keyPath(f), JSON.stringify(scoring.draftAgreementKey(f, result, clauses), null, 2));
        console.log(`  drafted  ${f}  (${clauses.length} clauses, ${costCents.toFixed(1)}¢${scanNote})`);
        continue;
      }
      const s = scoring.scoreAgreement(readJson(keyPath(f)), result, clauses);
      scores.push({ ...s, costCents, seconds: Math.round((Date.now() - started) / 1000) });
      console.log(`  ${pct(s.overall).padStart(6)}  ${f}  recall ${pct(s.recall)} (${s.matched}/${s.expected}), precision ${pct(s.precision)}, fields ${pct(s.fieldAccuracy)}, header ${pct(s.headerAccuracy)}${scanNote}`);
      for (const m of s.mismatches.slice(0, 10)) console.log(`           - ${m}`);
      for (const x of s.extras.slice(0, 5)) console.log(`           + extra ${x}`);
    } catch (error) {
      totalCost += error.costCents || 0;
      failures.push({ file: f, error: error.message });
      console.log(`  FAILED  ${f}: ${error.message}`);
    }
  }
  if (failures.length) process.exitCode = 1;
  if (DRAFT) {
    console.log(`\nDrafts are in ${KEYS_DIR}. Check each against the PDF (add any clause the model missed, fix kinds and notice days), then set "status": "verified". Cost ${totalCost.toFixed(1)}¢.`);
    return;
  }

  const summary = scoring.summarizeAgreements(scores, failures.length);
  const before = previousRun();
  const run = {
    ran_at: new Date().toISOString(), model: MODEL, prompt_version: extraction.AGREEMENT_PROMPT_VERSION,
    summary, cost_cents: Math.round(totalCost * 10) / 10, documents: scores, failures,
  };
  writeFileSync(join(RUNS_DIR, `${run.ran_at.replace(/[:.]/g, "-")}.json`), JSON.stringify(run, null, 2));

  console.log(`\nOverall ${pct(summary.meanOverall)}  (recall ${pct(summary.meanRecall)}, precision ${pct(summary.meanPrecision)}, fields ${pct(summary.meanFieldAccuracy)}, header ${pct(summary.meanHeaderAccuracy)})`);
  console.log(`${summary.documents} docs, ${summary.failed} failed, cost ${run.cost_cents}¢`);
  if (before?.summary) {
    const delta = summary.meanOverall - before.summary.meanOverall;
    console.log(`vs last run (${before.model}, ${before.prompt_version}): ${delta >= 0 ? "+" : ""}${(delta * 100).toFixed(1)} pts`);
  }
}

main().catch(error => { console.error(error.message); process.exit(1); });
