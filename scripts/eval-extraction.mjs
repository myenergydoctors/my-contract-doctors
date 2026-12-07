#!/usr/bin/env node
// Invoice extraction eval: runs the production prompt and parser on a fixed set
// of private test invoices and scores them against human-checked answer keys.
//
// Usage (from the repo root):
//   node scripts/eval-extraction.mjs                      score every file that has a verified key
//   node scripts/eval-extraction.mjs --draft              write draft keys for invoices that have none
//   node scripts/eval-extraction.mjs --only "Jul 23"      limit to file names containing this text
//   node scripts/eval-extraction.mjs --model <id>         try another model against the same keys
//   node scripts/eval-extraction.mjs --refresh-catalog    re-read vendors/products from Supabase
//
// Test documents and keys stay OUTSIDE this repo (default: ../mcd/test-docs).
// They are customer-style documents and must never be committed or uploaded.
// Only Anthropic (extraction) and a read-only Supabase catalog query are called.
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
const KEYS_DIR = join(EVAL_DIR, "keys");
const RUNS_DIR = join(EVAL_DIR, "runs");
const CATALOG_FILE = join(EVAL_DIR, "catalog-snapshot.json");
const ONLY = option("--only", "");
const DRAFT = flag("--draft");

// Same prices the extract route uses for its cost log (Sonnet: $3 in / $15 out per 1M).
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

const extraction = loadRoute("lib/invoice-extraction.ts", {});
const scoring = loadRoute("lib/eval/extraction-score.ts", {});
const MODEL = option("--model", env.ANTHROPIC_MODEL || extraction.DEFAULT_INVOICE_MODEL);

const keyPath = file => join(KEYS_DIR, `${basename(file, ".pdf")}.json`);
const readJson = file => JSON.parse(readFileSync(file, "utf8"));

async function loadCatalog() {
  if (existsSync(CATALOG_FILE) && !flag("--refresh-catalog")) return readJson(CATALOG_FILE);
  const url = env.NEXT_PUBLIC_SUPABASE_URL, key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Catalog snapshot missing and Supabase env vars are not set.");
  const get = async path => {
    const res = await fetch(`${url}/rest/v1/${path}`, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
    if (!res.ok) throw new Error(`Catalog read failed: ${res.status}`);
    return res.json();
  };
  const [vendors, products] = await Promise.all([
    get("vendors?select=slug,name,aliases&order=name"),
    get("products?select=slug,name,subcategory&order=category,name"),
  ]);
  const snapshot = { taken_at: new Date().toISOString(), vendors, products };
  writeFileSync(CATALOG_FILE, JSON.stringify(snapshot, null, 2));
  console.log(`Catalog snapshot saved (${vendors.length} vendors, ${products.length} products).`);
  return snapshot;
}

async function extract(file, catalog) {
  const bytes = readFileSync(file);
  const pages = (await PDFDocument.load(bytes)).getPageCount();
  const sourcePages = await readPdfPageText(bytes);
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: extraction.EXTRACTION_MAX_TOKENS,
      system: extraction.buildInvoiceSystemPrompt(catalog),
      messages: [{ role: "user", content: [
        { type: "document", source: { type: "base64", media_type: "application/pdf", data: bytes.toString("base64") } },
        { type: "text", text: extraction.buildInvoiceUserPrompt({}) },
      ] }],
    }),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`Anthropic ${res.status}: ${json?.error?.message || res.statusText}`);
  const usage = json.usage || {};
  const costCents = ((usage.input_tokens || 0) * INPUT_COST_PER_M + (usage.output_tokens || 0) * OUTPUT_COST_PER_M) / 10000;
  if (json.stop_reason === "max_tokens") throw Object.assign(new Error("Hit max_tokens"), { costCents });
  const text = json.content?.[0]?.text || "";
  try {
    return { response: extraction.parseInvoiceExtractionText(text, pages, sourcePages), pages, costCents, text };
  } catch (error) {
    throw Object.assign(new Error(`Parse/validation failed: ${error.message}`), { costCents, text });
  }
}

function pickFiles() {
  const all = readdirSync(DOCS_DIR).filter(f => f.toLowerCase().endsWith(".pdf")).filter(f => !ONLY || f.includes(ONLY));
  if (DRAFT) return all.filter(f => !existsSync(keyPath(f)) && (ONLY || /invoice/i.test(f)));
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
    console.log(DRAFT ? "Every matching invoice already has a key." : `No verified keys in ${KEYS_DIR}. Run with --draft, correct the drafts, then set "status": "verified".`);
    return;
  }
  const catalog = await loadCatalog();
  console.log(`${DRAFT ? "Drafting" : "Scoring"} ${files.length} file(s) with ${MODEL}, prompt ${extraction.PROMPT_VERSION}\n`);

  const scores = [], failures = [];
  let totalCost = 0;
  for (const f of files) {
    const started = Date.now();
    try {
      const { response, costCents } = await extract(join(DOCS_DIR, f), catalog);
      totalCost += costCents;
      if (DRAFT) {
        writeFileSync(keyPath(f), JSON.stringify(scoring.draftKeyFromResponse(f, response), null, 2));
        console.log(`  drafted  ${f}  (${response.invoices?.length ?? 0} invoices, ${costCents.toFixed(1)}¢)`);
        continue;
      }
      const s = scoring.scoreDocument(readJson(keyPath(f)), response);
      scores.push({ ...s, costCents, seconds: Math.round((Date.now() - started) / 1000) });
      console.log(`  ${pct(s.overall).padStart(6)}  ${f}  lines F1 ${pct(s.lineF1)}, header ${pct(s.headerAccuracy)}, line fields ${pct(s.lineFieldAccuracy)}`);
      for (const inv of s.invoices) for (const m of inv.mismatches.slice(0, 8)) console.log(`           - ${m}`);
      for (const inv of response.invoices ?? []) {
        for (const note of inv.reconciliation_notes ?? []) console.log(`           ~ ${inv.invoice_number}: ${note}`);
      }
    } catch (error) {
      totalCost += error.costCents || 0;
      failures.push({ file: f, error: error.message });
      console.log(`  FAILED  ${f}: ${error.message}`);
    }
  }
  if (failures.length) process.exitCode = 1;
  if (DRAFT) {
    console.log(`\nDrafts are in ${KEYS_DIR}. Check each against the PDF, fix it, and set "status": "verified". Cost ${totalCost.toFixed(1)}¢.`);
    return;
  }

  const summary = scoring.summarize(scores, failures.length);
  const before = previousRun();
  const run = {
    ran_at: new Date().toISOString(), model: MODEL, prompt_version: extraction.PROMPT_VERSION,
    schema_version: extraction.EXTRACTION_SCHEMA_VERSION, catalog_taken_at: catalog.taken_at,
    summary, cost_cents: Math.round(totalCost * 10) / 10, documents: scores, failures,
  };
  const stamp = run.ran_at.replace(/[:.]/g, "-");
  writeFileSync(join(RUNS_DIR, `${stamp}.json`), JSON.stringify(run, null, 2));

  console.log(`\nOverall ${pct(summary.meanOverall)}  (lines F1 ${pct(summary.meanLineF1)}, header ${pct(summary.meanHeaderAccuracy)}, line fields ${pct(summary.meanLineFieldAccuracy)})`);
  console.log(`${summary.documents} docs, ${summary.failed} failed, cost ${run.cost_cents}¢`);
  if (before?.summary) {
    const delta = summary.meanOverall - before.summary.meanOverall;
    console.log(`vs last run (${before.model}, ${before.prompt_version}): ${delta >= 0 ? "+" : ""}${(delta * 100).toFixed(1)} pts`);
  }
}

main().catch(error => { console.error(error.message); process.exit(1); });
