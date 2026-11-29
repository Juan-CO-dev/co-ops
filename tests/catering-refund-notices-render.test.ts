/**
 * Catering refunds Part B2 — the copy (lib/catering/refund-notices-render.ts, PURE): the customer receipt (en then es,
 * the reply line by Juan Q2, nothing it must not carry), every staff kind in both languages, the four reversal receipt
 * sentences, the two tell wordings, the banned words across every rendered string and every new copy table and key,
 * HTML escaping, and the staff link (A-20). Synthetic values only.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  RECEIPT_SENTENCES,
  TELL_REASON_WORDS,
  renderCustomerReceipt,
  renderCustomerReversal,
  renderStaffNotice,
  staffQuoteLink,
  type Lang,
  type ReceiptInput,
  type ReceiptSentence,
  type Rendered,
  type StaffInput,
} from "@/lib/catering/refund-notices-render";
import { REFUND_NOTICE_KINDS, REFUND_NOTICE_REASONS, refundNoticeReasonGroup, refundNoticeTells, type RefundStatusWord } from "@/lib/catering/refund-notices-shared";
import { formatCents, formatDateLongWithWeekday } from "@/lib/i18n/format";
import en from "@/lib/i18n/en.json";
import es from "@/lib/i18n/es.json";

const EN = en as Record<string, string>;
const ES = es as Record<string, string>;
const LANGS: readonly Lang[] = ["en", "es"];
const QUOTE = "00000000-0000-4000-8000-0000000000b2";
const LINK = `https://staff.example.test/catering/quotes?quote=${QUOTE}`;
const BANNED = /delivered|entregó|entregado|email provider|proveedor de correo/i;
const all = (r: Rendered) => [r.subject, r.html, r.text];

const receipt = (over: Partial<ReceiptInput> = {}): Rendered => renderCustomerReceipt({
  tenantName: "Synthetic Subs", greeting: "Pat", amountCents: 12_345, eventDate: "2026-12-24", shopName: "Shop S1", hasReplyTo: true, ...over,
});

type StaffKind = StaffInput["kind"];
const STAFF_KINDS = REFUND_NOTICE_KINDS.filter((k): k is StaffKind => k !== "customer_receipt" && k !== "customer_reversal");
const staff = (kind: StaffKind, language: Lang, over: Partial<StaffInput> = {}): Rendered => renderStaffNotice({
  kind, language, amountCents: 4_200, orderCode: "EZ-SYN-1", eventDate: "2026-12-24", shopName: "Shop S1", link: LINK,
  releasableAt: "2026-11-30T15:00:00Z", who: "Synthetic Manager", unmatchedCase: "paid_by_other",
  statusWord: "failed", receiptSentence: "r_sent", tellGroup: "not_sent", tellReason: "who", ...over,
});

/** Every rendered string this file makes (for the banned-words sweep). */
const RENDERED: Rendered[] = [];
const keep = (r: Rendered) => { RENDERED.push(r); return r; };

describe("the customer receipt [B2-15] [Y10 / Juan Q2]", () => {
  it("[B2-15] subject, English then Spanish, amount and event date in each language", () => {
    const r = keep(receipt());
    expect(r.subject).toBe("Refund sent / Reembolso enviado — Synthetic Subs");
    const iEn = r.text.indexOf("Hi Pat, we sent you a refund of");
    const iEs = r.text.indexOf("Hola, Pat: te enviamos un reembolso de");
    expect(iEn).toBeGreaterThanOrEqual(0);
    expect(iEs).toBeGreaterThan(iEn);
    expect(r.text).toContain(formatCents(12_345, "en"));
    expect(r.text).toContain(formatCents(12_345, "es"));
    expect(r.text).toContain(`, for ${formatDateLongWithWeekday("2026-12-24", "en")}.`);
    expect(r.text).toContain(`, para el ${formatDateLongWithWeekday("2026-12-24", "es")}.`);
    expect(r.html.startsWith("<p>")).toBe(true);
  });

  it("[B2-15] [Juan Q2] the reply line only with a reply-to; else Contact <shop> (en + es)", () => {
    const withReply = keep(receipt({ hasReplyTo: true }));
    expect(withReply.text).toContain("Questions? Just reply to this email.");
    expect(withReply.text).toContain("¿Preguntas? Responde a este correo.");
    expect(withReply.text).not.toContain("Contact Shop S1");
    const noReply = keep(receipt({ hasReplyTo: false }));
    expect(noReply.text).toContain("Questions? Contact Shop S1.");
    expect(noReply.text).toContain("¿Preguntas? Comunícate con Shop S1.");
    expect(noReply.text).not.toContain("reply to this email");
    expect(noReply.text).not.toContain("Responde a este correo");
    // no shop name: the tenant stands in
    const noShop = keep(receipt({ hasReplyTo: false, shopName: "  " }));
    expect(noShop.text).toContain("Questions? Contact Synthetic Subs.");
    expect(noShop.text).toContain("¿Preguntas? Comunícate con Synthetic Subs.");
  });

  it("[B2-15] the greeting is the name or \"there\"; the event date is optional", () => {
    for (const greeting of [null, "", "   "]) {
      const r = keep(receipt({ greeting }));
      expect(r.text).toContain("Hi there, we sent you a refund of");
      expect(r.text).toContain("Hola: te enviamos un reembolso de");
    }
    const noDate = keep(receipt({ eventDate: null }));
    expect(noDate.text).toContain("for your catering order. It goes back");
    expect(noDate.text).toContain("por tu pedido de catering. Vuelve a la tarjeta");
    expect(noDate.text).not.toContain(", for ");
    expect(noDate.text).not.toContain(", para el ");
  });

  it("[B2-15] no link, no refund id, no card details, no note", () => {
    for (const r of [receipt(), receipt({ hasReplyTo: false }), receipt({ greeting: null, eventDate: null })]) {
      keep(r);
      for (const s of all(r)) {
        expect(s).not.toMatch(/http/i);
        expect(s).not.toContain("re_");
        expect(s).not.toMatch(/card ending|terminada en|last four|últimos/i);
        expect(s).not.toMatch(/\bnotes?\b|\bnota\b/i);
        expect(s).not.toContain("<a ");
      }
    }
  });
});

describe("staff notices: every kind in en and es [B2-15] [Y6]", () => {
  it.each(STAFF_KINDS)("[B2-15] %s renders in en and es with the amount, the reference and the link", (kind) => {
    for (const lang of LANGS) {
      const r = keep(staff(kind, lang));
      expect(r.subject.trim()).not.toBe("");
      expect(r.text).toContain(formatCents(4_200, lang));
      expect(r.text).toContain("EZ-SYN-1");
      expect(r.subject).toContain("EZ-SYN-1");
      expect(r.text).toContain(`${lang === "en" ? "Open the order" : "Abrir el pedido"}: ${LINK}`);
      expect(r.html).toContain(`href="${LINK.replace(/&/g, "&amp;")}"`);
      expect(r.text).toContain(lang === "en" ? "Shop: Shop S1" : "Local: Shop S1");
      // the staff mail never carries a customer greeting or name
      expect(r.text).not.toMatch(/\bHi\b|\bHola\b|there,|Pat/);
    }
  });

  it("[B2-15] the reference falls back to the event date, then to a generic order; no link without an origin", () => {
    for (const lang of LANGS) {
      const byDate = keep(staff("staff_dashboard_refund", lang, { orderCode: null }));
      expect(byDate.text).toContain(lang === "en" ? `order for ${formatDateLongWithWeekday("2026-12-24", "en")}` : `pedido para el ${formatDateLongWithWeekday("2026-12-24", "es")}`);
      const generic = keep(staff("staff_dashboard_refund", lang, { orderCode: null, eventDate: null, link: null, shopName: null }));
      expect(generic.text).toContain(lang === "en" ? "a catering order" : "un pedido de catering");
      expect(generic.text).not.toMatch(/http|Open the order|Abrir el pedido|Shop:|Local:/);
      expect(generic.html).not.toContain("<a ");
    }
  });

  it("[AA8] the four reversal receipt sentences appear verbatim", () => {
    expect(RECEIPT_SENTENCES.en).toEqual({
      r_sent: "We sent the customer an email saying this refund was sent.",
      r_not_sent: "We did not email the customer about this refund.",
      r_maybe_sent: "We may have sent the customer an email saying this refund was sent; our email service did not confirm it.",
      r_none: "We did not email the customer about this refund.",
    });
    expect(RECEIPT_SENTENCES.es).toEqual({
      r_sent: "Le enviamos al cliente un correo que dice que se envió este reembolso.",
      r_not_sent: "No le enviamos al cliente ningún correo sobre este reembolso.",
      r_maybe_sent: "Puede que le hayamos enviado al cliente un correo que dice que se envió este reembolso; nuestro servicio de correo no lo confirmó.",
      r_none: "No le enviamos al cliente ningún correo sobre este reembolso.",
    });
    const keys: ReceiptSentence[] = ["r_sent", "r_not_sent", "r_maybe_sent", "r_none"];
    for (const lang of LANGS) {
      for (const k of keys) {
        const r = keep(staff("staff_reversal", lang, { receiptSentence: k }));
        expect(r.text.split("\n\n")).toContain(RECEIPT_SENTENCES[lang][k]);
      }
      // no sentence key frozen = r_none
      expect(keep(staff("staff_reversal", lang, { receiptSentence: null })).text).toContain(RECEIPT_SENTENCES[lang].r_none);
    }
  });

  it("[B2-15] a reversal names the observed status in words, never a raw value", () => {
    const words: RefundStatusWord[] = ["failed", "canceled", "needs_action", "processing", "unknown", "succeeded"];
    for (const lang of LANGS) for (const w of words) {
      const r = keep(staff("staff_reversal", lang, { statusWord: w }));
      expect(r.text).not.toContain("needs_action");
      expect(r.subject.startsWith(lang === "en" ? "Refund " : "Reembolso ")).toBe(true);
    }
    expect(keep(staff("staff_reversal", "en", { statusWord: "canceled" })).subject).toBe(`Refund was canceled — ${formatCents(4_200, "en")}, EZ-SYN-1`);
    expect(keep(staff("staff_reversal", "es", { statusWord: "needs_action" })).subject).toBe(`Reembolso necesita acción — ${formatCents(4_200, "es")}, EZ-SYN-1`);
  });

  it("[B2-21] the tell wordings: not_sent with each reason group a tell can carry, and maybe_sent", () => {
    // the groups a tell can carry = the groups of every receipt terminal that raises a tell
    const tellGroups = new Set<string>();
    for (const [state, reasons] of Object.entries(REFUND_NOTICE_REASONS)) {
      for (const r of reasons) if (refundNoticeTells(state, r)) tellGroups.add(refundNoticeReasonGroup(state, r)!);
    }
    for (const s of ["too_late", "send_failed"]) if (refundNoticeTells(s, null)) tellGroups.add(refundNoticeReasonGroup(s, null)!);
    tellGroups.delete("maybe_sent");
    expect([...tellGroups].sort()).toEqual(["changed", "checked_in_time", "currency", "refused", "too_late", "who"]);
    // [GLM p7 R2] the words are TOTAL over every group a tell can carry (never the `who` fallback for another reason)
    for (const lang of LANGS) for (const g of tellGroups) expect([lang, g, g in TELL_REASON_WORDS[lang]]).toEqual([lang, g, true]);
    for (const lang of LANGS) {
      for (const g of tellGroups) {
        const words = TELL_REASON_WORDS[lang][g as keyof (typeof TELL_REASON_WORDS)["en"]];
        expect([lang, g, typeof words]).toEqual([lang, g, "string"]);
        const r = keep(staff("staff_tell_customer", lang, { tellGroup: "not_sent", tellReason: g as StaffInput["tellReason"] }));
        expect(r.text).toContain(lang === "en" ? `We did not email them: ${words}.` : `No le enviamos ningún correo: ${words}.`);
        expect(r.subject.startsWith(lang === "en" ? "Tell the customer about their refund — " : "Avísale al cliente de su reembolso — ")).toBe(true);
      }
      const maybe = keep(staff("staff_tell_customer", lang, { tellGroup: "maybe_sent", tellReason: "maybe_sent" }));
      expect(maybe.text).toContain(lang === "en"
        ? "We may have sent them an email, but our email service did not confirm it. Tell them yourself so they are not left guessing."
        : "Puede que le hayamos enviado un correo, pero nuestro servicio de correo no lo confirmó. Avísale tú para que no se quede con la duda.");
    }
  });

  it("[B2-15] the reserved customer reversal renders en then es", () => {
    const r = keep(renderCustomerReversal({ tenantName: "Synthetic Subs", greeting: "Pat", amountCents: 4_200, shopName: "Shop S1" }));
    expect(r.subject).toBe("About your refund / Sobre tu reembolso — Synthetic Subs");
    expect(r.text.indexOf("Hi Pat")).toBeLessThan(r.text.indexOf("Hola, Pat"));
    for (const s of all(r)) expect(s).not.toMatch(/http|re_/);
  });
});

describe("[FX-3] amounts in their own currency; [FX-5] 'now succeeded'; [Fable F16] date and time", () => {
  it.each([["eur", 1500, "1500 EUR"], ["jpy", 1500, "1500 JPY"]] as const)("[FX-3] %s: both renderers print the minor-unit integer + the code + check Stripe (no symbol, no decimal guess)", (cur, cents, words) => {
    for (const lang of LANGS) {
      const check = lang === "en" ? "(check Stripe)" : "(revísalo en Stripe)";
      const st = keep(staff("staff_dashboard_refund", lang, { amountCents: cents, currency: cur }));
      expect(st.subject).toContain(`${words} ${check}`);
      expect(st.text).not.toMatch(/[$€¥]|15\.00|15,00/);
      const rc = keep(receipt({ amountCents: cents, currency: cur }));
      expect(rc.text).toContain(`${words} (check Stripe)`);
      expect(rc.text).toContain(`${words} (revísalo en Stripe)`);
      expect(rc.text).not.toMatch(/[$€¥]|15\.00|15,00/);
      const rv = keep(renderCustomerReversal({ tenantName: "Synthetic Subs", greeting: "Pat", amountCents: cents, currency: cur, shopName: "Shop S1" }));
      expect(rv.text).toContain(words);
    }
  });
  it("[FX-3] usd (or no currency recorded) keeps the house dollar format, byte for byte", () => {
    for (const lang of LANGS) {
      expect(keep(staff("staff_dashboard_refund", lang, { currency: "usd" })).text).toBe(keep(staff("staff_dashboard_refund", lang, { currency: undefined })).text);
      expect(keep(staff("staff_dashboard_refund", lang, { currency: "usd" })).subject).toContain(formatCents(4_200, lang));
      expect(keep(receipt({ currency: "usd" })).text).toBe(keep(receipt()).text);
    }
  });
  it("[FX-5] a refund seen succeeded after it was withheld / reported failed: 'now succeeded; we did not email the customer'", () => {
    const en_ = keep(staff("staff_reversal", "en", { statusWord: "succeeded", receiptSentence: "r_not_sent" }));
    expect(en_.subject).toBe(`Refund now succeeded — ${formatCents(4_200, "en")}, EZ-SYN-1`);
    expect(en_.text).toContain(RECEIPT_SENTENCES.en.r_not_sent);
    expect(en_.text).toContain("We did not email the customer that it succeeded. Open it in Stripe and tell the customer.");
    const es_ = keep(staff("staff_reversal", "es", { statusWord: "succeeded", receiptSentence: "r_sent" }));
    expect(es_.subject).toBe(`Reembolso ahora se completó — ${formatCents(4_200, "es")}, EZ-SYN-1`);
    expect(es_.text).toContain("No le enviamos al cliente ningún correo de que se completó.");
  });
  it("[Fable F16] the unconfirmed notice prints the release DATE and time (an instant a day ahead)", () => {
    for (const lang of LANGS) {
      const r = keep(staff("staff_unconfirmed", lang, { releasableAt: "2026-11-30T15:00:00Z" }));
      expect(r.text).toMatch(lang === "en" ? /Nov 30, 10:00\sAM/ : /30 de nov, 10:00/);
    }
  });
});

describe("banned words across every rendered string and every new copy [Y6] [AA8]", () => {
  it("[Y6] [AA8] no \"delivered\", \"entregó\", \"entregado\", \"email provider\", \"proveedor de correo\"", () => {
    // render once more, every kind with every option, so the sweep covers what the earlier cases did not
    for (const lang of LANGS) for (const kind of STAFF_KINDS) {
      for (const unmatchedCase of ["paid_by_other", "never_sent", "does_not_match", null] as const) keep(staff(kind, lang, { unmatchedCase }));
      keep(staff(kind, lang, { releasableAt: null, who: null }));
    }
    expect(RENDERED.length).toBeGreaterThan(100);
    const strings: string[] = RENDERED.flatMap(all);
    for (const lang of LANGS) {
      strings.push(...Object.values(RECEIPT_SENTENCES[lang]));
      strings.push(...Object.values(TELL_REASON_WORDS[lang]).filter((v): v is string => typeof v === "string"));
    }
    const keys = Object.keys(EN).filter((k) => k.startsWith("catering.refunds.notice."));
    expect(keys.length).toBeGreaterThan(20);
    for (const k of keys) strings.push(EN[k]!, ES[k] ?? "");
    for (const s of strings) expect(s).not.toMatch(BANNED);
    // the sweep itself catches each banned word
    for (const w of ["was Delivered", "se le entregó", "ENTREGADO", "the customer's email provider", "su proveedor de correo"]) expect(w).toMatch(BANNED);
  });
});

describe("HTML escapes", () => {
  const BAD = `<script>&"'`;
  const ESCAPED = "&lt;script&gt;&amp;&quot;&#039;";
  it("a greeting / shop with markup appears escaped in html and raw in text (receipt and reversal)", () => {
    for (const r of [receipt({ greeting: BAD, shopName: BAD, hasReplyTo: false }), renderCustomerReversal({ tenantName: "Synthetic Subs", greeting: BAD, amountCents: 100, shopName: BAD })]) {
      expect(r.html).toContain(ESCAPED);
      expect(r.html).not.toContain("<script>");
      expect(r.text).toContain(BAD);
    }
  });
  it("a staff who / shop with markup appears escaped in html and raw in text", () => {
    for (const kind of ["staff_released", "staff_attached"] as const) for (const lang of LANGS) {
      const r = staff(kind, lang, { who: BAD, shopName: BAD });
      expect(r.html).toContain(ESCAPED);
      expect(r.html).not.toContain("<script>");
      expect(r.text).toContain(BAD);
      expect(r.text).toContain(lang === "en" ? `Shop: ${BAD}` : `Local: ${BAD}`);
    }
  });
});

describe("the staff link [A-20]", () => {
  it("[A-20] staffQuoteLink builds the quotes page deep link", () => {
    expect(staffQuoteLink("https://staff.example.test", QUOTE)).toBe(LINK);
    expect(staffQuoteLink("https://staff.example.test/", QUOTE)).toBe(LINK);
    expect(staffQuoteLink(null, QUOTE)).toBeNull();
    expect(staffQuoteLink("", QUOTE)).toBeNull();
    expect(staffQuoteLink("https://staff.example.test", null)).toBeNull();
    expect(staffQuoteLink("https://staff.example.test", "not-a-uuid")).toBeNull();
    expect(staffQuoteLink("https://staff.example.test", `${QUOTE}&x=1`)).toBeNull();
  });
  it("[A-20] the quotes page reads a `quote` search param", () => {
    const page = readFileSync("app/(authed)/catering/quotes/page.tsx", "utf8");
    expect(page).toMatch(/searchParams: Promise<\{[^}]*\bquote\?: string/);
    expect(page).toMatch(/const \{ quote: quoteParam[^}]*\} = await searchParams;/);
    expect(page).toMatch(/initialQuoteId = typeof quoteParam === "string" && UUID_RE\.test\(quoteParam\)/);
  });
});
