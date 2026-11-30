import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { REFUND_PARTS_BUILT } from "@/lib/catering/refunds-shared";

it("0364 is an additive read-only contract and keeps the app create gate closed", () => {
  const sql = readFileSync("supabase/migrations/0364_catering_refund_digest.sql", "utf8").replace(/--[^\n]*/g, "");
  expect(sql.match(/create function public\.\w+/gi)).toEqual([
    "create function public.catering_refund_digest_facts", "create function public.catering_refund_b3_ready",
  ]);
  expect(sql).not.toMatch(/\b(insert into|update public\.|delete from|create table|for update)\b/i);
  expect(REFUND_PARTS_BUILT).toBe(false);
});

it("passes the installed 0364 PGlite acceptance cases", () => {
  const out = execFileSync(process.execPath, ["scripts/sql-harness-0364.mjs"], { encoding: "utf8", timeout: 300_000 });
  expect(out).toMatch(/^PASS 0364$/m);
}, 310_000);
