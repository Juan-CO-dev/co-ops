/**
 * Writes (or checks) the three literals of catering_refund_notices_installed() in 0362 (refund Part B2). PGlite only.
 *
 *   node scripts/sql-0362-literals.mjs           check: exit 1 when the file's literals are not what its objects produce
 *   node scripts/sql-0362-literals.mjs --write   rewrite the literal block from what the file's objects produce
 *
 * How: the file is applied WITHOUT its assertion block on the 0359 base (+ B2's dependencies); the catalog is read with
 * the SAME queries installed() runs (scripts/sql-harness-0362-lib.mjs `literals`). The literals cover every column, every
 * constraint definition and every function body but installed()'s own and reversal_mail()'s, so writing them changes
 * no fingerprint they contain: one pass is a fixed point (checked: a second pass reports no change).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { base0362, literals, fileLiterals, withoutAssertions } from "./sql-harness-0362-lib.mjs";

const PATH = new URL("../supabase/migrations/0362_catering_refund_notices.sql", import.meta.url);
const sql = readFileSync(PATH, "utf8").replace(/\r\n/g, "\n");
const db = await base0362({ sql: withoutAssertions(sql) });
const live = await literals(db);
await db.close();
const file = fileLiterals(sql);
const same = live.columns === file.columns && live.constraints === file.constraints && live.functions === file.functions;
if (process.argv.includes("--write")) {
  const q = (v) => v.replace(/'/g, "''");
  const block = `  -- @@LITERALS-BEGIN@@\n  c_columns constant text := '${q(live.columns)}';\n  c_constraints constant text := '${q(live.constraints)}';\n  c_functions constant text := '${q(live.functions)}';\n  -- @@LITERALS-END@@`;
  const next = sql.replace(/  -- @@LITERALS-BEGIN@@[\s\S]*?-- @@LITERALS-END@@/, () => block);
  writeFileSync(PATH, next, "utf8");
  console.log(same ? "0362 literals: unchanged" : "0362 literals: WRITTEN");
} else {
  for (const k of ["columns", "constraints", "functions"]) {
    if (live[k] !== file[k]) console.log(`0362 literal ${k}: the file says ${file[k].slice(0, 80)}..., the objects produce ${live[k].slice(0, 80)}...`);
  }
  console.log(same ? "PASS 0362 literals equal the objects the file creates" : "FAIL 0362 literals differ (run with --write)");
  if (!same) process.exitCode = 1;
}
