import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { VENDOR_IMPORT_STALE_ACCOUNT_BINDING } from "@/lib/vendor-import-shared/model";

const sql = readFileSync("supabase/migrations/0365_vendor_import_account_binding.sql", "utf8")
  .replaceAll("\r\n", "\n");

describe("0365 shop vendor import account binding", () => {
  it("locks accounts in the guarded new claim before rereading and locking the vendor", () => {
    const start = sql.search(/create or replace function public\.apply_vendor_import_shop\(/i);
    expect(start).toBeGreaterThanOrEqual(0);
    const body = sql.slice(start).toLowerCase();
    const replay = body.indexOf("return v_result;");
    const batchLock = body.search(/from public\.vendor_import_batches where id = p_batch_id for update;/);
    const shareLock = body.search(/lock table public\.vendor_location_accounts in share mode;/);
    const reread = body.search(/left join public\.vendor_location_accounts/);
    const vendorLock = body.search(/perform 1 from public\.vendors where id = v_batch\.vendor_id and active for update;/);
    expect(replay).toBeGreaterThanOrEqual(0);
    expect(batchLock).toBeGreaterThan(replay);
    expect(shareLock).toBeGreaterThan(batchLock);
    expect(reread).toBeGreaterThan(shareLock);
    expect(vendorLock).toBeGreaterThan(reread);
    // The first equally indented terminator closes the outer adapter guard.
    const guard = body.search(/^  if v_batch\.adapter = 'usfoods-invoice-csv' or v_batch\.report \? 'account_binding' then$/m);
    expect(guard).toBeGreaterThan(batchLock);
    const isolationRefusal = body.indexOf("isolation_not_read_committed");
    expect(isolationRefusal).toBeGreaterThan(guard);
    expect(isolationRefusal).toBeLessThan(shareLock);
    const terminator = body.slice(guard).search(/^  end if;$/m);
    expect(terminator).toBeGreaterThan(0);
    const end = guard + terminator;
    expect(end).toBeGreaterThan(reread);
    expect(end).toBeLessThan(vendorLock);
    const guardedBlock = body.slice(guard, end);
    expect(guardedBlock).toMatch(
      /if v_lock_timeout = 0 or v_lock_timeout >= 5000 then\s*perform set_config\('lock_timeout', '5000', true\);\s*end if;\s*lock table public\.vendor_location_accounts in share mode;\s*perform set_config\('lock_timeout', v_lock_timeout::text, true\);/,
    );
  });

  it("uses the shared SQL refusal literal", () => {
    const refusals = Array.from(sql.matchAll(/'(stale_before_state:account[^']*)'/g), ([, literal]) => literal);
    expect(new Set(refusals)).toEqual(new Set([VENDOR_IMPORT_STALE_ACCOUNT_BINDING]));
  });

  it("runs the offline binding, replay, and preflight assertions", () => {
    const output = execFileSync(process.execPath, ["scripts/sql-harness-0365.mjs"], {
      encoding: "utf8",
      timeout: 45_000,
    });
    expect(output).toContain("PASS 0365");
  }, 50_000);
});
