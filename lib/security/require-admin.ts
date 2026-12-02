import "server-only";

import { createClient as createServerClient } from "@/lib/supabase/server";

// The one admin check for server routes: profiles.is_admin for the signed-in
// user. Do not add email allow-lists; they drift from the admin flag.
export async function requireAdminUser(): Promise<{ id: string; email: string | null } | null> {
  const supabase = await createServerClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return null;
  const { data: profile } = await supabase
    .from("profiles")
    .select("is_admin")
    .eq("id", user.id)
    .single();
  if (!profile?.is_admin) return null;
  return { id: user.id, email: user.email ?? null };
}
