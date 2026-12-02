import assert from "node:assert/strict";
import test from "node:test";
import { loadRoute } from "./helpers/load-route.mjs";

test("service-role routes refuse deactivated accounts and fail closed", async () => {
  let rpcResult: { data: unknown; error: unknown } = { data: false, error: null };
  const adminCalls: string[] = [];
  const route = loadRoute("app/api/agreements/route.ts", {
    "@/lib/supabase/server": { createClient: async () => ({
      auth: { getUser: async () => ({ data: { user: { id: "owner" } } }) },
      rpc: async (name: string) => { assert.equal(name, "account_is_active"); return rpcResult; },
    }) },
    "@/lib/supabase/admin": { createAdminClient: () => { adminCalls.push("admin"); throw new Error("admin client must not be reached"); } },
  });

  assert.equal((await route.GET()).status, 403);
  rpcResult = { data: null, error: { message: "db down" } };
  assert.equal((await route.GET()).status, 403);
  assert.deepEqual(adminCalls, []);
});
