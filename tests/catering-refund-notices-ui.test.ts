// @vitest-environment jsdom
/**
 * Catering refunds Part B2 — the notice state on screen [B2-18] [A-20] [BB-3]:
 *   the refund panel (rendered, jsdom, the summary from the real mapper plus a B2 `notices` block): no `notices` = no
 *     notice line at all (B1's bytes); one line per key in en and es; the tell words; the coverage gap; unavailable
 *   the ONE merge path: `summaryFor` returns `withNotices(...)`, and every read and mutation answer goes through it
 * The inventory page's Notices section is in tests/catering-refund-notices-inventory-ui.test.ts (node: the PGlite
 * harness reads the migrations through `import.meta.url`, which jsdom does not resolve to a file).
 * Synthetic ids only; nothing leaves the test.
 */
import { readFileSync } from "node:fs";
import { cleanup, render, screen } from "@testing-library/react";
import { jsx } from "react/jsx-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { TranslationProvider } from "@/lib/i18n/provider";
import { RefundPanel } from "@/components/catering/quotes/RefundPanel";
import { refundSummaryFromRpc, type RefundSummary, type RefundSummaryNotices } from "@/lib/catering/refunds-shared";
import { refundNoticeReasonGroup, type RefundCustomerEmailLine } from "@/lib/catering/refund-notices-shared";
import { formatDateLabel, formatTime } from "@/lib/i18n/format";
import { etCalendarDate } from "@/lib/operational-day";
import type { Language } from "@/lib/i18n/types";
import en from "@/lib/i18n/en.json";
import es from "@/lib/i18n/es.json";

const DICT: Record<Language, Record<string, string>> = { en: en as Record<string, string>, es: es as Record<string, string> };
const Q = "00000000-0000-4000-8000-0000000000b1";
const P1 = "00000000-0000-4000-8000-0000000000c1";
const R1 = "00000000-0000-4000-8000-0000000000e1";
const U = "00000000-0000-4000-8000-0000000000f1";
const AT = "2026-11-29T15:00:00Z";
const SETTLED = "2026-11-29T15:05:00Z";

// ── F7-shaped builders (as tests/catering-refund-panel-ui.test.ts) ──────────────────────────────────────
const pay = (over: Record<string, unknown> = {}) => ({
  payment_id: P1, kind: "deposit", status: "paid", amount_cents: 30000, paid_at: "2026-11-01T00:00:00Z", payment_intent: "pi_test_notice_ui_1",
  eligible: true, state: "known", known: true, checked_at: "2026-11-28T09:00:00Z", captured_cents: 30000, counted_cents: 0,
  in_flight_cents: 0, refundable_cents: 30000, blocked: false, stripe_whole: false, disagrees: false, account_slot: "location",
  livemode: false, credential_fp: "0123456789abcdef", last_attempt_at: "2026-11-28T09:00:01Z", last_attempt_result: "complete",
  refunds: [], requests: [], ...over,
});
const ref = (over: Record<string, unknown> = {}) => ({
  refund_id: "re_test_notice_ui_1", amount_cents: 5000, currency: "usd", status: "succeeded", previous_status: null, status_changed_at: null,
  created_at: "2026-11-27T09:00:06Z", request_id: null, names_request: false, kind: "none", attachable_to: null, ...over,
});
function summary(payments: unknown[], notices?: RefundSummaryNotices): RefundSummary {
  const raw = {
    quotes: [{ quote_id: Q, location_id: "00000000-0000-4000-8000-0000000000a1", payments, refundable_total_cents: 30000 }],
    generated_at: "2026-11-28T10:00:00Z",
    parts_ready: true,
  };
  const s = refundSummaryFromRpc(raw, { quoteId: Q, canRefund: true, canRelease: false, names: { [U]: "Synthetic Person" } })!;
  return notices ? { ...s, notices } : s;
}
const SUMMARY_URL = `/api/catering/quotes/${Q}/refunds`;
function serve(s: RefundSummary) {
  const fn = vi.fn(async (url: string) => (url === SUMMARY_URL
    ? { ok: true, status: 200, type: "basic", json: async () => ({ summary: s }) }
    : { ok: false, status: 500, type: "basic", json: async () => ({ code: "generic" }) }));
  vi.stubGlobal("fetch", fn);
  return fn;
}
const wrap = (child: unknown, lang: Language) => jsx(TranslationProvider, { initialLanguage: lang, children: child });
async function renderPanel(s: RefundSummary, lang: Language = "en") {
  serve(s);
  const r = render(wrap(jsx(RefundPanel, { quoteId: Q, openTrigger: null, onTriggerHandled: () => {}, onChanged: () => {} }), lang));
  await screen.findByTestId("refund-panel");
  await screen.findAllByTestId("refund-payment");
  return r;
}
const fill = (s: string, p: Record<string, string>) => s.replace(/\{(\w+)\}/g, (_, k: string) => p[k] ?? `{${k}}`);
const when = (iso: string, lang: Language) => `${formatDateLabel(etCalendarDate(iso), lang)} ${formatTime(iso, lang)}`;

/** One refund per line key. */
const LINES: Array<[string, RefundCustomerEmailLine]> = [
  ["baseline", { key: "baseline" }],
  ["waiting", { key: "waiting" }],
  ["will_send", { key: "will_send", at: AT }],
  ["sending", { key: "sending" }],
  ["sent", { key: "sent", at: SETTLED }],
  ["not_sent", { key: "not_sent", group: "who" }],
  ["maybe_sent", { key: "maybe_sent" }],
  ["none", { key: "none" }],
];
const refundId = (key: string) => `re_test_line_${key}`;
function expectedText(line: RefundCustomerEmailLine, lang: Language): string {
  const d = DICT[lang];
  const text = line.key === "will_send" ? fill(d["catering.refunds.notice.will_send"]!, { time: line.at ? when(line.at, lang) : "" })
    : line.key === "sent" ? fill(d["catering.refunds.notice.sent"]!, { time: line.at ? when(line.at, lang) : "" })
    : line.key === "not_sent" ? fill(d["catering.refunds.notice.not_sent"]!, { words: d[`catering.refunds.notice.reason.${line.group}`]! })
    : d[`catering.refunds.notice.${line.key}`]!;
  return `${d["catering.refunds.notice.label"]} ${text}`;
}
const okNotices = (over: Partial<RefundSummaryNotices> = {}): RefundSummaryNotices => ({
  status: "ok", noticesOn: true, coverageGaps: 0,
  refunds: LINES.map(([k, line]) => ({ refundId: refundId(k), line, tell: false })), ...over,
});
const allRefunds = () => pay({ refunds: LINES.map(([k]) => ref({ refund_id: refundId(k) })) });
const BOUND = "re_test_line_bound";
const boundRequest = (over: Record<string, unknown> = {}) => ({
  id: R1, status: "submitted", armed: true, amount_cents: 5000, reason_code: "customer_cancelled", trigger: "panel", requested_by: U,
  requested_at: "2026-11-27T09:00:00Z", armed_at: "2026-11-27T09:00:05Z", releasable_at: "2026-11-28T09:00:05Z", stripe_refund_id: BOUND,
  last_error_code: null, resolved_by: null, resolved_at: null, settled_at: "2026-11-27T09:00:07Z", arm_account_slot: "location", arm_livemode: false,
  arm_credential_fp: "0123456789abcdef", credential_changed: false, legacy: false, ...over,
});
/** The golden scenarios: every line key's refund, plus a payment with a BOUND request (the row the B2 span sits on). */
const goldenPayments = () => [allRefunds(), pay({
  payment_id: "00000000-0000-4000-8000-0000000000c2", payment_intent: "pi_test_notice_ui_2",
  refunds: [ref({ refund_id: BOUND, kind: "bound", request_id: R1, names_request: true })], requests: [boundRequest()],
})];
/** MAIN's markup (776c03cb's RefundPanel, rendered by this file's builders): tests/fixtures/refund-panel-main-markup.json. */
const MAIN_MARKUP = JSON.parse(readFileSync("tests/fixtures/refund-panel-main-markup.json", "utf8")) as { en: string; es: string; source: string };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("the refund panel's Customer email line [B2-18] [BB-3]", () => {
  it.each(["en", "es"] as const)("B2O-2/B2F-6 withheld receipt describes the earlier staff notice without assuming failure or delivery (%s)", async (lang) => {
    const reasons = ["failure_notified", "refund_failed", "refund_canceled"] as const;
    const notices = okNotices({ refunds: reasons.map((reason) => ({
      refundId: refundId(reason),
      line: { key: "not_sent", group: refundNoticeReasonGroup("withheld", reason)! },
      tell: false,
    })) });
    await renderPanel(summary([pay({ refunds: reasons.map((reason) => ref({ refund_id: refundId(reason) })) })], notices), lang);
    const lines = screen.getAllByTestId("refund-notice-line").map((line) => line.textContent ?? "");
    const statusChange = lines[0]!;
    expect(statusChange).toMatch(lang === "en" ? /Not sent: [a-z]/ : /No se envió: [a-z]/);
    expect(statusChange).not.toContain("..");
    expect(statusChange).not.toMatch(/fail|falló/i);
    expect(statusChange).toContain(lang === "en"
      ? "we started sending staff a notice about a change in this refund's status, so we do not email the customer a receipt for it."
      : "empezamos a enviar al equipo un aviso sobre un cambio en el estado de este reembolso, así que no le enviamos el recibo al cliente.");
    expect(lines[1]).toContain(lang === "en" ? "Stripe says this refund failed." : "Stripe dice que este reembolso falló.");
    expect(lines[2]).toContain(lang === "en" ? "Stripe says this refund was canceled." : "Stripe dice que este reembolso se canceló.");
  });

  it.each(["en", "es"] as const)("[BB-3] [Fable F14b] %s: a summary WITHOUT `notices` renders MAIN's markup byte for byte (golden of 776c03cb's panel)", async (lang) => {
    const { container } = await renderPanel(summary(goldenPayments()), lang);
    expect(screen.queryAllByTestId("refund-notice-line")).toHaveLength(0);
    expect(container.innerHTML).toBe(MAIN_MARKUP[lang]);
  });

  it("[BB-3] a summary WITHOUT `notices`: no notice line, no coverage line; an ok block with no rows renders the same bytes", async () => {
    const { container } = await renderPanel(summary([allRefunds()]));
    expect(screen.getAllByTestId("refund-stripe-refund")).toHaveLength(LINES.length);
    expect(screen.queryAllByTestId("refund-notice-line")).toHaveLength(0);
    expect(screen.queryByTestId("refund-notice-coverage-gap")).toBeNull();
    expect(container.textContent).not.toContain(DICT.en["catering.refunds.notice.label"]);
    const b1 = container.innerHTML;
    cleanup();
    const again = await renderPanel(summary([allRefunds()], okNotices({ refunds: [] })));
    expect(again.container.innerHTML).toBe(b1);
  });

  it.each(["en", "es"] as const)("[B2-18] %s: one line per key with the right words, under its own refund", async (lang) => {
    await renderPanel(summary([allRefunds()], okNotices()), lang);
    const rows = screen.getAllByTestId("refund-stripe-refund");
    expect(rows).toHaveLength(LINES.length);
    for (const [i, [key, line]] of LINES.entries()) {
      const row = rows[i]!;
      expect(row.textContent).toContain(refundId(key));
      const el = row.querySelector('[data-testid="refund-notice-line"]');
      expect(el, key).not.toBeNull();
      expect(el!.getAttribute("data-key")).toBe(key);
      expect(el!.textContent).toBe(expectedText(line, lang));
    }
    // never an address
    expect(document.body.textContent ?? "").not.toMatch(/@/);
  });

  it.each(["en", "es"] as const)("[B2-18] %s: `tell: true` adds the tell words; the not_sent line carries its reason group", async (lang) => {
    const d = DICT[lang];
    const n = okNotices({ refunds: [
      { refundId: refundId("not_sent"), line: { key: "not_sent", group: "changed" }, tell: true },
      { refundId: refundId("maybe_sent"), line: { key: "maybe_sent" }, tell: true },
      { refundId: refundId("waiting"), line: { key: "waiting" }, tell: false },
    ] });
    await renderPanel(summary([pay({ refunds: ["not_sent", "maybe_sent", "waiting"].map((k) => ref({ refund_id: refundId(k) })) })], n), lang);
    const lines = screen.getAllByTestId("refund-notice-line");
    expect(lines.map((l) => l.textContent)).toEqual([
      `${expectedText({ key: "not_sent", group: "changed" }, lang)} ${d["catering.refunds.notice.tell"]}`,
      `${expectedText({ key: "maybe_sent" }, lang)} ${d["catering.refunds.notice.tell"]}`,
      expectedText({ key: "waiting" }, lang),
    ]);
  });

  it.each(["en", "es"] as const)("[B2-18] %s: coverageGaps > 0 shows the coverage line; 0 does not", async (lang) => {
    await renderPanel(summary([allRefunds()], okNotices({ coverageGaps: 2 })), lang);
    expect(screen.getByTestId("refund-notice-coverage-gap").textContent).toBe(DICT[lang]["catering.refunds.notice.coverage_gap"]);
    cleanup();
    await renderPanel(summary([allRefunds()], okNotices({ coverageGaps: 0 })), lang);
    expect(screen.queryByTestId("refund-notice-coverage-gap")).toBeNull();
  });

  it.each(["en", "es"] as const)("[B2-18] %s: `status: unavailable` shows the unavailable line under every refund, and no coverage line", async (lang) => {
    await renderPanel(summary([allRefunds()], { status: "unavailable", noticesOn: false, refunds: [], coverageGaps: 3 }), lang);
    const lines = screen.getAllByTestId("refund-notice-line");
    expect(lines).toHaveLength(LINES.length);
    for (const l of lines) {
      expect(l.getAttribute("data-key")).toBe("unavailable");
      expect(l.textContent).toBe(DICT[lang]["catering.refunds.notice.unavailable"]);
    }
    expect(screen.queryByTestId("refund-notice-coverage-gap")).toBeNull();
  });

  it("[B2-18] a bound request carries the line of its own Stripe refund", async () => {
    const bound = BOUND;
    const s = summary([pay({
      refunds: [ref({ refund_id: bound, kind: "bound", request_id: R1, names_request: true })],
      requests: [boundRequest()],
    })], okNotices({ refunds: [{ refundId: bound, line: { key: "sent", at: SETTLED }, tell: false }] }));
    expect(s.payments[0]!.requests[0]!.view).toBe("bound");
    await renderPanel(s);
    const row = screen.getAllByTestId("refund-row").find((r) => r.getAttribute("data-view") === "bound")!;
    expect(row.querySelector('[data-testid="refund-notice-line"]')!.textContent).toBe(expectedText({ key: "sent", at: SETTLED }, "en"));
  });

  it("[FX-13] tell, then the refund fails: the read model drops the tell, and the panel no longer says 'Tell the customer'", async () => {
    const { noticeSummaryFromRpc } = await import("@/lib/catering/refund-notices-read");
    const rpcRow = (tell: boolean) => ({ quotes: [{ quote_id: Q, notices_on: true, coverage_gaps: 0, staff: [],
      refunds: [{ refund_id: refundId("not_sent"), baseline: false, receipt_state: "suppressed", receipt_reason: "no_payer", send_not_before: null, settled_at: SETTLED, tell }] }] });
    const viewOf = (tell: boolean): RefundSummaryNotices => {
      const q = noticeSummaryFromRpc(rpcRow(tell)).get(Q)!;
      return { status: "ok", noticesOn: q.noticesOn, coverageGaps: q.coverageGaps, refunds: q.refunds };
    };
    const tellWords = DICT.en["catering.refunds.notice.tell"]!;
    await renderPanel(summary([pay({ refunds: [ref({ refund_id: refundId("not_sent") })] })], viewOf(true)));
    expect(screen.getByTestId("refund-notice-line").textContent).toContain(tellWords);
    cleanup();
    // 0362's summary answers tell = false once the refund is failed / canceled (H2 fx13); the panel follows it
    await renderPanel(summary([pay({ refunds: [ref({ refund_id: refundId("not_sent"), status: "failed" })] })], viewOf(false)));
    expect(screen.getByTestId("refund-notice-line").textContent).not.toContain(tellWords);
  });

  it("[B2-18] every key the panel uses exists in en and es", () => {
    const keys = Object.keys(DICT.en).filter((k) => k.startsWith("catering.refunds.notice."));
    for (const [, line] of LINES) if (line.key !== "not_sent") expect(keys).toContain(`catering.refunds.notice.${line.key}`);
    for (const k of [...keys, "catering.refunds.notice.label", "catering.refunds.notice.tell", "catering.refunds.notice.coverage_gap", "catering.refunds.notice.unavailable"]) {
      expect([k, typeof DICT.en[k], typeof DICT.es[k]]).toEqual([k, "string", "string"]);
    }
    expect(Object.keys(DICT.es).filter((k) => k.startsWith("catering.refunds.notice.")).sort()).toEqual(keys.sort());
  });
});

describe("the ONE merge path: withNotices inside summaryFor [A-20]", () => {
  const src = readFileSync("lib/catering/refunds.ts", "utf8");
  const fnBody = (name: string) => {
    const start = src.search(new RegExp(`(?:export )?async function ${name}\\(`));
    expect(start, name).toBeGreaterThanOrEqual(0);
    const next = src.slice(start + 10).search(/\n(?:export )?(?:async )?function |\n\/\*\*/);
    return src.slice(start, next < 0 ? undefined : start + 10 + next);
  };
  it("[A-20] summaryFor returns withNotices(...); withNotices is called nowhere else", () => {
    expect(fnBody("summaryFor")).toMatch(/return withNotices\(sb, refundSummaryFromRpc\(/);
    const calls = [...src.matchAll(/\bwithNotices\(/g)].length;
    expect(calls).toBe(2); // its definition and its one call
  });
  it("[A-20] loadRefundSummary and checkRefunds answer through summaryFor", () => {
    expect(fnBody("loadRefundSummary")).toContain("return summaryFor(sb, actor, quote);");
    expect(fnBody("checkRefunds")).toContain("await summaryFor(sb, actor, quote)");
    expect(src).not.toMatch(/catering_refund_notice_summary/); // the notice read lives in refund-notices-read.ts only
  });
  it("[A-20] every mutation route answers with a fresh summary through loadRefundSummary", () => {
    for (const f of ["app/api/catering/quotes/[id]/refunds/route.ts", "app/api/catering/quotes/[id]/refunds/check/route.ts",
      "app/api/catering/quotes/[id]/refunds/[requestId]/release/route.ts", "app/api/catering/quotes/[id]/refunds/[requestId]/attach/route.ts",
      "app/api/catering/quotes/[id]/refunds/[requestId]/retry/route.ts"]) {
      const route = readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
      expect([f, /await loadRefundSummary\(/.test(route)]).toEqual([f, true]);
      expect([f, /refundSummaryFromRpc|catering_refund_summary/.test(route)]).toEqual([f, false]);
    }
  });
});
