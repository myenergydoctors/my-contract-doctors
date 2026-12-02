import { NextRequest, NextResponse } from "next/server";
import { createClient as createServerClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { SITE } from "@/lib/site";
import { checkRateLimit, rateLimitResponse } from "@/lib/security/rate-limit";
import { inactiveAccountResponse } from "@/lib/security/active-account";

// Re-runs extraction against an existing uploaded file using the current
// prompt. The original rows are retained until the replacement succeeds, so
// a provider/network failure cannot destroy the customer's existing review.

export const maxDuration = 300;

export async function POST(req: NextRequest) {
  const supabase = await createServerClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "Not signed in." }, { status: 401 });
  }
  const inactive = await inactiveAccountResponse(supabase);
  if (inactive) return inactive;
  const admin = createAdminClient();

  const limit = await checkRateLimit(req, {
    namespace: "invoice-reprocess",
    identity: user.id,
    maxRequests: 5,
    windowSeconds: 3600,
  });
  if (!limit.allowed) return rateLimitResponse(limit);

  const { invoice_id } = (await req.json()) as { invoice_id?: string };
  if (!invoice_id) {
    return NextResponse.json({ error: "invoice_id is required" }, { status: 400 });
  }

  const { data: inv, error: invErr } = await supabase
    .from("invoice_analyses")
    .select("id, user_id, file_path, parent_upload_id, vendor, state")
    .eq("id", invoice_id)
    .single();
  if (invErr || !inv) {
    return NextResponse.json({ error: "Invoice not found" }, { status: 404 });
  }
  if (!inv.file_path) {
    return NextResponse.json({ error: "Invoice has no original file to re-process." }, { status: 400 });
  }

  // Determine the group of rows tied to this upload (self + siblings)
  const parentId = inv.parent_upload_id || inv.id;
  const { data: siblings } = await supabase
    .from("invoice_analyses")
    .select("id")
    .eq("parent_upload_id", parentId);
  const groupIds = new Set<string>([parentId, inv.id]);
  for (const s of siblings || []) groupIds.add(s.id);
  const ids = Array.from(groupIds);

  // Split bucket out of stored file_path ("{bucket}/{user_id}/{name}")
  const filePath = inv.file_path;
  const slash = filePath.indexOf("/");
  const bucket = slash >= 0 ? filePath.slice(0, slash) : "invoices";
  const storagePath = slash >= 0 ? filePath.slice(slash + 1) : filePath;

  // Forward cookies so /extract sees the same authenticated user
  const origin = process.env.NODE_ENV === "development" ? req.nextUrl.origin : SITE.url;
  const cookieHeader = req.headers.get("cookie") || "";

  const extractRes = await fetch(`${origin}/api/invoices/extract`, {
    method: "POST",
    headers: { "Content-Type": "application/json", cookie: cookieHeader },
    body: JSON.stringify({
      storage_path: storagePath,
      bucket,
      reprocess: true,
      vendor_hint: inv.vendor ?? undefined,
      state_hint: inv.state ?? undefined,
    }),
  });

  const extractJson = await extractRes.json();
  if (!extractRes.ok) {
    console.error("Invoice reprocessing failed:", extractJson);
    return NextResponse.json({ error: "Invoice reprocessing failed." }, { status: extractRes.status });
  }

  // The replacement exists. Remove only the superseded rows; child review,
  // line-item, and extraction-job records cascade from invoice_analyses.
  const { error: deleteError } = await admin.from("invoice_analyses").delete().in("id", ids);
  if (deleteError) {
    console.error("Replacement succeeded but old invoice cleanup failed:", deleteError);
  }
  return NextResponse.json({ ok: true, ...extractJson });
}
