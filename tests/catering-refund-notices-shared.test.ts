/**
 * Catering refunds Part B2 — the client-safe contract (lib/catering/refund-notices-shared.ts): the env decisions, the
 * one reply-to, the panel line, the reason groups, the settle outcome, and the TWINS with 0362's SQL (the recipient
 * table parsed from the migration text; the status classes and the tells table EXECUTED on PGlite carrying the real
 * 0362). Synthetic values only; no network, no email.
 */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PGliteInterface as PGlite } from "@electric-sql/pglite";

import {
  REFUND_NOTICE_KINDS,
  REFUND_NOTICE_REASONS,
  REFUND_NOTICE_RECIPIENT_ROWS,
  REFUND_NOTICE_STATES,
  REFUND_NOTICE_TERMINAL,
  RESEND_DEFINITE_REFUSALS,
  refundCustomerEmailLine,
  refundAllowlistValid,
  refundNoticeAddressValid,
  refundNoticeDelivery,
  refundNoticeReasonGroup,
  refundNoticeStatusClass,
  refundNoticeStatusWord,
  refundNoticeTells,
  REFUND_NOTICE_REASON_GROUPS,
  refundReplyTo,
  refundSettleOutcome,
  refundStaffDelivery,
  type RefundCustomerEmailLine,
  type RefundNoticeReasonGroup,
} from "@/lib/catering/refund-notices-shared";
import en from "@/lib/i18n/en.json";
import es from "@/lib/i18n/es.json";
import { notices } from "./helpers/refund-notices-pglite";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const EN = en as Record<string, string>;
const ES = es as Record<string, string>;
const M0362 = readFileSync("supabase/migrations/0362_catering_refund_notices.sql", "utf8").replace(/\r\n/g, "\n");

/** The body of one `create function public.<name>(...)` of 0362, from its header to the closing `$$;`. */
function sqlFunction(name: string): string {
  const start = M0362.indexOf(`create function public.${name}(`);
  expect(start, name).toBeGreaterThanOrEqual(0);
  const end = M0362.indexOf("$$;", start);
  expect(end, name).toBeGreaterThan(start);
  return M0362.slice(start, end);
}

// ── The env decisions [B2-1] [B2-10] ──────────────────────────────────────────────────────────────────────
describe("refundNoticeDelivery: the customer allowlists on the exact address [B2-1] [B2-10]", () => {
  const PAT = "pat@example.test";
  const cases: Array<[string, { allowlist: string | undefined; portalAllowlist: string | undefined; email: string | null }, string]> = [
    ["allowlist unset", { allowlist: undefined, portalAllowlist: "*", email: PAT }, "allowlist_closed"],
    ["allowlist empty", { allowlist: "", portalAllowlist: "*", email: PAT }, "allowlist_closed"],
    ["allowlist blank", { allowlist: "   ", portalAllowlist: "*", email: PAT }, "allowlist_closed"],
    ["* and the portal allowlist open", { allowlist: "*", portalAllowlist: "*", email: PAT }, "open"],
    ["* but the portal allowlist names someone else", { allowlist: "*", portalAllowlist: "other@example.test", email: PAT }, "portal_allowlist"],
    ["* but the portal allowlist empty (closed)", { allowlist: "*", portalAllowlist: "", email: PAT }, "portal_allowlist"],
    ["* and the portal allowlist unset (its own default, not this customer)", { allowlist: "*", portalAllowlist: undefined, email: PAT }, "portal_allowlist"],
    ["an explicit list that names the address", { allowlist: "x@example.test, pat@example.test", portalAllowlist: "*", email: PAT }, "open"],
    ["an explicit list, matched case-insensitively", { allowlist: " PAT@EXAMPLE.TEST ", portalAllowlist: "*", email: "Pat@Example.Test" }, "open"],
    ["an explicit list that does not name the address", { allowlist: "x@example.test", portalAllowlist: "*", email: PAT }, "not_allowlisted"],
    ["listed, but not on the portal allowlist", { allowlist: PAT, portalAllowlist: "x@example.test", email: PAT }, "portal_allowlist"],
    ["no address (null), even with *", { allowlist: "*", portalAllowlist: "*", email: null }, "allowlist_closed"],
    ["no address (empty), even with *", { allowlist: "*", portalAllowlist: "*", email: "" }, "allowlist_closed"],
    // [FX-8] EVERY entry is validated: a malformed one closes the gate even beside a valid matching entry
    ["[FX-8] a matching address next to a MALFORMED entry", { allowlist: "pat@example.test, not-an-address", portalAllowlist: "*", email: PAT }, "allowlist_closed"],
    ["[FX-8] a matching address next to a bare word", { allowlist: "pat@example.test,everyone", portalAllowlist: "*", email: PAT }, "allowlist_closed"],
    ["[FX-8] an entry with a space inside", { allowlist: "pat@example.test, x y@example.test", portalAllowlist: "*", email: PAT }, "allowlist_closed"],
    ["[FX-8] empty pieces between commas are ignored (still a valid list)", { allowlist: "pat@example.test,, ", portalAllowlist: "*", email: PAT }, "open"],
    ["[FX-8] * beside an address is a valid list", { allowlist: "*, x@example.test", portalAllowlist: "*", email: "x@example.test" }, "open"],
  ];
  it.each(cases)("[B2-1] [B2-10] %s", (_name, input, expected) => {
    expect(refundNoticeDelivery(input)).toBe(expected);
  });
});

describe("refundStaffDelivery: only exactly \"1\" opens [B2-1]", () => {
  it("[B2-1] \"1\" is open; anything else is staff_email_off", () => {
    expect(refundStaffDelivery({ staffSwitch: "1" })).toBe("open");
    for (const v of [undefined, "", "0", " 1", "1 ", "true", "yes", "on", "11"]) {
      expect([v, refundStaffDelivery({ staffSwitch: v })]).toEqual([v, "staff_email_off"]);
    }
  });
});

// ── The ONE reply-to [B2-17] [Juan Q2] ────────────────────────────────────────────────────────────────────
describe("refundReplyTo: one env CATERING_REFUND_REPLY_TO [B2-17] [Juan Q2]", () => {
  it("[B2-17] unset or empty -> null (no header)", () => {
    expect(refundReplyTo({})).toBeNull();
    expect(refundReplyTo({ CATERING_REFUND_REPLY_TO: "" })).toBeNull();
    expect(refundReplyTo({ CATERING_REFUND_REPLY_TO: "   " })).toBeNull();
  });
  it("[B2-17] [Juan Q2] whitespace and upper case are trimmed and lowercased", () => {
    expect(refundReplyTo({ CATERING_REFUND_REPLY_TO: "  Refund@Example.TEST \n" })).toBe("refund@example.test");
  });
  it("[B2-17] an invalid value -> null (no header; the send still goes)", () => {
    for (const v of ["refund.example.test", "a@b@example.test", "re fund@example.test", "a@example.test,b@example.test",
      "a@example.test b@example.test", "Refunds <refund@example.test>", `${"a".repeat(250)}@example.test`, "refund@localhost"]) {
      expect([v, refundReplyTo({ CATERING_REFUND_REPLY_TO: v })]).toEqual([v, null]);
    }
  });
  it("[B2-17] 254 characters is accepted, 255 is not", () => {
    const at254 = `${"a".repeat(254 - "@example.test".length)}@example.test`;
    expect(at254.length).toBe(254);
    expect(refundReplyTo({ CATERING_REFUND_REPLY_TO: at254 })).toBe(at254);
    expect(refundReplyTo({ CATERING_REFUND_REPLY_TO: `a${at254}` })).toBeNull();
  });
  it("[Juan Q2] reads exactly one env name", () => {
    expect(refundReplyTo({ CATERING_REFUND_REPLY_TO_S1: "refund@example.test", REPLY_TO: "refund@example.test" })).toBeNull();
  });
});

// ── The twins with the SQL [AA7] [BB8] [B2-21] ────────────────────────────────────────────────────────────
describe("twins with 0362 [AA7] [BB8] [B2-21]", () => {
  let db: PGlite;
  beforeAll(async () => {
    db = await notices.base();
  });
  afterAll(async () => {
    await db?.close();
  });

  it("[AA7] REFUND_NOTICE_RECIPIENT_ROWS equals the CASE of catering_refund_notice_recipient_row", () => {
    const body = sqlFunction("catering_refund_notice_recipient_row");
    const parsed: Record<string, string> = {};
    for (const m of body.matchAll(/when p_kind in \(([^)]*)\) then '([A-Z])'/g)) {
      for (const k of m[1]!.split(",")) parsed[k.trim().replace(/^'|'$/g, "")] = m[2]!;
    }
    for (const m of body.matchAll(/when p_kind = '([a-z_]+)' then '([A-Z])'/g)) parsed[m[1]!] = m[2]!;
    expect(Object.keys(parsed).length).toBeGreaterThan(0);
    expect(parsed).toEqual({ ...REFUND_NOTICE_RECIPIENT_ROWS });
    expect(Object.keys(REFUND_NOTICE_RECIPIENT_ROWS).sort()).toEqual([...REFUND_NOTICE_KINDS].sort());
  });

  it("[AA7] the SQL table, executed, gives the same row for every kind (and null for an unknown kind)", async () => {
    for (const k of [...REFUND_NOTICE_KINDS, "staff_something_new"]) {
      const r = await db.query<{ r: string | null }>("select public.catering_refund_notice_recipient_row($1) as r", [k]);
      expect([k, r.rows[0]!.r]).toEqual([k, (REFUND_NOTICE_RECIPIENT_ROWS as Record<string, string>)[k] ?? null]);
    }
  });

  it("[BB8] refundNoticeStatusClass / refundNoticeStatusWord agree with the SQL on every value", async () => {
    const values = ["succeeded", "pending", null, "requires_action", "failed", "canceled", "something_unknown", ""];
    for (const v of values) {
      const r = await db.query<{ c: string; w: string }>(
        "select public.catering_refund_notice_status_class($1) c, public.catering_refund_notice_status_word($1) w", [v]);
      expect([v, r.rows[0]]).toEqual([v, { c: refundNoticeStatusClass(v), w: refundNoticeStatusWord(v) }]);
    }
    // and the expected values themselves
    expect(values.map((v) => refundNoticeStatusClass(v))).toEqual(["success", "waiting", "waiting", "waiting", "final_failure", "final_failure", "waiting", "waiting"]);
    expect(values.map((v) => refundNoticeStatusWord(v))).toEqual(["succeeded", "processing", "processing", "needs_action", "failed", "canceled", "unknown", "unknown"]);
  });

  it("[B2-21] refundNoticeTells equals catering_refund_notice_tells for every (state, reason) pair", async () => {
    const pairs: Array<[string, string | null]> = [];
    for (const [state, reasons] of Object.entries(REFUND_NOTICE_REASONS)) for (const r of reasons) pairs.push([state, r]);
    for (const s of ["accepted", "obsolete", "no_recipient", "too_late", "send_failed", "new", "held", "suppressed", "timeout", "delivery_unknown"]) pairs.push([s, null]);
    pairs.push(["suppressed", "something_unknown"]);
    for (const [state, reason] of pairs) {
      const r = await db.query<{ t: boolean }>("select public.catering_refund_notice_tells($1, $2) as t", [state, reason]);
      expect([state, reason, r.rows[0]!.t]).toEqual([state, reason, refundNoticeTells(state, reason)]);
    }
    // a few rows of 2.3b pinned by value
    expect(refundNoticeTells("suppressed", "no_address")).toBe(true);
    expect(refundNoticeTells("suppressed", "currency_unsupported")).toBe(true); // [FX-3] staff tell the customer
    expect(refundNoticeTells("suppressed", "email_off")).toBe(false);
    expect(refundNoticeTells("suppressed", "recipient_unauthorized")).toBe(false);
    expect(refundNoticeTells("withheld", "refund_failed")).toBe(false);
    expect(refundNoticeTells("send_failed", null)).toBe(true);
  });

  // [GG7] [HH3] ONE token table, tests/fixtures/refund-allowlist-tokens.json (shared with the read-only sim run
  // SCR/refund-0362/tokens-sim.mjs, whose answers it records): fed to the TS checks, to PGlite carrying the real 0362,
  // and compared with what the SIM answered.
  const TOKENS_FX = JSON.parse(readFileSync("tests/fixtures/refund-allowlist-tokens.json", "utf8")) as {
    tokens: string[]; sim: boolean[]; simAddress: boolean[]; simRun: { db: string; lowerLen: number[] } };
  const TOKENS: string[] = TOKENS_FX.tokens;
  const I_DOT = String.fromCodePoint(0x130); // LATIN CAPITAL LETTER I WITH DOT ABOVE: ICU lower() = "i" + U+0307
  const PAT = "pat@example.test";
  const isAscii = (t: string) => [...t].every((c) => c.codePointAt(0)! <= 0x7f);
  /** [HH3] The allowlist entry rule in SQL, EXACTLY as the sim run executes it (here on PGlite, the real 0362). */
  const sqlAllowPglite = async (t: string) => (await db.query<{ v: boolean }>(
    "select octet_length($1::text) = char_length($1::text) and public.catering_refund_notice_address($1::text) is not null as v", [t])).rows[0]!.v;
  const sqlAddressPglite = async (t: string) => (await db.query<{ a: string | null }>("select public.catering_refund_notice_address($1) as a", [t])).rows[0]!.a;
  /** The SIM database's [:space:] / [:cntrl:] code points (Postgres 17, ICU en_US.UTF-8), read from EVERY code point on
   *  2026-11-29 by SCR/refund-0362/census-sim.mjs (read-only). PGlite refuses a strict subset; these four are the difference. */
  const SIM_CENSUS = [[0x1, 0x20], [0x7f, 0xa0], [0x1680, 0x1680], [0x2000, 0x200a], [0x2028, 0x2029], [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000]];
  const SIM_ONLY = [0xa0, 0x1680, 0x2007, 0x202f];
  /** The answer of 0362's validator on the SIM: PGlite's answer, except that a token holding one of SIM_ONLY is refused. */
  const sqlAddress = async (t: string) => ([...t].some((c) => SIM_ONLY.includes(c.codePointAt(0)!)) ? null : sqlAddressPglite(t));
  it("[GG7] [HH3] refundNoticeAddressValid answers EXACTLY what catering_refund_notice_address answers on every ASCII token: PGlite AND the sim (recorded)", async () => {
    expect(TOKENS[24]!.length).toBe(254);
    expect([TOKENS_FX.sim.length, TOKENS_FX.simAddress.length, TOKENS_FX.simRun.lowerLen.length]).toEqual([TOKENS.length, TOKENS.length, TOKENS.length]);
    for (const [i, t] of TOKENS.entries()) {
      if (!isAscii(t)) continue; // [HH3] exact on ASCII only: the allowlist refuses every other token before asking it
      expect([JSON.stringify(t), refundNoticeAddressValid(t)]).toEqual([JSON.stringify(t), (await sqlAddressPglite(t)) !== null]);
      expect([JSON.stringify(t), refundNoticeAddressValid(t)]).toEqual([JSON.stringify(t), TOKENS_FX.simAddress[i]]);
    }
    // the modelled sim of round 2 (PGlite + the four sim-only space code points) still agrees on every token WITHOUT an
    // expanding code point; the expanding ones are HH3's own test below
    for (const t of TOKENS.filter((x) => !x.includes(I_DOT))) {
      expect([JSON.stringify(t), refundNoticeAddressValid(t)]).toEqual([JSON.stringify(t), (await sqlAddress(t)) !== null]);
    }
    expect(refundNoticeAddressValid("pa\u0001t@example.test")).toBe(false); // Astra FX-8: an interior control character
    expect(refundNoticeAddressValid("  Pat@Example.TEST  ")).toBe(true);
  });
  it("[GG7] the class, for EVERY code point: the TS twin refuses exactly what the sim classifies [:space:] / [:cntrl:]; PGlite a strict subset", async () => {
    const census = (await db.query<{ lo: number; hi: number }>(`with c as (select g from generate_series(1, 1114111) g where g not between 55296 and 57343),
        m as (select g from c where chr(g) ~ '[[:space:][:cntrl:]]'), runs as (select g, g - row_number() over (order by g) as grp from m)
        select min(g)::int as lo, max(g)::int as hi from runs group by grp order by lo`)).rows.map((x) => [x.lo, x.hi]);
    const refused: number[][] = [];
    const add = (cp: number) => { const last = refused[refused.length - 1]; if (last && last[1] === cp - 1) last[1] = cp; else refused.push([cp, cp]); };
    for (let cp = 1; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const ch = String.fromCodePoint(cp);
      if ('@<>,;"()'.includes(ch)) continue; // the seven separators: refused by name, not by class
      if (!refundNoticeAddressValid(`a${ch}b@example.test`)) add(cp);
    }
    expect(refused).toEqual(SIM_CENSUS); // the twin refuses EXACTLY what the sim's validator refuses
    // PGlite (the harness) refuses a strict subset: the same runs once the four sim-only code points are taken out
    const inRuns = (runs: number[][], cp: number) => runs.some(([lo, hi]) => cp >= lo! && cp <= hi!);
    const pgliteOnly: number[] = [], simOnly: number[] = [];
    for (const [lo, hi] of [...census, ...SIM_CENSUS]) for (let cp = lo!; cp <= hi!; cp++) {
      if (inRuns(census, cp) && !inRuns(SIM_CENSUS, cp)) pgliteOnly.push(cp);
      if (inRuns(SIM_CENSUS, cp) && !inRuns(census, cp) && !simOnly.includes(cp)) simOnly.push(cp);
    }
    expect([pgliteOnly, simOnly.sort((a, b) => a - b)]).toEqual([[], SIM_ONLY]);
  });
  it("[GG7] [HH3] the allowlist entry rule, token by token: TypeScript === SQL on PGlite (the real 0362) === SQL on the SIM (recorded); a refused token closes the gate beside a matching entry", async () => {
    let compared = 0;
    for (const [i, t] of TOKENS.entries()) {
      if (t.includes(",")) continue; // a comma splits entries
      const piece = t.replace(/^ +| +$/g, "");
      const byName = piece === "" || piece === "*"; // an empty piece is ignored; `*` is allowed by name, not as an address
      const ts = refundAllowlistValid(`${PAT},${t}`);
      const pg = byName || (await sqlAllowPglite(t));
      const sim = byName || TOKENS_FX.sim[i]!;
      expect([JSON.stringify(t), ts, ts]).toEqual([JSON.stringify(t), pg, sim]);
      expect([JSON.stringify(t), refundNoticeDelivery({ allowlist: `${PAT},${t}`, portalAllowlist: "*", email: PAT })])
        .toEqual([JSON.stringify(t), ts ? "open" : "allowlist_closed"]);
      compared++;
    }
    expect(compared).toBe(TOKENS.length - 1);
    // every non-ASCII token is refused, on all three
    for (const [i, t] of TOKENS.entries()) if (!isAscii(t)) expect([JSON.stringify(t), refundAllowlistValid(t), TOKENS_FX.sim[i]]).toEqual([JSON.stringify(t), false, false]);
  });
  it("[HH3] the case-EXPANDING tokens (250 x U+0130 + \"@a.b\" and three more): 254 code points raw, past 254 after the SIM's ICU lower(); beside a valid matching entry each is allowlist_closed on BOTH sides", async () => {
    expect(TOKENS).toContain(`${I_DOT.repeat(250)}@a.b`);
    const expanding = [...TOKENS.entries()].filter(([, t]) => t.includes(I_DOT) && [...t].length === 254);
    expect(expanding.length).toBe(4);
    expect(TOKENS_FX.simRun.db).toMatch(/ICU en_US\.UTF-8 UTF8/);
    for (const [i, t] of expanding) {
      const name = JSON.stringify(t).slice(0, 40);
      expect([name, TOKENS_FX.simRun.lowerLen[i]! > 254, TOKENS_FX.simAddress[i]]).toEqual([name, true, false]); // the sim expands and refuses it
      expect([name, refundNoticeAddressValid(t)]).toEqual([name, true]); // the raw-length twin alone would have accepted it (Astra R2-3)
      expect([name, refundAllowlistValid(t), await sqlAllowPglite(t), TOKENS_FX.sim[i]]).toEqual([name, false, false, false]);
      for (const list of [`${t},${PAT}`, `${PAT},${t}`]) {
        expect([name, refundNoticeDelivery({ allowlist: list, portalAllowlist: "*", email: PAT })]).toEqual([name, "allowlist_closed"]);
        // the SQL side of the same list: every entry by the SQL rule -> one refused entry closes it (PGlite, and the sim's record)
        const pgEntries = await Promise.all(list.split(",").map((e) => sqlAllowPglite(e)));
        const simEntries = list.split(",").map((e) => TOKENS_FX.sim[TOKENS.indexOf(e)]);
        expect([name, pgEntries.every(Boolean), simEntries.every(Boolean), simEntries.length]).toEqual([name, false, false, 2]);
      }
    }
    // a short non-ASCII token the sim's VALIDATOR accepts is still refused by the allowlist rule, on both sides
    const short = TOKENS.indexOf(`${I_DOT}@example.test`);
    expect([TOKENS_FX.simAddress[short], TOKENS_FX.sim[short], await sqlAllowPglite(TOKENS[short]!), refundAllowlistValid(TOKENS[short]!)]).toEqual([true, false, false, false]);
  });
});

// ── The panel line and the reason groups [B2-18] ──────────────────────────────────────────────────────────
describe("refundCustomerEmailLine for every receipt state and the baseline [B2-18]", () => {
  const AT = "2026-11-29T15:00:00Z";
  const SETTLED = "2026-11-29T15:05:00Z";
  const row = (receipt_state: string | null, receipt_reason: string | null = null, baseline = false) =>
    ({ baseline, receipt_state, receipt_reason, send_not_before: AT, settled_at: SETTLED });

  it("[B2-18] the baseline wins over any state", () => {
    for (const s of [null, ...REFUND_NOTICE_STATES]) expect(refundCustomerEmailLine(row(s, null, true))).toEqual({ key: "baseline" });
  });
  it("[B2-18] every state maps to its line", () => {
    const expected: Record<string, RefundCustomerEmailLine> = {
      new: { key: "waiting" }, held: { key: "waiting" }, deferred: { key: "waiting" },
      scheduled: { key: "will_send", at: AT },
      possibly_sent: { key: "sending" },
      accepted: { key: "sent", at: SETTLED },
      delivery_unknown: { key: "maybe_sent" },
      suppressed: { key: "not_sent", group: "who" },
      withheld: { key: "not_sent", group: "refund_failed" },
      obsolete: { key: "not_sent", group: "not_shown" },
      no_recipient: { key: "not_sent", group: "nobody" },
      timeout: { key: "not_sent", group: "checked_in_time" },
      too_late: { key: "not_sent", group: "too_late" },
      send_failed: { key: "not_sent", group: "refused" },
    };
    expect(Object.keys(expected).sort()).toEqual([...REFUND_NOTICE_STATES].sort());
    for (const s of REFUND_NOTICE_STATES) expect([s, refundCustomerEmailLine(row(s))]).toEqual([s, expected[s]]);
    expect(refundCustomerEmailLine(row(null))).toEqual({ key: "none" });
  });
  it("[B2-18] a not-sent line carries the group of its reason", () => {
    expect(refundCustomerEmailLine(row("suppressed", "allowlist_closed"))).toEqual({ key: "not_sent", group: "not_on" });
    expect(refundCustomerEmailLine(row("suppressed", "refund_changed"))).toEqual({ key: "not_sent", group: "changed" });
    expect(refundCustomerEmailLine(row("withheld", "refund_canceled"))).toEqual({ key: "not_sent", group: "refund_canceled" });
    expect(refundCustomerEmailLine(row("something_new"))).toEqual({ key: "not_sent", group: "not_shown" });
  });
});

describe("refundNoticeReasonGroup: a group for every terminal, each with en AND es words [B2-18]", () => {
  const expected: Record<string, Record<string, RefundNoticeReasonGroup>> = {
    suppressed: {
      email_off: "not_on", allowlist_closed: "not_on", not_allowlisted: "not_on", portal_allowlist: "not_on", staff_email_off: "not_on",
      no_payer: "who", payer_mismatch: "who", shop_mismatch: "who", no_live_revision: "who", no_address: "who", customer_inactive: "who",
      recipient_changed: "changed", refund_changed: "changed", payment_ineligible: "changed",
      recipient_unauthorized: "unauthorized",
      currency_unsupported: "currency", // [FX-3]
    },
    withheld: { refund_failed: "refund_failed", refund_canceled: "refund_canceled", failure_notified: "failure_notified" }, // [GG5]
    obsolete: { duplicate_destination: "duplicate", recovered: "not_shown" }, // [FX-2] [GG4]
    timeout: { evaluation_timeout: "checked_in_time", held_too_long: "checked_in_time" },
    delivery_unknown: { cutoff_reached: "maybe_sent", withdrawn_after_attempt: "maybe_sent", provider_context_changed: "maybe_sent",
      envelope_changed: "maybe_sent", key_conflict: "maybe_sent" },
  };
  it("[B2-18] every (state, reason) of REFUND_NOTICE_REASONS has its group", () => {
    for (const [state, reasons] of Object.entries(REFUND_NOTICE_REASONS)) {
      expect(Object.keys(expected[state]!).sort(), state).toEqual([...reasons].sort());
      for (const r of reasons) expect([state, r, refundNoticeReasonGroup(state, r)]).toEqual([state, r, expected[state]![r]]);
    }
  });
  it("[B2-18] the terminals without a reason, and a non-terminal", () => {
    expect(refundNoticeReasonGroup("accepted", null)).toBe("sent");
    expect(refundNoticeReasonGroup("obsolete", null)).toBe("not_shown");
    expect(refundNoticeReasonGroup("no_recipient", null)).toBe("nobody");
    expect(refundNoticeReasonGroup("too_late", null)).toBe("too_late");
    expect(refundNoticeReasonGroup("send_failed", null)).toBe("refused");
    for (const s of ["new", "held", "scheduled", "deferred", "possibly_sent"]) expect(refundNoticeReasonGroup(s, null)).toBeNull();
  });
  it("[B2-18] every group of every terminal has en and es keys catering.refunds.notice.reason.<group>", () => {
    const groups = new Set<string>();
    for (const state of REFUND_NOTICE_TERMINAL) {
      // obsolete carries no reason, or FX-2's duplicate_destination, or GG4's recovered
      const reasons = [...((REFUND_NOTICE_REASONS as Record<string, readonly string[]>)[state] ?? [null]), ...(state === "obsolete" ? [null] : [])];
      for (const r of reasons) {
        const g = refundNoticeReasonGroup(state, r);
        expect([state, r, g === null]).toEqual([state, r, false]);
        groups.add(g!);
      }
    }
    expect([...groups].sort()).toEqual([...REFUND_NOTICE_REASON_GROUPS].sort()); // [FX-2] [FX-3] [GG5]: 16 groups, the closed list
    for (const g of groups) {
      const key = `catering.refunds.notice.reason.${g}`;
      expect([key, typeof EN[key], typeof ES[key]]).toEqual([key, "string", "string"]);
      expect(EN[key]!.trim(), key).not.toBe("");
      expect(ES[key]!.trim(), key).not.toBe("");
    }
  });
});

// ── Resend's answer -> settle [B2-11] ─────────────────────────────────────────────────────────────────────
describe("refundSettleOutcome [B2-11]", () => {
  it("[B2-11] an id is accepted", () => {
    expect(refundSettleOutcome({ id: "msg_synthetic_1" })).toBe("accepted");
  });
  it("[B2-11] invalid_idempotent_request is a conflict", () => {
    expect(refundSettleOutcome({ error: "conflict", code: "invalid_idempotent_request" })).toBe("conflict");
  });
  it.each([...RESEND_DEFINITE_REFUSALS])("[B2-11] %s is a definite refusal", (code) => {
    expect(refundSettleOutcome({ error: "refused", code })).toBe("refused");
  });
  it("[B2-11] everything else is uncertain (nothing assumed)", () => {
    for (const code of ["concurrent_idempotent_requests", "resource_locked", "rate_limit_exceeded", "daily_quota_exceeded", "application_error",
      "service_unavailable", "dns_lookup_failed", "something_new"]) {
      expect([code, refundSettleOutcome({ error: "x", code })]).toEqual([code, "uncertain"]);
    }
    expect(refundSettleOutcome({ error: "x" })).toBe("uncertain");
    expect(refundSettleOutcome({ id: "" })).toBe("uncertain");
    expect(refundSettleOutcome(null)).toBe("uncertain");
    expect(refundSettleOutcome(undefined)).toBe("uncertain");
  });
  it("[B2-11] the refusal list is closed and has no retryable code", () => {
    expect(new Set(RESEND_DEFINITE_REFUSALS).size).toBe(RESEND_DEFINITE_REFUSALS.length);
    for (const c of ["concurrent_idempotent_requests", "invalid_idempotent_request", "resource_locked", "rate_limit_exceeded", "application_error", "service_unavailable"]) {
      expect(RESEND_DEFINITE_REFUSALS).not.toContain(c);
    }
  });
});
