/**
 * Migration 0362 (catering refunds Part B2: customer + staff email) pinned BY NAME. Plan PLAN-refundB23.md revision 3
 * section 2 under CC's build rulings BB0-BB11. CC applies sim then prod on Juan's word; nothing here touches a database
 * but PGlite.
 *
 * STATIC (the SQL read as text, `--` comments stripped):
 *   1. the house header and gate line, one begin / commit, the only file numbered 0362;
 *   2. THE ONE RULE [BB-1]: no function body writes a main or B1 table (one named audit_log INSERT in the operator
 *      statement);
 *   3. THE LOCK ORDER [AA3] [BB5] (b2_lock_order_census): every B2 body that takes a row lock takes the control row in
 *      its FIRST locking statement; the fan-out locks users then payments FOR KEY SHARE, each in one ordered
 *      statement, before its first INSERT; decide / begin_io / settle take control FOR SHARE -> ONE payment FOR NO KEY
 *      UPDATE -> the notice FOR UPDATE; the readers called under B1's payment locks (b2_ready, installed, summary,
 *      inventory and every resolver) take NO lock at all (exempt by name);
 *   4. no now() in any body; every UPDATE in a body reads its row count (or is a named set-based edge whose count is
 *      returned);
 *   5. the pre-flight's fingerprints are the real ones, computed here from 0359's and 0358's files;
 *   6. installed()'s literals are what the file's objects produce (scripts/sql-0362-literals.mjs).
 * EXECUTABLE: scripts/sql-harness-0362.mjs (PGlite, the REAL 0357 -> 0358 -> 0359 -> 0362), every plan test by name.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

const NAME = "0362_catering_refund_notices";
const read = (name: string) => readFileSync(`supabase/migrations/${name}.sql`, "utf8").replace(/\r\n/g, "\n");
const sql = read(NAME);
const code = sql.replace(/--[^\n]*/g, "");
const unquote = (t: string) => t.replace(/'(?:[^']|'')*'/g, "''");

type Fn = { name: string; body: string };
const functions: Fn[] = [...code.matchAll(/create (?:or replace )?function public\.(\w+)\([\s\S]*?\bas \$\$([\s\S]*?)\$\$;/g)]
  .map((m) => ({ name: m[1]!, body: m[2]! }));
const fn = (name: string) => {
  const f = functions.find((x) => x.name === name);
  if (!f) throw new Error(`function ${name} not found`);
  return f.body;
};
const statements = (body: string) => unquote(body).split(";").map((s) => s.replace(/\s+/g, " ").trim()).filter(Boolean);
const md5 = (s: string) => createHash("md5").update(s, "utf8").digest("hex");
const house = (body: string) => md5(body.replace(/[^\x21-\x7E]+/g, ""));
const exact = (body: string) => md5(body.replace(/\s*[\r\n]+\s*/g, "\n").replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, ""));
const sourceBody = (text: string, name: string) => {
  const at = text.search(new RegExp(`create (?:or replace )?function public\\.${name}\\(`));
  if (at < 0) throw new Error(`${name} not found`);
  const open = text.indexOf("$$", at);
  return text.slice(open + 2, text.indexOf("$$", open + 2));
};
const LOCK = /\bfor (update|share|no key update|key share)\b/i;

describe("0362 header and shape", () => {
  it("the house header and gate line, one transaction, the only 0362", () => {
    const lines = sql.split("\n");
    expect(lines[0]).toBe(`-- Migration ${NAME}`);
    expect(lines[1]).toBe("-- AUTHORED 2026-11-29 (refund Part B2, CO CC Opus lead, for CC). NOT YET APPLIED -- GATE CC/JUAN: sim first, then prod on Juan's word.");
    const stamps = lines.slice(2, 6).filter((l) => /^-- APPLIED /.test(l));
    expect(stamps.every((l) => new RegExp(`^-- APPLIED TO (PROD|SIM) \\d{4}-\\d{2}-\\d{2}( UTC)? \\(schema_migrations version \\d{14}, name '${NAME}'\\)$`).test(l))).toBe(true);
    expect(code.match(/^begin;$/gm)).toHaveLength(1);
    expect(code.match(/^commit;$/gm)).toHaveLength(1);
    expect(readdirSync("supabase/migrations").filter((f) => f.startsWith("0362_"))).toEqual([`${NAME}.sql`]);
    expect(code).not.toMatch(/\block table\b/i);
  });

  it("creates the 43 functions of the B2 family (35 private + 8 worker; FX-12's baseline batch constant) and nothing of 0359's", () => {
    expect(functions.length).toBe(43);
    expect(functions.every((f) => f.name.startsWith("catering_refund_notice") || f.name === "catering_refund_b2_ready")).toBe(true);
  });
});

describe("THE ONE RULE [BB-1] [BB10]: no write to a main or B1 table", () => {
  const PROTECTED = ["catering_payments", "catering_payment_refund_events", "stripe_events", "users", "user_locations", "cron_route_leases",
    "report_settings", "catering_refund_observed", "catering_refund_payment_state", "catering_refund_observation", "catering_refund_requests",
    "catering_customers", "catering_quotes", "catering_pipeline", "locations"];
  it.each(functions.map((f) => [f.name, f.body]))("%s", (_n, body) => {
    for (const s of statements(body as string)) {
      for (const t of PROTECTED) {
        expect(s).not.toMatch(new RegExp(`\\b(insert into|update|delete from) public\\.${t}\\b`, "i"));
      }
      expect(s).not.toMatch(/\btruncate\b/i);
    }
  });
  it("the only audit_log write is the operator statement's one row", () => {
    const writers = functions.filter((f) => /insert into public\.audit_log/i.test(f.body)).map((f) => f.name);
    expect(writers).toEqual(["catering_refund_notices_set"]);
  });
});

describe("b2_lock_order_census [AA3] [BB5] [O3-3]", () => {
  const EXEMPT = ["catering_refund_b2_ready", "catering_refund_notices_installed", "catering_refund_notice_summary", "catering_refund_notice_inventory",
    "catering_refund_notice_render", "catering_refund_notice_customer", "catering_refund_notice_staff", "catering_refund_notice_staff_ok",
    "catering_refund_notice_holds", "catering_refund_notice_credential_held", "catering_refund_notice_receipt_sentence", "catering_refund_notice_mode"];
  it.each(EXEMPT.map((n) => [n]))("%s is a lock-free reader (exempt by name: B1's F8 -> F4 -> b2_ready runs under payment locks)", (n) => {
    expect(statements(fn(n as string)).filter((s) => LOCK.test(s))).toEqual([]);
  });
  const lockers = functions.filter((f) => statements(f.body).some((s) => LOCK.test(s)) && !EXEMPT.includes(f.name)).map((f) => f.name).sort();
  it("the bodies that take row locks are exactly the write paths", () => {
    expect(lockers).toEqual(["catering_refund_notice_begin", "catering_refund_notice_begin_io", "catering_refund_notice_decide", "catering_refund_notice_end",
      "catering_refund_notice_fanout", "catering_refund_notice_observe", "catering_refund_notice_settle", "catering_refund_notices_set"]);
  });
  it.each(lockers.filter((n) => n !== "catering_refund_notice_fanout").map((n) => [n]))("%s: the control row is its FIRST lock", (n) => {
    const first = statements(fn(n as string)).find((s) => LOCK.test(s))!;
    expect(first).toMatch(/from public\.catering_refund_notice_control x where x\.id for (update|share)/);
  });
  it("the fan-out is called only with the control row held FOR UPDATE (scan in _begin, observe, set, the tells in _end [FX-6])", () => {
    for (const caller of ["catering_refund_notice_begin", "catering_refund_notice_end", "catering_refund_notice_observe", "catering_refund_notices_set"]) {
      const b = unquote(fn(caller));
      expect(b.indexOf("for update")).toBeLessThan(b.indexOf("catering_refund_notice_fanout("));
    }
    const callers = functions.filter((f) => unquote(f.body).includes("catering_refund_notice_fanout(")).map((f) => f.name).sort();
    expect(callers).toEqual(["catering_refund_notice_begin", "catering_refund_notice_end", "catering_refund_notice_observe", "catering_refund_notices_set"]);
  });
  it("[FX-6] _end: the control row FOR UPDATE, then the tells fan-out, BEFORE it releases any delivery-row lease", () => {
    const b = fn("catering_refund_notice_end");
    const ctl = b.indexOf("for update");
    const fan = b.indexOf("catering_refund_notice_fanout('tells'");
    const lease = b.indexOf("update public.catering_refund_notices d set lease_claim = null");
    expect(ctl).toBeGreaterThan(-1);
    expect(fan).toBeGreaterThan(ctl);
    expect(lease).toBeGreaterThan(fan);
  });
  it("the fan-out: users FOR KEY SHARE, then payments FOR KEY SHARE, each ONE ordered statement, before its first INSERT", () => {
    const s = statements(fn("catering_refund_notice_fanout"));
    const iu = s.findIndex((x) => /perform 1 from public\.users u where u\.id = any\(v_users\) order by u\.id for key share/.test(x));
    const ip = s.findIndex((x) => /perform 1 from public\.catering_payments p where p\.id = any\(v_pays\) order by p\.id for key share/.test(x));
    const ii = s.findIndex((x) => /insert into public\.catering_refund_notice/.test(x));
    expect(iu).toBeGreaterThan(-1);
    expect(ip).toBeGreaterThan(iu);
    expect(ii).toBeGreaterThan(ip);
    expect(s.filter((x) => LOCK.test(x))).toHaveLength(2);
  });
  it.each([["catering_refund_notice_decide"], ["catering_refund_notice_settle"]])(
    "%s: control FOR SHARE -> ONE payment FOR NO KEY UPDATE -> the notice FOR UPDATE [BB6]", (n) => {
      const locks = statements(fn(n)).filter((x) => LOCK.test(x));
      expect(locks).toHaveLength(3);
      expect(locks[0]).toMatch(/catering_refund_notice_control x where x\.id for share$/);
      expect(locks[1]).toMatch(/catering_payments p .*for no key update/);
      expect(locks[2]).toMatch(/catering_refund_notices x where x\.id = p_notice for update$/);
    });
  it("[GG6] catering_refund_notice_begin_io: control FOR SHARE -> the tell's users FOR KEY SHARE (ONE ascending statement) -> ONE payment FOR NO KEY UPDATE -> the notice FOR UPDATE", () => {
    const locks = statements(fn("catering_refund_notice_begin_io")).filter((x) => LOCK.test(x));
    expect(locks).toHaveLength(4);
    expect(locks[0]).toMatch(/catering_refund_notice_control x where x\.id for share$/);
    expect(locks[1]).toMatch(/(^|then )perform 1 from public\.users u where u\.id = any\(v_tell_users\) order by u\.id for key share$/);
    expect(locks[2]).toMatch(/catering_payments p .*for no key update/);
    expect(locks[3]).toMatch(/catering_refund_notices x where x\.id = p_notice for update$/);
    // the tell's inserts come after the terminal UPDATE (and so after every lock)
    const b = fn("catering_refund_notice_begin_io");
    expect(b.indexOf("insert into public.catering_refund_notice_occurrences")).toBeGreaterThan(b.indexOf("for update"));
  });
  it("[GG1] notices_set: the control row FOR UPDATE -> the WHOLE baseline payment set FOR KEY SHARE (ONE ascending statement) -> the batches, each held to that set", () => {
    const locks = statements(fn("catering_refund_notices_set")).filter((x) => LOCK.test(x));
    expect(locks).toHaveLength(2);
    expect(locks[0]).toMatch(/catering_refund_notice_control x where x\.id for update$/);
    expect(locks[1]).toMatch(/^perform 1 from public\.catering_payments p where p\.id = any\(v_pays\) order by p\.id for key share$/);
    const b = fn("catering_refund_notices_set");
    expect(b.indexOf("catering_refund_notice_fanout('set', public.catering_refund_notice_baseline_batch(), v_pays)")).toBeGreaterThan(b.indexOf("for key share"));
    expect(fn("catering_refund_notice_fanout")).toMatch(/if v_set is distinct from \(p_pays is not null\) then raise exception 'invalid_request'/);
  });
  it("no B2 body locks a B1 state / mirror / request row, and none takes an unordered multi-row lock", () => {
    for (const f of functions) for (const s of statements(f.body).filter((x) => LOCK.test(x))) {
      // the lease pick names B1 tables in its predicates but locks ONLY the delivery rows (`for update of d`)
      if (/for update of d skip locked/.test(s)) continue;
      expect(s).not.toMatch(/catering_refund_(observed|payment_state|requests|observation)\b[^;]*for /);
      if (/any\(/.test(s)) expect(s).toMatch(/order by/);
    }
  });
});

describe("time and the row-count law", () => {
  it("no now() in any body (clock_timestamp() only)", () => {
    for (const f of functions) expect(unquote(f.body)).not.toMatch(/\bnow\(\)/);
  });
  it("every UPDATE / INSERT / DELETE is followed by GET DIAGNOSTICS before the next statement, or is a named one", () => {
    const ALLOW: Record<string, RegExp> = {
      // the occurrences' INSERT is a data-modifying CTE whose RETURNING rows are counted (v_occ := jsonb_array_length)
      catering_refund_notice_fanout: /^with x as/,
    };
    for (const f of functions) {
      const s = statements(f.body);
      s.forEach((st, i) => {
        if (!/^(update|insert into|delete from) public\./.test(st)) return;
        if (ALLOW[f.name]?.test(st)) return;
        expect(s[i + 1] ?? "", `${f.name}: ${st.slice(0, 80)}`).toMatch(/^get diagnostics/);
      });
    }
  });
});

describe("the pre-flight relies on the REAL bodies (both fingerprints)", () => {
  const m0359 = read("0359_catering_refund_mirror");
  const m0358 = read("0358_catering_refund_roles");
  const sig = (name: string) => [...code.matchAll(new RegExp(`\\('${name.replace(/[()]/g, "\\$&")}', '([0-9a-f]{32})', '([0-9a-f]{32})'`, "g"))][0];
  it.each([
    ["catering_refund_payment_figures(uuid)", m0359, "catering_refund_payment_figures"],
    ["catering_refund_parts_ready()", m0359, "catering_refund_parts_ready"],
    ["catering_refund_claims(uuid)", m0359, "catering_refund_claims"],
    ["catering_refund_record_read(uuid, uuid, text, jsonb, jsonb, jsonb)", m0359, "catering_refund_record_read"],
    ["catering_refund_read_begin(uuid)", m0359, "catering_refund_read_begin"],
    ["catering_refund_requests_guard()", m0359, "catering_refund_requests_guard"],
    ["catering_refund_fresh_interval()", m0359, "catering_refund_fresh_interval"],
    ["catering_refund_read_max_age()", m0359, "catering_refund_read_max_age"],
    ["catering_refund_actor_ok(uuid, uuid)", m0358, "catering_refund_actor_ok"],
  ])("%s", (s, text, name) => {
    const m = sig(s as string);
    expect(m, s as string).toBeTruthy();
    const body = sourceBody(text as string, name as string);
    expect([m![1], m![2]]).toEqual([house(body), exact(body)]);
  });
});

describe("executable proofs (PGlite)", () => {
  it("installed()'s literals are what the file's objects produce (scripts/sql-0362-literals.mjs)", () => {
    const out = execFileSync(process.execPath, ["scripts/sql-0362-literals.mjs"], { encoding: "utf8", timeout: 600_000 });
    expect(out).toMatch(/^PASS 0362 literals/m);
  }, 600_000);
  it("scripts/sql-harness-0362.mjs runs green, every group by name", () => {
    const out = execFileSync(process.execPath, ["scripts/sql-harness-0362.mjs"], { encoding: "utf8", timeout: 1_500_000, maxBuffer: 64 * 1024 * 1024 });
    expect(out).toMatch(/^PASS 0362: \d+ checks in \d+ groups/m);
    expect(out).not.toMatch(/^FAIL /m);
    for (const g of ["b2_install_shape", "b2_preflight_refusals", "b2_installed_false_on_each_drift", "every_edge_of_table_E", "status_table_S_every_value",
      "dated_end_of_every_state", "off_runs_only_the_dated_ends", "policy_is_written_by_the_insert", "reversal_follows_b2s_own_sighting",
      "tell_waits_for_success", "reversal_sentence_frozen_at_admission", "begin_io_requires_a_fresh_complete_read_of_the_current_pi",
      "retry_rechecks_everything", "bb7_observe_newest_first_and_overflow_counted", "bb7_reversal_during_off_after_accepted_receipt",
      "bb5_cleanup_procedure_is_executable", "no_row_is_stuck",
      "kk3_obligation_catalog_drift", "kk1_delayed_first_on_lease",
      "kk1_first_lease_no_off_73h", "kk1_offer_write_once_on_release_and_repick",
      "kk5_deferred_same_period_outage", "kk1_old_period_stamp_survives_off",
      "kk8_owed_tell_d8_and_b7_periods", "kk9_maintenance_without_leasing",
      "kk1_tell_on_toggle_between_pick_and_decide", "kk1_it_and_i_birth_guard",
      "kk3_owed_tell_offer_guard", "hh1_begin_io_tell_survives_a_long_off",
      "hh2_no_receipt_scheduled_after_a_failure_notice", "kk2_recovery_owed_recorded_at_admission",
      "kk2_provider_refusal_keeps_obligation", "kk2_admission_and_obligation_roll_back_together",
      "kk2_failure_retry_and_s8_keep_one_horizon", "kk2_receipt_retry_after_recovery_closed",
      "kk2_waiting_class_admission", "kk2_recovery_owed_key_checks",
      "kk2_resighting_only_live_success", "kk2_resighting_overflow",
      "kk2_pre_admission_and_terminal_recovery", "kk2_two_recipients_two_horizons",
      "kk4_two_flaps_replace_wholly_obsolete_recovery", "kk7_partial_delivery_reopens_recovery",
      "b2f3_partial_recovery_without_failure_sighting",
      "kk7_duplicate_destination_siblings"]) {
      expect(out).toMatch(new RegExp(`^ok   GROUP ${g}`, "m"));
    }
  }, 1_500_000);
  it("B1's proofs on the 0362 schema [BB-5]: scripts/sql-harness-0359.mjs --stage 0362 runs green (every group; the destructive F4 cases in their own databases)", () => {
    const out = execFileSync(process.execPath, ["scripts/sql-harness-0359.mjs", "--stage", "0362"], { encoding: "utf8", timeout: 1_500_000, maxBuffer: 64 * 1024 * 1024 });
    expect(out).not.toMatch(/^FAIL /m);
    expect(out).toMatch(/^PASS 0359: \d+ checks in 89 groups .*STAGE 0362\)$/m);
    expect(out).toMatch(/^ok   gate_b2_b3_in_the_database :: stage 0362: the shared database's B2 \/ B3 definitions are unchanged/m);
    expect(out).toMatch(/^ok   install_shape :: stage 0362: the later files' functions in the family \(43\)/m);
  }, 1_600_000);
});
