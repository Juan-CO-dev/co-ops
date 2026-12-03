/**
 * [GG2] (RULINGS-refundB2-fix2.md; FX-1) The sim lock checks' fixture cleanup, pinned STATICALLY: the lock-first order
 * of BOTH scripts' `cleanupSQL` (control row -> users -> quotes -> payments -> the observation row, each FOR UPDATE in
 * ONE ascending statement, all BEFORE the first delete or trigger change), and the 0362 lock check's L18-L20 race the
 * EXACT statements `cleanupSQL` commits (`cleanupStatements`), never a one-payment variant. A change to the cleanup's
 * order fails here before any sim run. Synthetic fixture ids only; no network.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Script = any;
const load = async (path: string): Promise<Script> => import(/* @vite-ignore */ path);

/** The offsets of the lock statements and of the first destructive statement, in text order. */
function order(sql: string) {
  const at = (re: RegExp) => sql.search(re);
  return {
    control: at(/select 1 from public\.catering_refund_notice_control where id for update;/),
    users: at(/select 1 from public\.users where id in \([^)]*\) order by id for update;/),
    quotes: at(/select 1 from public\.catering_quotes where id in \([^)]*\) order by id for update;/),
    payments: at(/select 1 from public\.catering_payments where id = any\([^)]*\) order by id for update;/),
    observation: at(/select 1 from public\.catering_refund_observation where id for update;/),
    firstWrite: at(/\b(delete from|alter table|update public\.)/),
  };
}

describe("[GG2] the sim cleanups lock every parent first, in the ONE order", () => {
  it("[GG2] refund-0362-lock-check cleanupSQL: control -> users -> quotes -> payments -> observation FOR UPDATE, then the first write", async () => {
    const c62 = await load("../scripts/sim/refund-0362-lock-check.mjs");
    const sql: string = c62.cleanupSQL({ ...c62.fixture(), opened: true, b3Created: true });
    const o = order(sql);
    expect(o.control).toBeGreaterThan(-1);
    expect([o.control < o.users, o.users < o.quotes, o.quotes < o.payments, o.payments < o.observation, o.observation < o.firstWrite])
      .toEqual([true, true, true, true, true]);
    // the parents are deleted (main rows) and the observation row is reset, after B2's and B1's rows
    for (const re of [/delete from public\.catering_refund_notices where/, /delete from public\.catering_refund_observed where/,
      /delete from public\.catering_payments where/, /delete from public\.catering_quotes where/, /delete from public\.users where/,
      /update public\.catering_refund_observation set transitions = 0/]) expect(sql.search(re), String(re)).toBeGreaterThan(o.observation);
  });

  it.each([["0362"], ["0359"]])("[GG2] refund-0359-lock-check cleanupSQL (stage %s): the same lock-first order", async (stage) => {
    const c59 = await load("../scripts/sim/refund-0359-lock-check.mjs");
    const f = { ...c59.fixture(), created: stage === "0362" ? ["b3"] : ["b2", "b3"], opened: stage === "0362" };
    const o = order(c59.cleanupSQL(f, stage));
    if (stage === "0362") expect(o.control).toBeGreaterThan(-1);
    expect([o.users > -1, o.users < o.quotes, o.quotes < o.payments, o.payments < o.observation, o.observation < o.firstWrite])
      .toEqual([true, true, true, true, true]);
    if (stage === "0362") expect(o.control).toBeLessThan(o.users);
  });

  it("[GG2] cleanupSQL commits EXACTLY cleanupStatements, and L18-L20 race cleanupStatements (no one-payment variant)", async () => {
    const c62 = await load("../scripts/sim/refund-0362-lock-check.mjs");
    const f = { ...c62.fixture(), opened: true };
    expect(c62.cleanupSQL(f)).toBe(`begin;${c62.cleanupStatements(f)}\n    commit;`);
    expect(c62.cleanupRaceBody(f).startsWith(c62.cleanupStatements(f))).toBe(true);
    const src = readFileSync("scripts/sim/refund-0362-lock-check.mjs", "utf8");
    expect(src).not.toMatch(/fullCleanupBody|cleanupOneBody\(f, 2\)/);
    const l18 = src.slice(src.indexOf("for (const [label, body] of [['L18"), src.indexOf("L21 [GG1]"));
    expect(l18).toMatch(/const cln = \{ body: cleanupRaceBody\(f\), role: null, end: 'rollback' \}/);
  });
});
