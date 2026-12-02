import "server-only";

import { NextResponse } from "next/server";
import type { createClient } from "@/lib/supabase/server";

type ServerSupabase = Awaited<ReturnType<typeof createClient>>;

// Routes that use the service-role client bypass RLS, so a deactivated
// account would keep working there unless the route checks. Call this right
// after confirming the user is signed in; it returns a 403 response to send
// back, or null when the account is active. Fails closed on errors.
export async function inactiveAccountResponse(supabase: ServerSupabase): Promise<NextResponse | null> {
  const { data: active, error } = await supabase.rpc("account_is_active");
  if (error || active !== true) {
    return NextResponse.json({ error: "Account access unavailable." }, { status: 403 });
  }
  return null;
}
