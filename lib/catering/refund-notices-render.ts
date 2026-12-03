/**
 * Catering refunds Part B2 — the copy and the renderers (PURE: no I/O, no env). Imported ONLY by the sender
 * (./refund-notices.ts), never by a module B1 imports, so B1's one-hop no-mail census is unchanged [O2-17].
 *
 * Words (AA8, Y6): "sent" means only that OUR email service accepted the message. Nothing here says "delivered",
 * "se le entregó", "entregado" or "the customer's email provider" (pinned by tests/catering-refund-notices-render.test.ts).
 * Every value that comes from a person or a customer row is HTML-escaped.
 *
 * Customer receipt (B2-15): ONE email, English then Spanish, from EMAIL_FROM. Excluded: notes, staff names, Stripe or
 * internal ids, links, card details, other amounts, the order total. Staff notices: in the recipient's language, one
 * link to the quote's page (`/catering/quotes?quote=<id>`), no customer name, address or phone.
 */
import { formatCents, formatDateLabel, formatDateLongWithWeekday, formatTime } from "@/lib/i18n/format";
import { etCalendarDate } from "@/lib/operational-day";
import type { RefundNoticeKind, RefundNoticeReasonGroup, RefundStatusWord } from "@/lib/catering/refund-notices-shared";

export type Lang = "en" | "es";
export interface Rendered { subject: string; html: string; text: string }

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");
/**
 * [FX-3] An amount in its OWN currency: `usd` (or none recorded) in the house dollar format, as before; any other
 * currency is the minor-unit integer, the upper-case code and "check Stripe" (no symbol, no decimal guess: a
 * zero-decimal currency such as JPY is never divided by 100). 0362 never admits a customer receipt in any currency
 * but `usd` (`currency_unsupported`); this is the renderers' own defence and the staff wording.
 */
export function refundAmountText(cents: number, currency: string | null | undefined, lang: Lang): string {
  const c = (currency ?? "usd").trim().toLowerCase();
  if (c === "usd" || c === "") return formatCents(cents, lang);
  const code = /^[a-z]{3}$/.test(c) ? c.toUpperCase() : "???";
  return lang === "es" ? `${Math.trunc(cents)} ${code} (revísalo en Stripe)` : `${Math.trunc(cents)} ${code} (check Stripe)`;
}
/** [Fable F16] An instant a day or more away: the date AND the time, in the operational time zone. */
const dateTime = (iso: string, lang: Lang) => `${formatDateLabel(etCalendarDate(iso), lang)}, ${formatTime(iso, lang)}`;
const date = (yyyymmdd: string | null, lang: Lang) => (yyyymmdd && /^\d{4}-\d{2}-\d{2}$/.test(yyyymmdd) ? formatDateLongWithWeekday(yyyymmdd, lang) : null);
/** Plain paragraphs: the text body joined by blank lines, the HTML body one <p> each (every piece escaped). */
function bodyOf(paragraphs: string[]): { html: string; text: string } {
  return { text: paragraphs.join("\n\n"), html: paragraphs.map((p) => `<p>${esc(p)}</p>`).join("") };
}

// ── The customer receipt [B2-15] [Y10 / Juan Q2] ─────────────────────────────────────────────────────────
export interface ReceiptInput {
  tenantName: string;
  /** The first word of the customer's contact person, or null ("there" / no name). */
  greeting: string | null;
  amountCents: number;
  /** [FX-3] the currency 0362 froze for the row (`usd` as shipped). */
  currency?: string | null;
  /** The live revision's event date (YYYY-MM-DD), or null. */
  eventDate: string | null;
  /** The shop's name (used only when there is no reply-to). */
  shopName: string | null;
  /** Whether a reply-to header goes with it. */
  hasReplyTo: boolean;
}
export function renderCustomerReceipt(i: ReceiptInput): Rendered {
  const name = i.greeting?.trim() || null;
  const shop = i.shopName?.trim() || i.tenantName;
  const en = [
    `Hi ${name ?? "there"}, we sent you a refund of ${refundAmountText(i.amountCents, i.currency, "en")} for your catering order${date(i.eventDate, "en") ? `, for ${date(i.eventDate, "en")}` : ""}. It goes back to the card or account you paid with. Your bank usually shows it in about 5 to 10 business days.`,
    i.hasReplyTo ? "Questions? Just reply to this email." : `Questions? Contact ${shop}.`,
  ];
  const es = [
    `Hola${name ? `, ${name}` : ""}: te enviamos un reembolso de ${refundAmountText(i.amountCents, i.currency, "es")} por tu pedido de catering${date(i.eventDate, "es") ? `, para el ${date(i.eventDate, "es")}` : ""}. Vuelve a la tarjeta o cuenta con la que pagaste. Tu banco suele mostrarlo en unos 5 a 10 días hábiles.`,
    i.hasReplyTo ? "¿Preguntas? Responde a este correo." : `¿Preguntas? Comunícate con ${shop}.`,
  ];
  const b = bodyOf([...en, "—", ...es]);
  return { subject: `Refund sent / Reembolso enviado — ${i.tenantName}`, ...b };
}

/** The reserved customer reversal (Q1 = no: never produced while catering_refund_notice_reversal_mail() is false). */
export function renderCustomerReversal(i: Omit<ReceiptInput, "eventDate" | "hasReplyTo">): Rendered {
  const name = i.greeting?.trim() || null;
  const shop = i.shopName?.trim() || i.tenantName;
  const b = bodyOf([
    `Hi ${name ?? "there"}, the refund of ${refundAmountText(i.amountCents, i.currency, "en")} we told you about did not go through. ${shop} will contact you about it.`,
    "—",
    `Hola${name ? `, ${name}` : ""}: el reembolso de ${refundAmountText(i.amountCents, i.currency, "es")} que te avisamos no se completó. ${shop} se comunicará contigo.`,
  ]);
  return { subject: `About your refund / Sobre tu reembolso — ${i.tenantName}`, ...b };
}

// ── Staff notices [B2-15] [Y6] [AA8] ────────────────────────────────────────────────────────────────────
export type ReceiptSentence = "r_sent" | "r_not_sent" | "r_maybe_sent" | "r_none";
export interface StaffInput {
  kind: Exclude<RefundNoticeKind, "customer_receipt" | "customer_reversal">;
  language: Lang;
  amountCents: number;
  /** [FX-3] the row's currency (`usd` = the house format; any other = minor units + code + "check Stripe"). */
  currency?: string | null;
  /** The staff-safe order reference (an ezCater code), else null: the event date stands in. */
  orderCode: string | null;
  eventDate: string | null;
  shopName: string | null;
  /** `<origin>/catering/quotes?quote=<id>`, or null when no origin is configured. */
  link: string | null;
  /** unconfirmed: when a MoO or the owner may resolve it (ISO). */
  releasableAt?: string | null;
  /** released / attached: the resolver's display name (staff data in staff mail; never in an audit row). */
  who?: string | null;
  unmatchedCase?: "paid_by_other" | "never_sent" | "does_not_match" | null;
  /** reversal: the word for the status B2 observed, and the receipt sentence read when the body was frozen. */
  statusWord?: RefundStatusWord | null;
  receiptSentence?: ReceiptSentence | null;
  /** tell: the group of the receipt's terminal, and its reason group. */
  tellGroup?: "not_sent" | "maybe_sent" | null;
  tellReason?: RefundNoticeReasonGroup | null;
}

const REF = {
  en: (i: StaffInput) => i.orderCode ?? (date(i.eventDate, "en") ? `order for ${date(i.eventDate, "en")}` : "a catering order"),
  es: (i: StaffInput) => i.orderCode ?? (date(i.eventDate, "es") ? `pedido para el ${date(i.eventDate, "es")}` : "un pedido de catering"),
};

/** The receipt sentences of a reversal notice (2.2, AA8), keyed by the sentence key frozen with the body. */
export const RECEIPT_SENTENCES: Readonly<Record<Lang, Record<ReceiptSentence, string>>> = {
  en: {
    r_sent: "We sent the customer an email saying this refund was sent.",
    r_not_sent: "We did not email the customer about this refund.",
    r_maybe_sent: "We may have sent the customer an email saying this refund was sent; our email service did not confirm it.",
    r_none: "We did not email the customer about this refund.",
  },
  es: {
    r_sent: "Le enviamos al cliente un correo que dice que se envió este reembolso.",
    r_not_sent: "No le enviamos al cliente ningún correo sobre este reembolso.",
    r_maybe_sent: "Puede que le hayamos enviado al cliente un correo que dice que se envió este reembolso; nuestro servicio de correo no lo confirmó.",
    r_none: "No le enviamos al cliente ningún correo sobre este reembolso.",
  },
};
const STATUS_WORDS: Readonly<Record<Lang, Record<RefundStatusWord, string>>> = {
  en: { failed: "failed", canceled: "was canceled", needs_action: "needs action", processing: "is processing again", unknown: "has a status we do not recognise", succeeded: "now succeeded" },
  es: { failed: "falló", canceled: "se canceló", needs_action: "necesita acción", processing: "vuelve a estar en proceso", unknown: "tiene un estado que no reconocemos", succeeded: "ahora se completó" },
};
/** The "we did not email them: <words>" reasons of a tell (2.3b), by reason group. */
export const TELL_REASON_WORDS: Readonly<Record<Lang, Partial<Record<RefundNoticeReasonGroup, string>>>> = {
  en: {
    who: "we could not confirm who to email", changed: "the order changed before sending", checked_in_time: "we could not check this refund with Stripe in time",
    too_late: "it was too late to send", refused: "our email service refused it",
    currency: "the refund is not in US dollars, so we did not email it",
  },
  es: {
    who: "no pudimos confirmar a quién escribirle", changed: "el pedido cambió antes de enviarlo", checked_in_time: "no pudimos revisar este reembolso con Stripe a tiempo",
    too_late: "ya era tarde para enviarlo", refused: "nuestro servicio de correo lo rechazó",
    currency: "el reembolso no está en dólares estadounidenses, así que no lo enviamos por correo",
  },
};

function staffLines(i: StaffInput): { subject: string; lines: string[] } {
  const L = i.language;
  const amt = refundAmountText(i.amountCents, i.currency, L);
  const ref = REF[L](i);
  const head = `${amt}, ${ref}`;
  const en = L === "en";
  switch (i.kind) {
    case "staff_unconfirmed": {
      const when = i.releasableAt ? dateTime(i.releasableAt, L) : null;
      return en
        ? { subject: `Refund not confirmed by Stripe — ${head}`, lines: [`Refund not confirmed by Stripe — ${head}.`, `Do not refund it again. We keep checking.${when ? ` If it is still not found after ${when}, a MoO or the owner can resolve it.` : ""}`] }
        : { subject: `Reembolso sin confirmar por Stripe — ${head}`, lines: [`Reembolso sin confirmar por Stripe — ${head}.`, `No lo reembolses otra vez. Seguimos revisando.${when ? ` Si sigue sin aparecer después de ${when}, un MoO o el dueño puede resolverlo.` : ""}`] };
    }
    case "staff_credential_held":
      return en
        ? { subject: `Refund needs CC — ${head}`, lines: [`Refund needs CC — ${head}.`, "The Stripe key changed since it was sent. Do not refund it again; tell CC."] }
        : { subject: `Reembolso necesita a CC — ${head}`, lines: [`Reembolso necesita a CC — ${head}.`, "La clave de Stripe cambió desde que se envió. No lo reembolses otra vez; avisa a CC."] };
    case "staff_released":
      return en
        ? { subject: `Refund released — ${head}`, lines: [`Refund released — ${head}.`, `${i.who?.trim() || "A manager"} confirmed no refund was made. A new refund is a new request.`] }
        : { subject: `Reembolso liberado — ${head}`, lines: [`Reembolso liberado — ${head}.`, `${i.who?.trim() || "Un gerente"} confirmó que no se hizo ningún reembolso. Un reembolso nuevo es una solicitud nueva.`] };
    case "staff_attached":
      return en
        ? { subject: `Refund matched — ${head}`, lines: [`Refund matched — ${head}.`, `${i.who?.trim() || "A manager"} matched it to the refund Stripe made.`] }
        : { subject: `Reembolso emparejado — ${head}`, lines: [`Reembolso emparejado — ${head}.`, `${i.who?.trim() || "Un gerente"} lo emparejó con el reembolso que hizo Stripe.`] };
    case "staff_dashboard_refund":
      return en
        ? { subject: `Refund made in Stripe — ${head}`, lines: [`Refund made in Stripe — ${head}.`, "It was made outside the app or is not matched to an app request yet."] }
        : { subject: `Reembolso hecho en Stripe — ${head}`, lines: [`Reembolso hecho en Stripe — ${head}.`, "Se hizo fuera de la app o todavía no está emparejado con una solicitud."] };
    case "staff_unmatched_refund": {
      const why = {
        en: { paid_by_other: "It names a request that was already paid by another refund.", never_sent: "It names a request that was never sent.", does_not_match: "It does not match the request it names." },
        es: { paid_by_other: "Nombra una solicitud que ya se pagó con otro reembolso.", never_sent: "Nombra una solicitud que nunca se envió.", does_not_match: "No coincide con la solicitud que nombra." },
      }[L][i.unmatchedCase ?? "does_not_match"];
      return en
        ? { subject: `A refund in Stripe does not match an app request — ${head}`, lines: [`A refund in Stripe does not match an app request — ${head}.`, `${why} Check that the customer was not paid twice.`] }
        : { subject: `Un reembolso en Stripe no coincide con una solicitud — ${head}`, lines: [`Un reembolso en Stripe no coincide con una solicitud — ${head}.`, `${why} Revisa que al cliente no se le pagó dos veces.`] };
    }
    case "staff_late_after_release":
      return en
        ? { subject: `A released refund appeared in Stripe — ${head}`, lines: [`A released refund appeared in Stripe — ${head}.`, "Check that the customer was not paid twice."] }
        : { subject: `Apareció en Stripe un reembolso que se había liberado — ${head}`, lines: [`Apareció en Stripe un reembolso que se había liberado — ${head}.`, "Revisa que al cliente no se le pagó dos veces."] };
    case "staff_reversal": {
      const word = STATUS_WORDS[L][i.statusWord ?? "unknown"];
      const sentence = RECEIPT_SENTENCES[L][i.receiptSentence ?? "r_none"];
      if (i.statusWord === "succeeded") {
        // [FX-5] Success after a withheld receipt or an earlier staff notice started for a non-success status.
        // Only staff get the recovery notice (Juan Q1).
        return en
          ? { subject: `Refund ${word} — ${head}`, lines: [`Refund ${word} — ${head}.`, sentence, "We did not email the customer that it succeeded. Open it in Stripe and tell the customer."] }
          : { subject: `Reembolso ${word} — ${head}`, lines: [`Reembolso ${word} — ${head}.`, sentence, "No le enviamos al cliente ningún correo de que se completó. Ábrelo en Stripe y avísale al cliente."] };
      }
      return en
        ? { subject: `Refund ${word} — ${head}`, lines: [`Refund ${word} — ${head}.`, sentence, "Open it in Stripe and contact the customer."] }
        : { subject: `Reembolso ${word} — ${head}`, lines: [`Reembolso ${word} — ${head}.`, sentence, "Ábrelo en Stripe y contacta al cliente."] };
    }
    case "staff_tell_customer": {
      if (i.tellGroup === "maybe_sent") {
        return en
          ? { subject: `Tell the customer about their refund — ${head}`, lines: [`Tell the customer about their refund — ${head}.`, "We may have sent them an email, but our email service did not confirm it. Tell them yourself so they are not left guessing."] }
          : { subject: `Avísale al cliente de su reembolso — ${head}`, lines: [`Avísale al cliente de su reembolso — ${head}.`, "Puede que le hayamos enviado un correo, pero nuestro servicio de correo no lo confirmó. Avísale tú para que no se quede con la duda."] };
      }
      const words = TELL_REASON_WORDS[L][i.tellReason ?? "who"] ?? TELL_REASON_WORDS[L].who!;
      return en
        ? { subject: `Tell the customer about their refund — ${head}`, lines: [`Tell the customer about their refund — ${head}.`, `We did not email them: ${words}.`] }
        : { subject: `Avísale al cliente de su reembolso — ${head}`, lines: [`Avísale al cliente de su reembolso — ${head}.`, `No le enviamos ningún correo: ${words}.`] };
    }
  }
}

export function renderStaffNotice(i: StaffInput): Rendered {
  const { subject, lines } = staffLines(i);
  const shop = i.shopName?.trim() ? (i.language === "en" ? `Shop: ${i.shopName.trim()}` : `Local: ${i.shopName.trim()}`) : null;
  const linkLabel = i.language === "en" ? "Open the order" : "Abrir el pedido";
  const paras = [...lines, ...(shop ? [shop] : [])];
  const text = paras.join("\n\n") + (i.link ? `\n\n${linkLabel}: ${i.link}` : "");
  const html = paras.map((p) => `<p>${esc(p)}</p>`).join("") + (i.link ? `<p><a href="${esc(i.link)}">${esc(linkLabel)}</a></p>` : "");
  return { subject, html, text };
}

/** The staff link (A-20): the quotes page opens that quote's detail panel and its refund panel. */
export function staffQuoteLink(origin: string | null, quoteId: string | null): string | null {
  if (!origin || !quoteId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(quoteId)) return null;
  return `${origin.replace(/\/+$/, "")}/catering/quotes?quote=${quoteId}`;
}
