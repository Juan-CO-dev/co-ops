// @vitest-environment jsdom
/**
 * The refund panel and the pipeline banner (catering refunds Part B1 v2), RENDERED (plan 4.3 as amended by section 15).
 * Summaries are built by the real mapper (`refundSummaryFromRpc`) from F7-shaped JSON, and the routes are a `fetch`
 * stub that follows the HTTP contract (refundB1-parts/v2-LIB-API.md); nothing leaves the test.
 *
 * Covers: no figure and no button unless every eligible payment is known (each not-known state renders NO currency
 * amount at all); "Check Stripe now"; the paused, unconfirmed (exact text), blocked, disagreement and claim lines;
 * per-row truth after a mixed press; the confirm sends `seenRefundableCents`; the 409 re-draw and the [S11] text
 * (exact, en + es); the resolve steps (account and mode named, fingerprint [T5], nothing pre-selected, "could not
 * tell" makes no request, attach lists only `attachableTo` refunds, release hidden before `releasableAt`, `legacy` and
 * `credential_changed` show the tell-CC line and no form); NO request between the password unlock and the action it
 * was typed for; the banner shows an amount only when known; and en + es parity for every key the panel, the banner
 * and the inventory page use.
 */
import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { jsx } from "react/jsx-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TranslationProvider } from "@/lib/i18n/provider";
import { RefundPanel } from "@/components/catering/quotes/RefundPanel";
import { LeadRefundBanner, RefundsSwitch } from "@/components/catering/LeadRefundBanner";
import {
  REFUND_ACCOUNT_SLOTS,
  REFUND_CLAIM_KINDS,
  REFUND_ERROR_CODES,
  REFUND_FINDINGS,
  REFUND_REASON_CODES,
  refundSummaryFromRpc,
  type RefundSummary,
} from "@/lib/catering/refunds-shared";
import { formatCents, formatDateLabel, formatTime } from "@/lib/i18n/format";
import { REFUND_NOTICE_REASON_GROUPS } from "@/lib/catering/refund-notices-shared";
import { etCalendarDate } from "@/lib/operational-day";
import type { Language } from "@/lib/i18n/types";
import en from "@/lib/i18n/en.json";
import es from "@/lib/i18n/es.json";

const EN = en as Record<string, string>;
const ES = es as Record<string, string>;
const Q = "00000000-0000-4000-8000-0000000000b1";
const L = "00000000-0000-4000-8000-0000000000d1";
const P1 = "00000000-0000-4000-8000-0000000000c1";
const P2 = "00000000-0000-4000-8000-0000000000c2";
const R1 = "00000000-0000-4000-8000-0000000000e1";
const R2 = "00000000-0000-4000-8000-0000000000e2";
const U = "00000000-0000-4000-8000-0000000000f1";

// ── F7-shaped builders (synthetic ids only) ──────────────────────────────────────────────────────────────
const pay = (over: Record<string, unknown> = {}) => ({
  payment_id: P1, kind: "deposit", status: "paid", amount_cents: 30000, paid_at: "2026-11-01T00:00:00Z", payment_intent: "pi_test_panel_1",
  eligible: true, state: "known", known: true, checked_at: "2026-11-28T09:00:00Z", captured_cents: 30000, counted_cents: 0,
  in_flight_cents: 0, refundable_cents: 30000, blocked: false, stripe_whole: false, disagrees: false, account_slot: "location",
  livemode: false, credential_fp: "0123456789abcdef", last_attempt_at: "2026-11-28T09:00:01Z", last_attempt_result: "complete",
  refunds: [], requests: [], ...over,
});
const req = (over: Record<string, unknown> = {}) => ({
  id: R1, status: "pending", armed: true, amount_cents: 5000, reason_code: "customer_cancelled", trigger: "panel", requested_by: U,
  requested_at: "2026-11-27T09:00:00Z", armed_at: "2026-11-27T09:00:05Z", releasable_at: "2026-11-28T09:00:05Z", stripe_refund_id: null,
  last_error_code: null, resolved_by: null, resolved_at: null, settled_at: null, arm_account_slot: "location", arm_livemode: false,
  arm_credential_fp: "0123456789abcdef", credential_changed: false, legacy: false, ...over,
});
/**
 * Sets the arm's fingerprint and the "key changed" flag on the request VIEW directly, so a panel test can state the
 * view it renders without building the payment facts behind it. (How the mapper derives `credentialChanged` from the
 * arm's and the payment's credential is proven in tests/catering-refunds-shared.test.ts.)
 */
type ArmView = { armCredentialFp: string | null; credentialChanged: boolean };
function withArm(s: RefundSummary, id: string, f: ArmView): RefundSummary {
  for (const p of s.payments) for (const r of p.requests) if (r.id === id) Object.assign(r, f);
  return s;
}
const ref = (over: Record<string, unknown> = {}) => ({
  refund_id: "re_test_panel_1", amount_cents: 5000, currency: "usd", status: "succeeded", previous_status: null, status_changed_at: null,
  created_at: "2026-11-27T09:00:06Z", request_id: null, names_request: false, kind: "none", attachable_to: null, ...over,
});
function summary(payments: unknown[], o: { total?: number | null; generatedAt?: string; partsReady?: boolean; canRefund?: boolean; canRelease?: boolean } = {}): RefundSummary {
  const raw = {
    quotes: [{ quote_id: Q, location_id: "00000000-0000-4000-8000-0000000000a1", payments, refundable_total_cents: o.total === undefined ? 30000 : o.total }],
    generated_at: o.generatedAt ?? "2026-11-28T10:00:00Z",
    parts_ready: o.partsReady ?? true,
  };
  return refundSummaryFromRpc(raw, { quoteId: Q, canRefund: o.canRefund ?? true, canRelease: o.canRelease ?? false, names: { [U]: "Synthetic Person" } })!;
}

// ── The routes, stubbed by the contract ──────────────────────────────────────────────────────────────────
type Reply = { ok: boolean; status: number; type: string; json: () => Promise<unknown> };
const reply = (status: number, body: unknown): Reply => ({ ok: status >= 200 && status < 300, status, type: "basic", json: async () => body });
type Handler = (url: string, method: string, body: unknown) => Reply | undefined;
function routes(handler: Handler) {
  const log: string[] = [];
  const bodies: Array<{ url: string; body: unknown }> = [];
  const fn = vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? "GET";
    log.push(`${method} ${url}`);
    const body = init?.body ? JSON.parse(init.body) : undefined;
    if (body !== undefined) bodies.push({ url, body });
    return handler(url, method, body) ?? reply(500, { code: "generic" });
  });
  vi.stubGlobal("fetch", fn);
  return { fn, log, bodies };
}
const SUMMARY_URL = `/api/catering/quotes/${Q}/refunds`;

const wrap = (child: unknown, lang: Language = "en") => jsx(TranslationProvider, { initialLanguage: lang, children: child });
function renderPanel(lang: Language = "en", openTrigger: "declined" | "lost" | null = null) {
  return render(wrap(jsx(RefundPanel, { quoteId: Q, openTrigger, onTriggerHandled: () => {}, onChanged: () => {} }), lang));
}
const fill = (s: string, p: Record<string, string>) => s.replace(/\{(\w+)\}/g, (_, k: string) => p[k] ?? `{${k}}`);
const when = (iso: string, lang: Language = "en") => `${formatDateLabel(etCalendarDate(iso), lang)} ${formatTime(iso, lang)}`;
const NO_MONEY = /\$|\d[.,]\d{2}\b/;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("not known = no number, no button", () => {
  it.each(["never_read", "dirty", "paused"] as const)("%s: no currency amount anywhere, no refund form, the right line", async (state) => {
    const s = summary([pay({ state, known: false, refundable_cents: 30000, captured_cents: 30000 })], { total: 30000 });
    routes((url) => (url === SUMMARY_URL ? reply(200, { summary: s }) : undefined));
    const { container } = renderPanel();
    await screen.findByTestId("refund-panel");
    expect(container.textContent ?? "").not.toMatch(NO_MONEY);
    expect(screen.queryByText(EN["catering.refunds.start"]!)).toBeNull();
    expect(screen.queryByTestId("refund-form")).toBeNull();
    expect(screen.getByText(EN["catering.refunds.totals.not_known"]!)).toBeTruthy();
    if (state === "paused") {
      expect(screen.getByText(EN["catering.refunds.payment.paused"]!)).toBeTruthy();
      expect(screen.queryByTestId("refund-check-now")).toBeNull();
    } else {
      expect(screen.getByText(EN["catering.refunds.payment.checking"]!)).toBeTruthy();
      expect(screen.getByTestId("refund-check-now").textContent).toBe(EN["catering.refunds.payment.check_now"]);
    }
  });

  it("one payment known and one dirty: the known one shows its figures, the order has no total and no form", async () => {
    const s = summary([pay(), pay({ payment_id: P2, kind: "balance", state: "dirty", known: false, payment_intent: "pi_test_panel_2" })], { total: 30000 });
    routes((url) => (url === SUMMARY_URL ? reply(200, { summary: s }) : undefined));
    renderPanel();
    const [known, dirty] = await screen.findAllByTestId("refund-payment");
    expect(known!.textContent).toContain(formatCents(30000, "en"));
    expect(dirty!.textContent ?? "").not.toMatch(NO_MONEY);
    expect(screen.queryByTestId("refund-totals")).toBeNull();
    expect(screen.queryByText(EN["catering.refunds.start"]!)).toBeNull();
  });

  it("known but the database gate is shut (parts not ready), or the actor may not refund: no form", async () => {
    for (const o of [{ partsReady: false }, { canRefund: false }]) {
      routes((url) => (url === SUMMARY_URL ? reply(200, { summary: summary([pay()], o) }) : undefined));
      renderPanel();
      await screen.findByTestId("refund-panel");
      expect(screen.queryByText(EN["catering.refunds.start"]!)).toBeNull();
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it("Check Stripe now: POST .../refunds/check with {} and the answer's summary is drawn", async () => {
    const before = summary([pay({ state: "dirty", known: false })], { total: null });
    const after = summary([pay()]);
    const r = routes((url, method) => {
      if (url === SUMMARY_URL && method === "GET") return reply(200, { summary: before });
      if (url === `${SUMMARY_URL}/check` && method === "POST") return reply(200, { checks: [{ paymentId: P1, result: "complete", reason: null, bound: 0 }], summary: after });
      return undefined;
    });
    renderPanel();
    fireEvent.click(await screen.findByTestId("refund-check-now"));
    await screen.findByText(EN["catering.refunds.payment.check_done"]!);
    expect(r.bodies).toEqual([{ url: `${SUMMARY_URL}/check`, body: {} }]);
    expect(screen.getByTestId("refund-totals").textContent).toContain(formatCents(30000, "en"));
  });
});

describe("the lines a payment and a request carry", () => {
  it("blocked, disagreement, a refund not made in the app, and claim warnings with their kind", async () => {
    const s = summary([pay({
      blocked: true, disagrees: true,
      refunds: [ref({ refund_id: "re_test_out", kind: "none" }), ref({ refund_id: "re_test_rel", kind: "released", names_request: true, request_id: R2 }), ref({ refund_id: "re_test_cand", kind: "candidate", names_request: true })],
    })]);
    routes((url) => (url === SUMMARY_URL ? reply(200, { summary: s }) : undefined));
    renderPanel();
    await screen.findByTestId("refund-panel");
    expect(screen.getByText(EN["catering.refunds.payment.blocked"]!)).toBeTruthy();
    expect(screen.getByText(EN["catering.refunds.payment.disagrees"]!)).toBeTruthy();
    expect(EN["catering.refunds.payment.disagrees"]).toBe("Stripe and this payment's status do not match. The amounts above are Stripe's. Tell CC.");
    expect(EN["catering.refunds.payment.blocked"]).toBe("A refund on this payment is not resolved yet. No other refund can be made on it until it is.");
    const rows = screen.getAllByTestId("refund-stripe-refund");
    expect(rows.map((r) => r.getAttribute("data-kind"))).toEqual(["none", "released", "candidate"]);
    expect(rows[0]!.textContent).toContain(EN["catering.refunds.refund.outside"]);
    expect(rows[1]!.textContent).toContain(EN["catering.refunds.refund.warning.released"]);
    expect(rows[2]!.textContent).toContain(EN["catering.refunds.refund.warning.candidate"]);
  });

  it("the unconfirmed text is EXACT (en and es), with the releasable instant", async () => {
    const at = "2026-11-28T09:00:05Z";
    for (const lang of ["en", "es"] as const) {
      routes((url) => (url === SUMMARY_URL ? reply(200, { summary: summary([pay({ blocked: true, requests: [req({ releasable_at: at })] })]) }) : undefined));
      renderPanel(lang);
      const line = await screen.findByTestId("refund-row-unconfirmed");
      const want = lang === "en"
        ? `Stripe has not confirmed this refund. Do not refund it again. We keep checking. If it is still not found after ${when(at, "en")}, a MoO or the owner can resolve it.`
        : fill(ES["catering.refunds.view.unconfirmed"]!, { releasableAt: when(at, "es") });
      expect(line.textContent).toBe(want);
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it("request views: reserved, bound with Stripe's status and who attached it, released by whom, never sent, closed", async () => {
    const s = summary([pay({
      refunds: [ref({ refund_id: "re_test_bound", kind: "bound", status: "requires_action", request_id: R1, names_request: true })],
      requests: [
        req({ id: R1, status: "submitted", stripe_refund_id: "re_test_bound", resolved_by: U, resolved_at: "2026-11-28T08:00:00Z" }),
        req({ id: R2, status: "failed", last_error_code: "released_no_refund", resolved_by: U, resolved_at: "2026-11-28T08:30:00Z" }),
        req({ id: "00000000-0000-4000-8000-0000000000e3", status: "pending", armed: false }),
        req({ id: "00000000-0000-4000-8000-0000000000e4", status: "failed", armed: false, last_error_code: "never_sent" }),
        req({ id: "00000000-0000-4000-8000-0000000000e5", status: "succeeded", stripe_refund_id: "re_test_old" }),
      ],
    })]);
    routes((url) => (url === SUMMARY_URL ? reply(200, { summary: s }) : undefined));
    renderPanel();
    await screen.findByTestId("refund-panel");
    const rows = screen.getAllByTestId("refund-row");
    expect(rows.map((r) => r.getAttribute("data-view"))).toEqual(["bound", "released", "reserved", "never_sent", "closed"]);
    expect(rows[0]!.textContent).toContain(fill(EN["catering.refunds.view.bound"]!, { refund: "re_test_bound", status: EN["catering.refunds.stripe_status.requires_action"]! }));
    expect(rows[0]!.textContent).toContain(fill(EN["catering.refunds.view.attached_by"]!, { name: "Synthetic Person", date: when("2026-11-28T08:00:00Z") }));
    expect(rows[1]!.textContent).toContain(fill(EN["catering.refunds.view.released"]!, { name: "Synthetic Person", date: when("2026-11-28T08:30:00Z") }));
    expect(rows[2]!.textContent).toContain(EN["catering.refunds.view.reserved"]);
    expect(rows[3]!.textContent).toContain(EN["catering.refunds.view.never_sent"]);
    expect(rows[4]!.textContent).toContain(EN["catering.refunds.view.closed"]);
  });
});

describe("the refund form and one press", () => {
  async function openConfirm() {
    fireEvent.click(await screen.findByText(EN["catering.refunds.start"]!));
    fireEvent.click(await screen.findByText(EN["catering.refunds.review"]!));
    return screen.findByText(fill(EN["catering.refunds.confirm_button"]!, { amount: formatCents(30000, "en") }));
  }

  it("Full sends the confirmed number AND the refundable total it showed; a mixed press tells the truth per row", async () => {
    const rows = [
      { requestId: R1, paymentId: P1, amountCents: 10000, outcome: "created", posted: true, cause: null, stripeRefundId: "re_test_made", accountSlot: "location", httpStatus: 200, rowState: null, alreadyBound: false },
      { requestId: R2, paymentId: P2, amountCents: 8000, outcome: "unconfirmed", posted: true, cause: null, stripeRefundId: null, accountSlot: "location", httpStatus: 500, rowState: null, alreadyBound: false },
      { requestId: "00000000-0000-4000-8000-0000000000e3", paymentId: P2, amountCents: 7000, outcome: "never_sent", posted: false, cause: "stopped", stripeRefundId: null, accountSlot: null, httpStatus: null, rowState: null, alreadyBound: false },
      { requestId: "00000000-0000-4000-8000-0000000000e4", paymentId: P2, amountCents: 5000, outcome: "armed_unsent", posted: false, cause: "credential_mismatch", stripeRefundId: null, accountSlot: "location", httpStatus: null, rowState: null, alreadyBound: false },
    ];
    const r = routes((url, method) => {
      if (url === SUMMARY_URL && method === "GET") return reply(200, { summary: summary([pay()]) });
      if (url === SUMMARY_URL && method === "POST") return reply(200, { result: { kind: "pressed", rows }, summary: summary([pay({ state: "dirty", known: false })], { total: null }) });
      return undefined;
    });
    renderPanel();
    fireEvent.click(await openConfirm());
    await screen.findByTestId("refund-press");
    expect(r.bodies[0]!.body).toMatchObject({ amountCents: 30000, seenRefundableCents: 30000, reasonCode: "customer_cancelled", trigger: "panel" });
    const out = screen.getAllByTestId("refund-press-row");
    expect(out.map((x) => x.getAttribute("data-outcome"))).toEqual(["created", "unconfirmed", "never_sent", "armed_unsent"]);
    expect(out[0]!.textContent).toBe(fill(EN["catering.refunds.outcome.created"]!, { amount: formatCents(10000, "en"), refund: "re_test_made" }));
    expect(out[1]!.textContent).toBe(fill(EN["catering.refunds.outcome.unconfirmed"]!, { amount: formatCents(8000, "en") }));
    expect(out[1]!.textContent).toContain("Do not refund it again");
    expect(out[2]!.textContent).toBe(fill(EN["catering.refunds.outcome.never_sent"]!, { amount: formatCents(7000, "en"), cause: EN["catering.refunds.cause.stopped"]! }));
    expect(out[3]!.textContent).toBe(fill(EN["catering.refunds.outcome.armed_unsent"]!, { amount: formatCents(5000, "en"), cause: EN["catering.refunds.cause.credential_mismatch"]! }));
    // Only the created row is in the confirm colour; nothing else reads as done.
    expect(out.filter((x) => x.className.includes("text-co-confirm-text"))).toHaveLength(1);
  });

  it("[S11] a 409 stripe_unchecked shows the EXACT text (en and es) and re-draws from the summary in the error body", async () => {
    for (const lang of ["en", "es"] as const) {
      const after = summary([pay({ state: "dirty", known: false })], { total: null });
      routes((url, method) => {
        if (url === SUMMARY_URL && method === "GET") return reply(200, { summary: summary([pay()]) });
        if (url === SUMMARY_URL && method === "POST") return reply(409, { error: "stripe_unchecked", code: "stripe_unchecked", paymentId: P1, summary: after });
        return undefined;
      });
      renderPanel(lang);
      const dict = lang === "en" ? EN : ES;
      fireEvent.click(await screen.findByText(dict["catering.refunds.start"]!));
      fireEvent.click(await screen.findByText(dict["catering.refunds.review"]!));
      fireEvent.click(await screen.findByText(fill(dict["catering.refunds.confirm_button"]!, { amount: formatCents(30000, lang) })));
      const err = await screen.findByTestId("refund-error");
      expect(err.textContent).toBe(lang === "en"
        ? "This copy of your press did not send a refund. Check the list below before you try again."
        : "Esta copia de tu toque no envió un reembolso. Revisa la lista de abajo antes de intentarlo otra vez.");
      expect(screen.getByText(dict["catering.refunds.payment.checking"]!)).toBeTruthy();
      expect(screen.queryByTestId("refund-confirm")).toBeNull();
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it("a 409 figures_changed re-draws the new total; the next confirm sends the NEW seen total", async () => {
    let posts = 0;
    const r = routes((url, method) => {
      if (url === SUMMARY_URL && method === "GET") return reply(200, { summary: summary([pay()]) });
      if (url === SUMMARY_URL && method === "POST") {
        posts += 1;
        return posts === 1
          ? reply(409, { code: "figures_changed", refundableCents: 20000, summary: summary([pay({ refundable_cents: 20000, counted_cents: 10000 })], { total: 20000 }) })
          : reply(200, { result: { kind: "replay", requests: [] }, summary: null });
      }
      return undefined;
    });
    renderPanel();
    fireEvent.click(await openConfirm());
    expect((await screen.findByTestId("refund-error")).textContent).toBe(EN["catering.refunds.error.figures_changed"]);
    // Back on the form (not the confirm), re-drawn at the new total.
    expect(screen.queryByTestId("refund-confirm")).toBeNull();
    expect(screen.getByTestId("refund-form").textContent).toContain(fill(EN["catering.refunds.choice.full"]!, { amount: formatCents(20000, "en") }));
    fireEvent.click(await screen.findByText(EN["catering.refunds.review"]!));
    fireEvent.click(await screen.findByText(fill(EN["catering.refunds.confirm_button"]!, { amount: formatCents(20000, "en") })));
    await screen.findByText(EN["catering.refunds.press.replay"]!);
    expect(r.bodies[1]!.body).toMatchObject({ amountCents: 20000, seenRefundableCents: 20000 });
    expect((r.bodies[1]!.body as { clientToken: string }).clientToken).not.toBe((r.bodies[0]!.body as { clientToken: string }).clientToken);
  });

  it("the password: NO request between the unlock and the confirm it was typed for", async () => {
    let posts = 0;
    const r = routes((url, method) => {
      if (url === SUMMARY_URL && method === "GET") return reply(200, { summary: summary([pay()]) });
      if (url === SUMMARY_URL && method === "POST") {
        posts += 1;
        return posts === 1 ? reply(403, { code: "step_up_required" }) : reply(200, { result: { kind: "pressed", rows: [] }, summary: summary([pay()]) });
      }
      if (url === "/api/auth/step-up" && method === "POST") return reply(200, { ok: true });
      return undefined;
    });
    renderPanel();
    fireEvent.click(await openConfirm());
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText(EN["auth.step_up.password_label"]!), { target: { value: "synthetic-password" } });
    fireEvent.click(within(dialog).getByText(EN["auth.step_up.confirm"]!));
    await screen.findByTestId("refund-press");
    expect(r.log).toEqual([`GET ${SUMMARY_URL}`, `POST ${SUMMARY_URL}`, "POST /api/auth/step-up", `POST ${SUMMARY_URL}`]);
  });
});

describe("resolve an unconfirmed refund (release roles)", () => {
  const unconfirmed = unconfirmedWith;

  it("names the account and the mode and the fingerprint; nothing is pre-selected; 'could not tell' sends nothing", async () => {
    const r = routes((url) => (url === SUMMARY_URL ? reply(200, { summary: unconfirmed() }) : undefined));
    renderPanel();
    const box = await screen.findByTestId("refund-resolve");
    expect(within(box).getByTestId("refund-resolve-where").textContent).toBe(
      "Open payment pi_test_panel_1 in Stripe. It is in this shop's own Stripe account, in test mode. If you cannot open it there, you are in the wrong account: stop.");
    expect(box.textContent).toContain(fill(EN["catering.refunds.resolve.fingerprint"]!, { fp: "0123456789abcdef" }));
    expect(box.textContent).toContain(`catering-refund:${R1}`);
    const radios = within(box).getAllByRole("radio") as HTMLInputElement[];
    expect(radios).toHaveLength(REFUND_FINDINGS.length);
    expect(radios.some((x) => x.checked)).toBe(false);
    const calls = r.log.length;
    fireEvent.click(within(box).getByLabelText(EN["catering.refunds.resolve.finding.unclear"]!));
    expect(within(box).getByTestId("refund-resolve-unclear").textContent).toBe("Do not release. Tell CC.");
    expect(within(box).queryByRole("button")).toBeNull();
    expect(r.log.length).toBe(calls);
  });

  it("the shared account in live mode is named as such", async () => {
    routes((url) => (url === SUMMARY_URL ? reply(200, { summary: unconfirmed({ arm_account_slot: "default", arm_livemode: true }) }) : undefined));
    renderPanel();
    expect((await screen.findByTestId("refund-resolve-where")).textContent).toContain("It is in the shared Stripe account, in live mode.");
  });

  it("'it succeeded': attach lists ONLY the refunds attachable to this request; the pick is sent", async () => {
    const s = unconfirmed({}, {
      refunds: [
        ref({ refund_id: "re_test_mine", kind: "candidate", names_request: true, request_id: R1, attachable_to: R1 }),
        ref({ refund_id: "re_test_outside", kind: "none" }),
        ref({ refund_id: "re_test_other", kind: "candidate", names_request: true, attachable_to: R2 }),
      ],
    });
    const r = routes((url, method) => {
      if (url === SUMMARY_URL && method === "GET") return reply(200, { summary: s });
      if (url === `${SUMMARY_URL}/${R1}/attach` && method === "POST") return reply(200, { result: { result: "attached" }, summary: s });
      return undefined;
    });
    renderPanel();
    const box = await screen.findByTestId("refund-resolve");
    fireEvent.click(within(box).getByLabelText(EN["catering.refunds.resolve.finding.request_succeeded"]!));
    const attach = within(box).getByTestId("refund-attach");
    const radios = within(attach).getAllByRole("radio") as HTMLInputElement[];
    expect(radios).toHaveLength(1);
    expect(radios[0]!.checked).toBe(false);
    expect(attach.textContent).toContain("re_test_mine");
    expect(attach.textContent).not.toContain("re_test_other");
    const button = within(attach).getByText(EN["catering.refunds.resolve.attach_button"]!) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(radios[0]!);
    fireEvent.click(button);
    await screen.findByText(EN["catering.refunds.resolve.done.attached"]!);
    expect(r.bodies).toEqual([{ url: `${SUMMARY_URL}/${R1}/attach`, body: { refundId: "re_test_mine", note: null } }]);
  });

  it("'it succeeded' with nothing to attach: do not release, press Check Stripe, tell CC", async () => {
    routes((url) => (url === SUMMARY_URL ? reply(200, { summary: unconfirmed() }) : undefined));
    renderPanel();
    const box = await screen.findByTestId("refund-resolve");
    fireEvent.click(within(box).getByLabelText(EN["catering.refunds.resolve.finding.request_succeeded"]!));
    expect(within(box).getByTestId("refund-attach-none").textContent).toContain("Do not release. Press Check Stripe, then tell CC.");
  });

  it("release is hidden before releasableAt", async () => {
    routes((url) => (url === SUMMARY_URL ? reply(200, { summary: unconfirmed({ releasable_at: "2026-11-28T12:00:00Z" }) }) : undefined));
    renderPanel();
    const box = await screen.findByTestId("refund-resolve");
    fireEvent.click(within(box).getByLabelText(EN["catering.refunds.resolve.finding.no_request"]!));
    expect(within(box).getByTestId("refund-release-wait")).toBeTruthy();
    expect(within(box).queryByTestId("refund-release")).toBeNull();
    expect(within(box).queryByText(EN["catering.refunds.resolve.release_button"]!)).toBeNull();
  });

  it("after releasableAt: account and mode are picked (nothing pre-selected) and sent with the finding", async () => {
    const r = routes((url, method) => {
      if (url === SUMMARY_URL && method === "GET") return reply(200, { summary: unconfirmed() });
      if (url === `${SUMMARY_URL}/${R1}/release` && method === "POST") return reply(200, { result: { result: "released" }, summary: unconfirmed() });
      return undefined;
    });
    renderPanel();
    const box = await screen.findByTestId("refund-resolve");
    fireEvent.click(within(box).getByLabelText(EN["catering.refunds.resolve.finding.request_failed"]!));
    const rel = within(box).getByTestId("refund-release");
    const radios = within(rel).getAllByRole("radio") as HTMLInputElement[];
    expect(radios).toHaveLength(REFUND_ACCOUNT_SLOTS.length + 2);
    expect(radios.some((x) => x.checked)).toBe(false);
    const button = within(rel).getByText(EN["catering.refunds.resolve.release_button"]!) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(within(rel).getByLabelText(EN["catering.refunds.resolve.account_option.location"]!));
    expect(button.disabled).toBe(true);
    fireEvent.click(within(rel).getByLabelText(EN["catering.refunds.resolve.mode_option.test"]!));
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    await screen.findByText(EN["catering.refunds.resolve.done.released"]!);
    expect(r.bodies).toEqual([{ url: `${SUMMARY_URL}/${R1}/release`, body: { finding: "request_failed", accountSlot: "location", livemode: false, note: null } }]);
  });

  it("a legacy request (no fingerprint): the tell-CC line and no form", async () => {
    routes((url) => (url === SUMMARY_URL ? reply(200, { summary: unconfirmed({ legacy: true, arm_account_slot: null, arm_livemode: null }) }) : undefined));
    renderPanel();
    expect((await screen.findByTestId("refund-resolve-legacy")).textContent).toBe(
      "The Stripe key for this shop changed since this refund was sent. It cannot be resolved here. Tell CC.");
    expect(screen.queryByTestId("refund-resolve")).toBeNull();
    expect(screen.queryAllByRole("radio")).toHaveLength(0);
  });

  it("a credential_changed answer: the tell-CC line replaces the form [T5]", async () => {
    routes((url, method) => {
      if (url === SUMMARY_URL && method === "GET") return reply(200, { summary: unconfirmed() });
      if (url === `${SUMMARY_URL}/${R1}/release`) return reply(409, { code: "credential_changed" });
      return undefined;
    });
    renderPanel();
    const box = await screen.findByTestId("refund-resolve");
    fireEvent.click(within(box).getByLabelText(EN["catering.refunds.resolve.finding.no_request"]!));
    fireEvent.click(within(box).getByLabelText(EN["catering.refunds.resolve.account_option.location"]!));
    fireEvent.click(within(box).getByLabelText(EN["catering.refunds.resolve.mode_option.test"]!));
    fireEvent.click(within(box).getByText(EN["catering.refunds.resolve.release_button"]!));
    await screen.findByTestId("refund-resolve-legacy");
    expect(screen.queryByTestId("refund-resolve")).toBeNull();
    expect(screen.getByTestId("refund-error").getAttribute("data-code")).toBe("credential_changed");
  });

  it("not a release role: no resolve section at all", async () => {
    routes((url) => (url === SUMMARY_URL ? reply(200, { summary: unconfirmed({}, {}, { canRelease: false }) }) : undefined));
    renderPanel();
    await screen.findByTestId("refund-row-unconfirmed");
    expect(screen.queryByTestId("refund-resolve")).toBeNull();
  });

  it("while a release waits for the password nothing else is requested (Check Stripe is held), and the unlock goes straight to the release", async () => {
    // P1 has the unconfirmed request; P2 is dirty, so a "Check Stripe now" button is on the page.
    const s = withArm(
      summary([pay({ blocked: true, requests: [req()] }), pay({ payment_id: P2, kind: "balance", state: "dirty", known: false, payment_intent: "pi_test_panel_2" })], { canRelease: true, total: null }),
      R1, { armCredentialFp: "0123456789abcdef", credentialChanged: false });
    let releases = 0;
    const r = routes((url, method) => {
      if (url === SUMMARY_URL && method === "GET") return reply(200, { summary: s });
      if (url === `${SUMMARY_URL}/${R1}/release` && method === "POST") {
        releases += 1;
        return releases === 1 ? reply(403, { code: "step_up_stale" }) : reply(200, { result: { result: "released" }, summary: s });
      }
      if (url === "/api/auth/step-up" && method === "POST") return reply(200, { ok: true });
      if (url === `${SUMMARY_URL}/check`) return reply(200, { checks: [], summary: s });
      return undefined;
    });
    renderPanel();
    const box = await screen.findByTestId("refund-resolve");
    fireEvent.click(within(box).getByLabelText(EN["catering.refunds.resolve.finding.no_request"]!));
    fireEvent.click(within(box).getByLabelText(EN["catering.refunds.resolve.account_option.location"]!));
    fireEvent.click(within(box).getByLabelText(EN["catering.refunds.resolve.mode_option.test"]!));
    fireEvent.click(within(box).getByText(EN["catering.refunds.resolve.release_button"]!));
    const dialog = await screen.findByRole("dialog");
    const check = screen.getByTestId("refund-check-now") as HTMLButtonElement;
    expect(check.disabled).toBe(true);
    fireEvent.click(check);
    expect(r.log.filter((x) => x.endsWith("/check"))).toHaveLength(0);
    fireEvent.change(within(dialog).getByLabelText(EN["auth.step_up.password_label"]!), { target: { value: "synthetic-password" } });
    fireEvent.click(within(dialog).getByText(EN["auth.step_up.confirm"]!));
    await screen.findByText(EN["catering.refunds.resolve.done.released"]!);
    const i = r.log.indexOf("POST /api/auth/step-up");
    expect(r.log.slice(i)).toEqual(["POST /api/auth/step-up", `POST ${SUMMARY_URL}/${R1}/release`]);
    expect(r.log.filter((x) => x.endsWith("/check"))).toHaveLength(0);
  });
});

describe("loading", () => {
  it("a failed read shows the unavailable state with Try again, and Try again reloads", async () => {
    let gets = 0;
    routes((url) => {
      if (url !== SUMMARY_URL) return undefined;
      gets += 1;
      return gets === 1 ? reply(500, { code: "generic" }) : reply(200, { summary: summary([pay()]) });
    });
    renderPanel();
    expect(await screen.findByText(EN["catering.refunds.unavailable"]!)).toBeTruthy();
    fireEvent.click(screen.getByText(EN["catering.refunds.try_again"]!));
    expect(await screen.findByTestId("refund-totals")).toBeTruthy();
    expect(gets).toBe(2);
  });
});

// ── The v2 fix round (post-build panel findings); each test names the finding it answers ─────────────────
describe("v2 fix round", () => {
  const pressRow = (o: Record<string, unknown>) => ({
    requestId: R1, paymentId: P1, amountCents: 10000, outcome: "created", posted: true, cause: null, stripeRefundId: "re_test_made",
    accountSlot: "location", httpStatus: 200, rowState: null, alreadyBound: false, refundStatus: "succeeded", ...o,
  });
  async function confirmFull() {
    fireEvent.click(await screen.findByText(EN["catering.refunds.start"]!));
    fireEvent.click(await screen.findByText(EN["catering.refunds.review"]!));
    fireEvent.click(await screen.findByText(fill(EN["catering.refunds.confirm_button"]!, { amount: formatCents(30000, "en") })));
  }
  async function pressWith(rows: unknown[]) {
    routes((url, method) => {
      if (url === SUMMARY_URL && method === "GET") return reply(200, { summary: summary([pay()]) });
      if (url === SUMMARY_URL && method === "POST") return reply(200, { result: { kind: "pressed", rows }, summary: summary([pay({ state: "dirty", known: false })], { total: null }) });
      return undefined;
    });
    renderPanel();
    await confirmFull();
    await screen.findByTestId("refund-press");
    return screen.getAllByTestId("refund-press-row");
  }
  const twoDirty = () => summary([
    pay({ state: "dirty", known: false, last_attempt_result: null }),
    pay({ payment_id: P2, kind: "balance", state: "dirty", known: false, payment_intent: "pi_test_panel_2", last_attempt_result: null }),
  ], { total: null });
  async function checkAnswered(checks: unknown[]) {
    const s = twoDirty();
    routes((url, method) => {
      if (url === SUMMARY_URL && method === "GET") return reply(200, { summary: s });
      if (url === `${SUMMARY_URL}/check` && method === "POST") return reply(200, { checks, summary: s });
      return undefined;
    });
    renderPanel();
    fireEvent.click((await screen.findAllByTestId("refund-check-now"))[0]!);
  }

  it("Fable P2-2 / Astra P2-5: a 200 whose every check is record_failed is a WARNING, never 'Stripe was checked'", async () => {
    await checkAnswered([
      { paymentId: P1, result: "record_failed", reason: "begin_failed", bound: 0, held: [] },
      { paymentId: P2, result: "record_failed", reason: "begin_failed", bound: 0, held: [] },
    ]);
    const warn = await screen.findByTestId("refund-check-incomplete");
    expect(warn.textContent).toBe(fill(EN["catering.refunds.payment.check_incomplete"]!, { done: "0", total: "2", failed: "2", bound: "0" }));
    expect(EN["catering.refunds.payment.check_incomplete"]).toBe(
      "Check Stripe: {done} of {total} payments read, {failed} not finished. Refunds confirmed linked to their requests: {bound}. A read that did not finish may still have linked one. Nothing was sent to Stripe. Try again in a few minutes; if it stays, tell CC.");
    expect(screen.queryByText(EN["catering.refunds.payment.check_done"]!)).toBeNull();
  });

  it("Fable P2-2 / Astra P2-5: a mixed check names how many did not finish and does not claim success", async () => {
    await checkAnswered([
      { paymentId: P1, result: "complete", reason: null, bound: 0, held: [] },
      { paymentId: P2, result: "not_complete", reason: "owner_conflict", bound: 0, held: [] },
    ]);
    expect((await screen.findByTestId("refund-check-incomplete")).textContent).toBe(
      fill(EN["catering.refunds.payment.check_incomplete"]!, { done: "1", total: "2", failed: "1", bound: "0" }));
    expect(screen.queryByText(EN["catering.refunds.payment.check_done"]!)).toBeNull();
  });

  it("round 2 W1: a begin_failed check BEFORE any stamp shows its own reason beside its payment, not only a count (en and es)", async () => {
    for (const lang of ["en", "es"] as const) {
      // twoDirty(): last_attempt_result null on both = nothing persisted yet; P2's read could not even begin.
      const s = twoDirty();
      routes((url, method) => {
        if (url === SUMMARY_URL && method === "GET") return reply(200, { summary: s });
        if (url === `${SUMMARY_URL}/check` && method === "POST") return reply(200, {
          checks: [
            { paymentId: P1, result: "complete", reason: null, bound: 0, held: [] },
            { paymentId: P2, result: "record_failed", reason: "begin_failed", bound: 0, held: [] },
          ],
          summary: s,
        });
        return undefined;
      });
      renderPanel(lang);
      fireEvent.click((await screen.findAllByTestId("refund-check-now"))[0]!);
      const dict = lang === "en" ? EN : ES;
      const lines = await screen.findAllByTestId("refund-check-reason");
      expect(lines).toHaveLength(1);
      expect(lines[0]!.getAttribute("data-code")).toBe("begin_failed");
      expect(lines[0]!.textContent).toBe(fill(dict["catering.refunds.payment.check_reason"]!, { code: "begin_failed" }));
      // Beside ITS payment (the second card), not the first.
      const cards = screen.getAllByTestId("refund-payment");
      expect(cards[1]!.contains(lines[0]!)).toBe(true);
      expect(cards[0]!.querySelector('[data-testid="refund-check-reason"]')).toBeNull();
      // Nothing persisted: the secondary last-attempt line is absent, so the reason above is the only one.
      expect(screen.queryByTestId("refund-last-check")).toBeNull();
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it("round 2 W1: a KNOWN payment whose read could not begin (it writes nothing) keeps its figures AND gets this check's reason", async () => {
    // One press reads every payment of the order: P2 (dirty) offers the button; P1 is known and its read fails to begin.
    const s = summary([
      pay(),
      pay({ payment_id: P2, kind: "balance", state: "dirty", known: false, payment_intent: "pi_test_panel_2", last_attempt_result: null }),
    ], { total: null });
    routes((url, method) => {
      if (url === SUMMARY_URL && method === "GET") return reply(200, { summary: s });
      if (url === `${SUMMARY_URL}/check` && method === "POST") return reply(200, {
        checks: [
          { paymentId: P1, result: "record_failed", reason: "begin_failed", bound: 0, held: [] },
          { paymentId: P2, result: "complete", reason: null, bound: 0, held: [] },
        ],
        summary: s,
      });
      return undefined;
    });
    renderPanel();
    fireEvent.click(await screen.findByTestId("refund-check-now"));
    const line = await screen.findByTestId("refund-check-reason");
    expect(line.getAttribute("data-code")).toBe("begin_failed");
    const cards = screen.getAllByTestId("refund-payment");
    expect(cards[0]!.getAttribute("data-state")).toBe("known");
    expect(cards[0]!.contains(line)).toBe(true);
    expect(cards[0]!.textContent).toContain(EN["catering.refunds.figure.refundable"]!);
  });

  it("round 2 W3: a mixed check that LINKED a refund reports read / not finished / linked, and never says 'Nothing was changed' (en and es)", async () => {
    for (const lang of ["en", "es"] as const) {
      const s = twoDirty();
      routes((url, method) => {
        if (url === SUMMARY_URL && method === "GET") return reply(200, { summary: s });
        if (url === `${SUMMARY_URL}/check` && method === "POST") return reply(200, {
          checks: [
            { paymentId: P1, result: "complete", reason: null, bound: 1, held: [] },
            { paymentId: P2, result: "not_complete", reason: "list_failed", bound: 0, held: [] },
          ],
          summary: s,
        });
        return undefined;
      });
      renderPanel(lang);
      fireEvent.click((await screen.findAllByTestId("refund-check-now"))[0]!);
      const dict = lang === "en" ? EN : ES;
      const warn = await screen.findByTestId("refund-check-incomplete");
      expect(warn.textContent).toBe(fill(dict["catering.refunds.payment.check_incomplete"]!, { done: "1", total: "2", failed: "1", bound: "1" }));
      expect(warn.textContent).not.toContain(lang === "en" ? "Nothing was changed" : "No se cambió nada");
      expect(warn.textContent).toContain(lang === "en" ? "Nothing was sent to Stripe." : "No se envió nada a Stripe.");
      expect((await screen.findByTestId("refund-check-reason")).getAttribute("data-code")).toBe("list_failed");
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it("round 2 W3: no refund ACTION message claims 'Nothing was changed' (a read can run before any refusal); the GET-load message may", () => {
    for (const [dict, phrase] of [[EN, "Nothing was changed"], [ES, "No se cambió nada"]] as const) {
      const claimers = Object.keys(dict).filter((k) => k.startsWith("catering.refunds.") && dict[k]!.includes(phrase));
      expect(claimers).toEqual(["catering.refunds.unavailable"]);
    }
  });

  it("Fable P2-2 / Astra P2-5: a check that held a candidate (the key changed) says so and tells CC", async () => {
    await checkAnswered([
      { paymentId: P1, result: "complete", reason: null, bound: 0, held: [{ requestId: R1, refundId: "re_test_held", reason: "credential_changed" }] },
      { paymentId: P2, result: "complete", reason: null, bound: 0, held: [] },
    ]);
    expect((await screen.findByTestId("refund-check-held")).textContent).toBe(
      "Stripe has a refund that matches a request here, but this shop's Stripe key changed since it was sent. It cannot be linked here. Tell CC.");
    expect(screen.queryByTestId("refund-check-incomplete")).toBeNull();
  });

  it("Fable P2-2: a payment whose last read did not finish shows the reason CODE verbatim, and no amount (en and es)", async () => {
    for (const lang of ["en", "es"] as const) {
      const s = summary([pay({ state: "dirty", known: false, last_attempt_result: "owner_conflict" })], { total: null });
      routes((url) => (url === SUMMARY_URL ? reply(200, { summary: s }) : undefined));
      const { container } = renderPanel(lang);
      const line = await screen.findByTestId("refund-last-check");
      const dict = lang === "en" ? EN : ES;
      expect(line.textContent).toBe(fill(dict["catering.refunds.payment.last_check_failed"]!, { code: "owner_conflict" }));
      expect(line.textContent).toContain("owner_conflict");
      expect(container.textContent ?? "").not.toMatch(NO_MONEY);
      cleanup();
      vi.unstubAllGlobals();
    }
    // A finished read (or none yet) adds no line.
    routes((url) => (url === SUMMARY_URL ? reply(200, { summary: summary([pay({ state: "dirty", known: false, last_attempt_result: "complete" })], { total: null }) }) : undefined));
    renderPanel();
    await screen.findByTestId("refund-check-now");
    expect(screen.queryByTestId("refund-last-check")).toBeNull();
  });

  it("Astra P2-4: a failed refresh after a press withdraws every figure and the form; Reload (a GET) restores them", async () => {
    let gets = 0;
    const r = routes((url, method) => {
      if (url === SUMMARY_URL && method === "GET") {
        gets += 1;
        return gets === 2 ? reply(500, { code: "generic" }) : reply(200, { summary: summary([pay()]) });
      }
      if (url === SUMMARY_URL && method === "POST") return reply(200, { result: { kind: "pressed", rows: [pressRow({})] }, summary: null });
      return undefined;
    });
    renderPanel();
    await confirmFull();
    const gone = await screen.findByTestId("refund-panel-withdrawn");
    expect(gone.textContent).toContain("The figures could not be refreshed after that action. Reload the page before you do anything else.");
    expect(screen.queryByTestId("refund-totals")).toBeNull();
    expect(screen.queryAllByTestId("refund-payment")).toHaveLength(0);
    expect(screen.queryByTestId("refund-form")).toBeNull();
    expect(screen.queryByText(EN["catering.refunds.start"]!)).toBeNull();
    // What the press did stays (it is the answer to the action, not a figure from before it); nothing else has an amount.
    const panel = screen.getByTestId("refund-panel").textContent ?? "";
    const pressText = screen.getByTestId("refund-press").textContent ?? "";
    expect(panel.replace(pressText, "")).not.toMatch(NO_MONEY);
    const before = r.bodies.length;
    fireEvent.click(screen.getByTestId("refund-reload"));
    expect(await screen.findByTestId("refund-totals")).toBeTruthy();
    expect(screen.queryByTestId("refund-panel-withdrawn")).toBeNull();
    expect(r.log.at(-1)).toBe(`GET ${SUMMARY_URL}`);
    expect(r.bodies.length).toBe(before);
    expect(gets).toBe(3);
  });

  it("Astra P2-4: a check answered with no summary and a failed reload withdraws the OTHER payment's known figures too", async () => {
    const s = summary([pay(), pay({ payment_id: P2, kind: "balance", state: "dirty", known: false, payment_intent: "pi_test_panel_2" })], { total: null });
    let gets = 0;
    routes((url, method) => {
      if (url === SUMMARY_URL && method === "GET") return ++gets === 1 ? reply(200, { summary: s }) : reply(503, { code: "refunds_unavailable" });
      if (url === `${SUMMARY_URL}/check` && method === "POST") return reply(200, { checks: [{ paymentId: P2, result: "complete", reason: null, bound: 0, held: [] }], summary: null });
      return undefined;
    });
    const { container } = renderPanel();
    expect((await screen.findAllByTestId("refund-payment"))[0]!.textContent).toContain(formatCents(30000, "en"));
    fireEvent.click(screen.getByTestId("refund-check-now"));
    await screen.findByTestId("refund-panel-withdrawn");
    expect(screen.queryAllByTestId("refund-payment")).toHaveLength(0);
    expect(container.textContent ?? "").not.toMatch(NO_MONEY);
  });

  it("round 3 X1: no summary + a failed reload + a begin_failed check: the warning names that payment and its own reason (en and es)", async () => {
    for (const lang of ["en", "es"] as const) {
      const s = twoDirty();
      let gets = 0;
      routes((url, method) => {
        if (url === SUMMARY_URL && method === "GET") return ++gets === 1 ? reply(200, { summary: s }) : reply(503, { code: "refunds_unavailable" });
        if (url === `${SUMMARY_URL}/check` && method === "POST") return reply(200, {
          checks: [
            { paymentId: P1, result: "complete", reason: null, bound: 0, held: [] },
            { paymentId: P2, result: "record_failed", reason: "begin_failed", bound: 0, held: [] },
          ],
          summary: null,
        });
        return undefined;
      });
      const { container } = renderPanel(lang);
      fireEvent.click((await screen.findAllByTestId("refund-check-now"))[0]!);
      await screen.findByTestId("refund-panel-withdrawn");
      const dict = lang === "en" ? EN : ES;
      // The cards (the only other place the reason renders) are hidden.
      expect(screen.queryAllByTestId("refund-payment")).toHaveLength(0);
      expect(screen.getByTestId("refund-check-incomplete").textContent).toBe(
        fill(dict["catering.refunds.payment.check_incomplete"]!, { done: "1", total: "2", failed: "1", bound: "0" }));
      const rows = within(screen.getByTestId("refund-check-reasons")).getAllByTestId("refund-check-reason-row");
      expect(rows).toHaveLength(1);
      expect(rows[0]!.getAttribute("data-payment")).toBe(P2);
      expect(rows[0]!.getAttribute("data-code")).toBe("begin_failed");
      expect(rows[0]!.textContent).toBe(fill(dict["catering.refunds.payment.check_reason_for"]!, {
        payment: dict["catering.refunds.payment.kind.balance"]!, code: "begin_failed",
      }));
      expect(container.textContent ?? "").not.toMatch(NO_MONEY);
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it("round 3 X1: two payments of one kind are told apart by id; a payment the summary does not know is named by its id", async () => {
    const P3 = "00000000-0000-4000-8000-0000000000c3";
    const s = summary([
      pay({ state: "dirty", known: false, last_attempt_result: null }),
      pay({ payment_id: P2, state: "dirty", known: false, payment_intent: "pi_test_panel_2", last_attempt_result: null }),
    ], { total: null });
    let gets = 0;
    routes((url, method) => {
      if (url === SUMMARY_URL && method === "GET") return ++gets === 1 ? reply(200, { summary: s }) : reply(503, { code: "refunds_unavailable" });
      if (url === `${SUMMARY_URL}/check` && method === "POST") return reply(200, {
        checks: [
          { paymentId: P1, result: "not_complete", reason: "list_failed", bound: 0, held: [] },
          { paymentId: P3, result: "record_failed", reason: "begin_failed", bound: 0, held: [] },
        ],
        summary: null,
      });
      return undefined;
    });
    renderPanel();
    fireEvent.click((await screen.findAllByTestId("refund-check-now"))[0]!);
    await screen.findByTestId("refund-panel-withdrawn");
    const rows = screen.getAllByTestId("refund-check-reason-row");
    expect(rows.map((r) => r.textContent)).toEqual([
      fill(EN["catering.refunds.payment.check_reason_for"]!, { payment: `${EN["catering.refunds.payment.kind.deposit"]!} ${P1}`, code: "list_failed" }),
      fill(EN["catering.refunds.payment.check_reason_for"]!, { payment: P3, code: "begin_failed" }),
    ]);
  });

  it("round 3 X1: with a current summary the reasons stay on the cards and the warning adds no list", async () => {
    await checkAnswered([
      { paymentId: P1, result: "complete", reason: null, bound: 0, held: [] },
      { paymentId: P2, result: "record_failed", reason: "begin_failed", bound: 0, held: [] },
    ]);
    await screen.findByTestId("refund-check-reason");
    expect(screen.queryByTestId("refund-check-reasons")).toBeNull();
  });

  it("round 3 X2: a lost recording reply (bound may have committed, answered 0) reads as CONFIRMED links, never 'none linked' (en and es)", async () => {
    for (const lang of ["en", "es"] as const) {
      const s = twoDirty();
      routes((url, method) => {
        if (url === SUMMARY_URL && method === "GET") return reply(200, { summary: s });
        if (url === `${SUMMARY_URL}/check` && method === "POST") return reply(200, {
          // P1: F6 may have committed the link and lost its reply -> record_failed with an empty bound; P2 linked nothing.
          checks: [
            { paymentId: P1, result: "record_failed", reason: "record_failed", bound: 0, held: [] },
            { paymentId: P2, result: "complete", reason: null, bound: 0, held: [] },
          ],
          summary: s,
        });
        return undefined;
      });
      renderPanel(lang);
      fireEvent.click((await screen.findAllByTestId("refund-check-now"))[0]!);
      const text = (await screen.findByTestId("refund-check-incomplete")).textContent ?? "";
      if (lang === "en") {
        expect(text).toBe("Check Stripe: 1 of 2 payments read, 1 not finished. Refunds confirmed linked to their requests: 0. A read that did not finish may still have linked one. Nothing was sent to Stripe. Try again in a few minutes; if it stays, tell CC.");
        expect(text).not.toMatch(/\b0 refunds linked\b/);
        expect(text).not.toMatch(/no refunds? (were )?linked|none linked/i);
      } else {
        expect(text).toBe("Revisar Stripe: 1 de 2 pagos leídos, 1 sin terminar. Reembolsos confirmados como vinculados a sus solicitudes: 0. Una lectura que no terminó pudo haber vinculado alguno. No se envió nada a Stripe. Inténtalo otra vez en unos minutos; si sigue así, avísale a CC.");
        expect(text).not.toMatch(/\b0 reembolsos vinculados\b/);
      }
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it("Astra P2-3 + Opus P3-7: the resolve steps name the ARM's account, mode and fingerprint, not the payment's latest read", async () => {
    const s = unconfirmedWith(
      { arm_account_slot: "location", arm_livemode: false, arm_credential_fp: "0123456789abcdef" },
      { account_slot: "default", livemode: true, credential_fp: "fedcba9876543210" },
    );
    routes((url) => (url === SUMMARY_URL ? reply(200, { summary: s }) : undefined));
    renderPanel();
    const box = await screen.findByTestId("refund-resolve");
    expect(within(box).getByTestId("refund-resolve-where").textContent).toContain("It is in this shop's own Stripe account, in test mode.");
    expect(within(box).getByTestId("refund-resolve-fp").textContent).toBe(fill(EN["catering.refunds.resolve.fingerprint"]!, { fp: "0123456789abcdef" }));
    expect(box.textContent).not.toContain("fedcba9876543210");
  });

  it("Astra P2-3 + Opus P3-7: credentialChanged hides BOTH forms and shows only the tell-CC line", async () => {
    const s = unconfirmedWith({ credential_changed: true }, { refunds: [ref({ refund_id: "re_test_mine", kind: "candidate", names_request: true, request_id: R1, attachable_to: R1 })] });
    routes((url) => (url === SUMMARY_URL ? reply(200, { summary: s }) : undefined));
    renderPanel();
    expect((await screen.findByTestId("refund-resolve-legacy")).textContent).toBe(
      "The Stripe key for this shop changed since this refund was sent. It cannot be resolved here. Tell CC.");
    expect(screen.queryByTestId("refund-resolve")).toBeNull();
    expect(screen.queryByTestId("refund-attach")).toBeNull();
    expect(screen.queryByTestId("refund-release")).toBeNull();
    expect(screen.queryAllByRole("radio")).toHaveLength(0);
  });

  it("Opus P2-1: state_unknown and cancel_failed each say only what is true (en and es exist)", async () => {
    const out = await pressWith([
      pressRow({ outcome: "state_unknown", posted: false, cause: "arm_unanswered", stripeRefundId: null, httpStatus: null, refundStatus: null }),
      pressRow({ requestId: R2, amountCents: 8000, outcome: "cancel_failed", posted: false, cause: "deadline", stripeRefundId: null, httpStatus: null, refundStatus: null }),
    ]);
    expect(out[0]!.textContent).toBe(`${formatCents(10000, "en")}: this press did not send it, but its state could not be read back. Check the list below before you do anything else.`);
    // Round 2 W4: the real bound. 0359 F14 lists an unarmed reservation once it is 15 minutes old; the sweep runs every
    // 15 minutes (vercel.json `3-59/15`) and cancels after its reads: ~30 minutes, never "within 15".
    // Round 3 X3: the cancel may have committed with its reply lost, so the copy never asserts a current reservation.
    expect(out[1]!.textContent).toBe(`${formatCents(8000, "en")}: not sent. It was never armed and may still be reserved. The system releases a reservation once it is 15 minutes old and checks every 15 minutes, so it normally clears within 30 minutes.`);
    expect(EN["catering.refunds.outcome.cancel_failed"]).not.toContain("It is reserved");
    expect(ES["catering.refunds.outcome.cancel_failed"]).toContain("puede que siga reservado");
    expect(ES["catering.refunds.outcome.cancel_failed"]).not.toContain("Está reservado");
    expect(ES["catering.refunds.outcome.cancel_failed"]).toContain("30 minutos");
    expect(EN["catering.refunds.outcome.cancel_failed"]).not.toContain("within 15 minutes");
    // The two numbers the copy states, held to their sources.
    const sql = readFileSync("supabase/migrations/0359_catering_refund_mirror.sql", "utf8");
    expect(sql).toMatch(/r\.status = 'pending' and r\.create_armed_at is null and r\.requested_at <= v_now - interval '15 minutes'/);
    const crons = (JSON.parse(readFileSync("vercel.json", "utf8")) as { crons: Array<{ path: string; schedule: string }> }).crons;
    expect(crons.find((c) => c.path === "/api/cron/catering-refund-sweep")?.schedule).toBe("3-59/15 * * * *");
    for (const k of ["catering.refunds.outcome.state_unknown", "catering.refunds.outcome.cancel_failed"]) expect(ES[k], k).toBeTruthy();
    expect(out.filter((x) => x.className.includes("text-co-confirm-text"))).toHaveLength(0);
  });

  it("GLM part 5 P2: a created refund Stripe reports failed or canceled is NOT green and says no money was returned", async () => {
    const out = await pressWith([
      pressRow({ refundStatus: "failed" }),
      pressRow({ requestId: R2, amountCents: 8000, stripeRefundId: "re_test_cx", refundStatus: "canceled" }),
      pressRow({ requestId: "00000000-0000-4000-8000-0000000000e3", amountCents: 7000, stripeRefundId: "re_test_ok", refundStatus: "pending" }),
    ]);
    expect(out[0]!.textContent).toBe(`${formatCents(10000, "en")}: Stripe created the refund but reports it ${EN["catering.refunds.stripe_status.failed"]}. No money was returned. Tell CC.`);
    expect(out[1]!.textContent).toBe(fill(EN["catering.refunds.outcome.created_no_money"]!, { amount: formatCents(8000, "en"), status: EN["catering.refunds.stripe_status.canceled"]! }));
    expect(out[2]!.textContent).toBe(fill(EN["catering.refunds.outcome.created"]!, { amount: formatCents(7000, "en"), refund: "re_test_ok" }));
    expect(out.map((x) => x.className.includes("text-co-confirm-text"))).toEqual([false, false, true]);
  });

  it("lead fix 6: catering.refunds.error.payment_not_eligible has its text in en and es", () => {
    expect(EN["catering.refunds.error.payment_not_eligible"]).toBe("This payment can no longer be refunded here. Tell CC.");
    expect(ES["catering.refunds.error.payment_not_eligible"]).toBe("Este pago ya no se puede reembolsar aquí. Avísale a CC.");
  });

  it("Fable P3-7: 'it succeeded' on a payment that is not known shows Check Stripe, never the attach list or an amount", async () => {
    const s = unconfirmedWith({}, {
      state: "dirty", known: false,
      refunds: [ref({ refund_id: "re_test_mine", kind: "candidate", names_request: true, request_id: R1, attachable_to: R1 })],
    }, { total: null });
    routes((url) => (url === SUMMARY_URL ? reply(200, { summary: s }) : undefined));
    renderPanel();
    const box = await screen.findByTestId("refund-resolve");
    fireEvent.click(within(box).getByLabelText(EN["catering.refunds.resolve.finding.request_succeeded"]!));
    expect(within(box).queryByTestId("refund-attach")).toBeNull();
    expect(within(box).queryByTestId("refund-attach-none")).toBeNull();
    const unknown = within(box).getByTestId("refund-attach-unknown");
    expect(unknown.textContent).toContain(EN["catering.refunds.payment.checking"]);
    expect(within(unknown).getByTestId("refund-attach-check").textContent).toBe(EN["catering.refunds.payment.check_now"]);
    expect(box.textContent ?? "").not.toMatch(NO_MONEY);
  });
});

/** An unconfirmed request on one payment, release role, with the arm fields on the view (see `withArm`). */
function unconfirmedWith(over: Record<string, unknown> = {}, payOver: Record<string, unknown> = {}, o: Parameters<typeof summary>[1] = {}): RefundSummary {
  const raw = req(over);
  return withArm(summary([pay({ blocked: true, requests: [raw], ...payOver })], { canRelease: true, ...o }), String(raw.id), {
    armCredentialFp: raw.legacy === true ? null : (raw.arm_credential_fp as string | null),
    credentialChanged: raw.credential_changed === true,
  });
}

describe("LeadRefundBanner", () => {
  const banner = (on = true) => render(wrap(jsx(RefundsSwitch, { on, children: jsx(LeadRefundBanner, { leadId: L, phase: "lost" }) })));

  it("an amount only when every payment is known; otherwise the checking line and NO number (never 0)", async () => {
    routes(() => reply(200, { quotes: [
      { quoteId: Q, refundableCents: null, capturedCents: null, allKnown: false, eligiblePayments: 1 },
      { quoteId: "00000000-0000-4000-8000-0000000000b2", refundableCents: 12000, capturedCents: 30000, allKnown: true, eligiblePayments: 1 },
      { quoteId: "00000000-0000-4000-8000-0000000000b3", refundableCents: 0, capturedCents: 30000, allKnown: true, eligiblePayments: 1 },
    ] }));
    banner();
    const quotes = await screen.findAllByTestId("lead-refund-quote");
    expect(quotes).toHaveLength(2);
    expect(quotes[0]!.textContent).toContain(EN["catering.refunds.lead.checking"]);
    expect(quotes[0]!.textContent ?? "").not.toMatch(NO_MONEY);
    expect(quotes[1]!.textContent).toContain(fill(EN["catering.refunds.lead.lost"]!, { paid: formatCents(30000, "en"), refundable: formatCents(12000, "en") }));
  });

  it("a failed read says it could not check (with Try again); an empty read renders nothing", async () => {
    let n = 0;
    routes(() => (++n === 1 ? reply(503, { code: "refunds_unavailable" }) : reply(200, { quotes: [] })));
    const { container } = banner();
    expect(await screen.findByText(EN["catering.refunds.lead.unavailable"]!)).toBeTruthy();
    fireEvent.click(screen.getByText(EN["catering.refunds.try_again"]!));
    await waitFor(() => expect(screen.queryByText(EN["catering.refunds.lead.unavailable"]!)).toBeNull());
    expect(container.querySelector("[data-testid='lead-refund-banner']")).toBeNull();
  });

  it("switch off, or no switch at all (OFF parity): nothing renders and nothing is fetched", () => {
    const r = routes(() => undefined);
    const { container } = banner(false);
    expect(container.textContent).toBe("");
    cleanup();
    const absent = render(wrap(jsx(LeadRefundBanner, { leadId: L, phase: "confirming_lost" })));
    expect(absent.container.textContent).toBe("");
    expect(r.fn).not.toHaveBeenCalled();
  });
});

// ── i18n: every key the panel, the banner and the inventory page use resolves in en AND es ────────────────
describe("i18n", () => {
  const SOURCES = ["components/catering/quotes/RefundPanel.tsx", "components/catering/LeadRefundBanner.tsx", "app/admin/catering/refunds/page.tsx"];
  const holes = (v: string) => [...v.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  const NAMESPACES = ["catering.refunds.", "admin.cateringRefunds."];

  it("the two namespaces hold the same keys in en and es, each non-empty with the same params, never usted", () => {
    for (const ns of NAMESPACES) {
      const e = Object.keys(EN).filter((k) => k.startsWith(ns)).sort();
      const s = Object.keys(ES).filter((k) => k.startsWith(ns)).sort();
      expect(s).toEqual(e);
      for (const k of e) {
        expect(EN[k], k).toBeTruthy();
        expect(ES[k], k).toBeTruthy();
        expect(holes(ES[k]!), k).toEqual(holes(EN[k]!));
        expect(ES[k], k).not.toMatch(/\busted\b/i);
      }
    }
  });

  it("every literal key in the sources exists in both files; every template family is complete", () => {
    for (const file of SOURCES) {
      const src = readFileSync(file, "utf8");
      for (const m of src.matchAll(/"((?:catering\.refunds|admin\.cateringRefunds)\.[A-Za-z_.]+)"/g)) {
        expect(EN[m[1]!], `${file}: ${m[1]}`).toBeTruthy();
        expect(ES[m[1]!], `${file}: ${m[1]}`).toBeTruthy();
      }
      // A template key (`...${x}`) must name a family listed below.
      for (const m of src.matchAll(/`((?:catering\.refunds|admin\.cateringRefunds)\.[A-Za-z_.]+)\$\{/g)) {
        expect(Object.keys(FAMILIES), `${file}: ${m[1]}`).toContain(m[1]);
      }
      expect(src, file).not.toMatch(/toLocale/);
      for (const c of src.matchAll(/min-h-\[44px\][^"`]*/g)) expect(c[0], `${file}: ${c[0]}`).toContain("items-center");
    }
    for (const [prefix, members] of Object.entries(FAMILIES)) {
      for (const m of members) {
        expect(EN[`${prefix}${m}`], `${prefix}${m}`).toBeTruthy();
        expect(ES[`${prefix}${m}`], `${prefix}${m}`).toBeTruthy();
      }
    }
  });

  it("the 13 v2 error codes (and every other REFUND_ERROR_CODE) have their own message", () => {
    for (const c of REFUND_ERROR_CODES) {
      expect(EN[`catering.refunds.error.${c}`], c).toBeTruthy();
      expect(ES[`catering.refunds.error.${c}`], c).toBeTruthy();
    }
  });

  it("the retired copy is gone: no Retry-send, no 24-hour window text, no reconcile copy", () => {
    for (const k of ["catering.refunds.retry", "catering.refunds.needs_reconcile", "catering.refunds.release_confirm", "catering.refunds.result.pending", "catering.refunds.error.needs_reconcile", "catering.refunds.error.not_retryable"]) {
      expect(EN[k], k).toBeUndefined();
      expect(ES[k], k).toBeUndefined();
    }
    const src = readFileSync("components/catering/quotes/RefundPanel.tsx", "utf8");
    expect(src).not.toMatch(/\/retry/);
  });
});

const OUTCOMES = [
  "created", "unconfirmed", "answer_mismatch", "answer_conflict", "answered_after_release", "already_bound_unconfirmed_answer", "closed",
  "finish_not_armed", "finish_state_changed", "finish_not_found", "finish_unrecorded", "never_sent", "not_armable", "armed_unsent",
  "cancel_failed", "state_unknown", "row_not_found",
];
const CAUSES = ["deadline", "payment_intent_changed", "figures_stale", "deadline_passed", "arm_unanswered", "stopped", "credential_mismatch", "not_sent_by_client", "unknown"];
const FAMILIES: Record<string, readonly string[]> = {
  "catering.refunds.error.": REFUND_ERROR_CODES,
  "catering.refunds.reason.": REFUND_REASON_CODES,
  "catering.refunds.stripe_status.": ["pending", "succeeded", "failed", "canceled", "requires_action", "unknown"],
  "catering.refunds.cause.": CAUSES,
  // [FX-18] Part B2 (0362): the panel's "Customer email" line and its reason words
  "catering.refunds.notice.": ["baseline", "waiting", "sending", "maybe_sent", "none"],
  "catering.refunds.notice.reason.": REFUND_NOTICE_REASON_GROUPS,
  "catering.refunds.outcome.": OUTCOMES,
  "catering.refunds.refund.warning.": REFUND_CLAIM_KINDS.filter((k) => k !== "bound" && k !== "none"),
  "catering.refunds.payment.kind.": ["deposit", "balance", "full"],
  "catering.refunds.resolve.finding.": REFUND_FINDINGS,
  "catering.refunds.resolve.account.": REFUND_ACCOUNT_SLOTS,
  "catering.refunds.resolve.account_option.": REFUND_ACCOUNT_SLOTS,
  "admin.cateringRefunds.counts.": [
    "in_scope", "paused", "never_read", "dirty", "known", "not_complete", "open_reads", "abandoned_reads", "disagreements",
    "unresolved_requests", "unconfirmed", "legacy_attempted", "attachable", "released_with_refund", "unbound_claims",
  ],
  "admin.cateringRefunds.lists.heading.": ["not_complete", "never_read", "dirty", "open_reads", "disagreements", "unresolved_requests", "claims"],
  "admin.cateringRefunds.field.": [
    "payment", "request", "refund", "reason", "status", "amount", "kind", "conflict_with", "attempted_at", "started_at", "abandoned", "captured",
    "counted", "stripe_whole", "armed", "armed_at", "releasable_at", "requested_at", "legacy", "last_error", "attachable_to",
  ],
};
