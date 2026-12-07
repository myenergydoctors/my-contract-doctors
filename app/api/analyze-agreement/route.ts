import { NextRequest, NextResponse } from "next/server";
import { PDFDocument } from "pdf-lib";
import { readPdfPageText } from "@/lib/pdf-text";
import { postAnthropicMessages } from "@/lib/anthropic-request";
import { imageForClaude } from "@/lib/heic-image";
import { validAgreementDate } from "@/lib/agreement-evidence";
import { AGREEMENT_MAX_TOKENS, AGREEMENT_SYSTEM_PROMPT, DEFAULT_AGREEMENT_MODEL, agreementUserPrompt, cleanText, parseAgreementResponseText, verifiedAgreementClauses } from "@/lib/agreement-extraction";
import { createClient as createServerClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { checkRateLimit, rateLimitResponse } from "@/lib/security/rate-limit";
import { isOwnStoragePath } from "@/lib/security/storage-path";
import { agreementAllowance, agreementAllowanceReached, isProAgreementPlan, startOfUtcQuarter } from "@/lib/agreement-access";
import { agreementRiskScore, buildAgreementFindings, selectFreeAgreementFinding } from "@/lib/agreement-recommendations";
import { inactiveAccountResponse } from "@/lib/security/active-account";

export const runtime = "nodejs";
export const maxDuration = 300;
export const dynamic = "force-dynamic";

const MODEL = process.env.ANTHROPIC_MODEL || DEFAULT_AGREEMENT_MODEL;
const MAX_BYTES = 25 * 1024 * 1024;
const ALLOWED_TYPES = new Set(["application/pdf", "image/jpeg", "image/png", "image/webp", "image/heic"]);

type RequestBody = { storage_path: string; bucket?: string; upload_session_id?: string };
export async function POST(request: NextRequest) {
  if (!process.env.ANTHROPIC_API_KEY) return NextResponse.json({ error: "Server is not configured for agreement extraction." }, { status: 500 });
  const supabase = await createServerClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Not signed in." }, { status: 401 });
  const inactive = await inactiveAccountResponse(supabase);
  if (inactive) return inactive;
  const limit = await checkRateLimit(request, { namespace: "agreement-extraction", identity: user.id, maxRequests: 6, windowSeconds: 3600 });
  if (!limit.allowed) return rateLimitResponse(limit);

  const body = await request.json() as RequestBody;
  const bucket = body.bucket || "invoices";
  if (!body.storage_path || bucket !== "invoices" || !isOwnStoragePath(user.id, body.storage_path)) return NextResponse.json({ error: "Invalid agreement storage path." }, { status: 400 });
  if (body.upload_session_id !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.upload_session_id)) return NextResponse.json({ error: "Invalid phone upload session." }, { status: 400 });

  const admin = createAdminClient();
  const { data: profile } = await admin.from("profiles").select("default_organization_id,plan,business_name").eq("id", user.id).maybeSingle();
  const typedProfile = profile as { default_organization_id?: string | null; plan?: string | null; business_name?: string | null } | null;
  const organizationId = typedProfile?.default_organization_id ?? user.id;

  if (body.upload_session_id) {
    const { data: phoneSession } = await admin.from("agreement_upload_sessions").select("status,storage_path").eq("id", body.upload_session_id).eq("user_id", user.id).maybeSingle();
    if (!phoneSession || phoneSession.status !== "uploaded" || phoneSession.storage_path !== body.storage_path) return NextResponse.json({ error: "This phone upload is unavailable." }, { status: 409 });
  }

  const proPlan = isProAgreementPlan(typedProfile?.plan);
  let countQuery = admin.from("agreement_analyses").select("id", { count: "exact", head: true }).eq("user_id", user.id).in("status", ["processing", "completed"]);
  if (proPlan) countQuery = countQuery.gte("uploaded_at", startOfUtcQuarter().toISOString());
  const { count, error: countError } = await countQuery;
  if (countError) return NextResponse.json({ error: "Could not verify your agreement allowance." }, { status: 503 });
  if (agreementAllowanceReached(typedProfile?.plan, count)) {
    return NextResponse.json({
      error: "agreement_limit_reached",
      message: proPlan ? "Your included agreement analysis for this quarter has been used. Additional agreement reviews will require a member purchase." : "Your free agreement preview has already been used. Choose the one-time review or Pro to analyze another agreement.",
      allowance: agreementAllowance(typedProfile?.plan), used: count ?? 0,
    }, { status: 403 });
  }

  const { data: fileBlob, error: downloadError } = await admin.storage.from(bucket).download(body.storage_path);
  if (downloadError || !fileBlob) return NextResponse.json({ error: "Agreement file could not be opened." }, { status: 404 });
  if (fileBlob.size < 1 || fileBlob.size > MAX_BYTES) return NextResponse.json({ error: "Agreement file must be smaller than 25 MB." }, { status: 400 });
  const mediaType = fileBlob.type || mediaTypeFor(body.storage_path);
  if (!ALLOWED_TYPES.has(mediaType)) return NextResponse.json({ error: "Unsupported agreement file type." }, { status: 400 });
  const bytes = new Uint8Array(await fileBlob.arrayBuffer());
  let pageCount = 1;
  if (mediaType === "application/pdf") {
    try { pageCount = (await PDFDocument.load(bytes)).getPageCount(); }
    catch { return NextResponse.json({ error: "This PDF is encrypted, damaged, or unreadable." }, { status: 422 }); }
  }

  const { data: agreementRow, error: createError } = await admin.from("agreement_analyses").insert({
    user_id: user.id, organization_id: organizationId, status: "processing", review_status: "needs_review",
    file_path: `${bucket}/${body.storage_path}`, page_count: pageCount,
  }).select("id").single();
  if (createError || !agreementRow) {
    console.error("Could not create agreement analysis:", createError);
    return NextResponse.json({ error: "Could not create agreement analysis." }, { status: 500 });
  }
  const agreementId = agreementRow.id as string;
  if (body.upload_session_id) await admin.from("agreement_upload_sessions").update({ status: "consumed", agreement_analysis_id: agreementId, consumed_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq("id", body.upload_session_id).eq("user_id", user.id);

  try {
    const sourcePages = mediaType === "application/pdf" ? await readPdfPageText(bytes) : [];
    // Images go by their real bytes, not the name: HEIC is converted to JPEG.
    const image = mediaType === "application/pdf" ? null : await imageForClaude(bytes);
    const encoded = (image ? image.data : Buffer.from(bytes)).toString("base64");
    const source = image
      ? { type: "image", source: { type: "base64", media_type: image.mediaType, data: encoded } }
      : { type: "document", source: { type: "base64", media_type: mediaType, data: encoded } };
    const aiResponse = await postAnthropicMessages({
      model: MODEL, max_tokens: AGREEMENT_MAX_TOKENS,
      system: AGREEMENT_SYSTEM_PROMPT,
      messages: [{ role: "user", content: [source, { type: "text", text: agreementUserPrompt(pageCount) }] }],
    }, { apiKey: process.env.ANTHROPIC_API_KEY });
    const aiJson = await aiResponse.json();
    if (!aiResponse.ok || aiJson.stop_reason === "max_tokens") throw new Error("Agreement extraction provider failed or returned an incomplete response.");
    const parsed = parseAgreementResponseText(String(aiJson.content?.[0]?.text || ""), pageCount);
    if (parsed.document_type !== "agreement") {
      await admin.from("agreement_analyses").update({ status: "failed", detected_type: parsed.document_type || "other", document_quality_notes: parsed.document_type_reason || "The uploaded file is not an agreement.", raw_analysis: parsed, updated_at: new Date().toISOString() }).eq("id", agreementId);
      return NextResponse.json({ error: "wrong_document_type", detected_type: parsed.document_type || "other", reason: parsed.document_type_reason || null }, { status: 422 });
    }

    // A text-layer mismatch is rejected, never silently displayed as an exact quote.
    const clauses = verifiedAgreementClauses(parsed, pageCount, sourcePages);
    const findings = buildAgreementFindings(clauses);
    const freeFinding = selectFreeAgreementFinding(findings);
    const riskScore = agreementRiskScore(findings);
    const expirationDate = isoDate(parsed.expiration_date);
    const noticeDays = freeFinding?.kind === "auto_renewal" ? freeFinding.noticeDays : clauses.find(clause => clause.kind === "auto_renewal")?.noticeDays ?? null;
    const renewalDeadline = expirationDate && noticeDays != null ? subtractDays(expirationDate, noticeDays) : null;
    const topActions = findings.slice(0, 4).map(finding => ({ title: finding.title, body: finding.recommendedAction, impact: 0 }));
    const { error: updateError } = await admin.from("agreement_analyses").update({
      status: "completed", detected_type: "agreement", vendor: clean(parsed.vendor, 200),
      agreement_name: clean(parsed.agreement_name, 250) || "Service agreement",
      agreement_number: clean(parsed.agreement_number, 100), effective_date: isoDate(parsed.effective_date),
      expiration_date: expirationDate, term_length: clean(parsed.term_length, 150),
      auto_renewal: clean(parsed.auto_renewal_summary, 1000), renewal_notice_days: noticeDays,
      renewal_deadline: renewalDeadline, risk_score: riskScore, top_actions: topActions,
      clauses: findings, finding_count: findings.length, free_finding_kind: freeFinding?.kind ?? null,
      document_quality: clean(parsed.document_quality, 50), document_quality_notes: [clean(parsed.document_quality_notes, 1000), clauses.some(clause => !clause.sourceVerified) ? "Some quoted text could not be independently verified against a PDF text layer. Compare it with the original. Email drafts are withheld for unverified text." : null].filter(Boolean).join(" ") || null,
      raw_analysis: parsed, updated_at: new Date().toISOString(),
    }).eq("id", agreementId);
    if (updateError) throw new Error("Agreement result could not be saved.");
    return NextResponse.json({ ok: true, agreement_id: agreementId });
  } catch (caught) {
    console.error("Agreement extraction failed:", caught);
    await admin.from("agreement_analyses").update({ status: "failed", document_quality_notes: "We could not safely analyze this agreement.", updated_at: new Date().toISOString() }).eq("id", agreementId);
    return NextResponse.json({ error: "Agreement analysis failed." }, { status: 500 });
  }
}

const clean = cleanText;
function isoDate(value: unknown): string | null {
  return validAgreementDate(value);
}
function subtractDays(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00Z`); value.setUTCDate(value.getUTCDate() - days); return value.toISOString().slice(0, 10);
}
function mediaTypeFor(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".heic")) return "image/heic";
  return "image/jpeg";
}
