/**
 * docs/runbooks/catering-refunds.md, Part B2 (0362) pinned [BB-7] [BB-8] [BB-9]: the sentences CC's rulings require
 * word for word (AA1's OFF guarantee, BB1's narrowed guarantee, Juan's Q1 / Q2), the activation checklist, the
 * residuals and the cited documents.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const runbook = readFileSync("docs/runbooks/catering-refunds.md", "utf8").replace(/\r\n/g, "\n");
const start = runbook.indexOf("\n## Part B2: customer and staff refund email (0362)");
const end = runbook.indexOf("\n## ", start + 5);
const b2 = runbook.slice(start, end === -1 ? undefined : end);
const flat = b2.replace(/\s+/g, " ");

describe("the Part B2 runbook section", () => {
  it("exists, after Part B1 and before the law-book text; the build table names 0362", () => {
    expect(start).toBeGreaterThan(runbook.indexOf("## Part B1: the Stripe mirror (0359)"));
    expect(runbook.indexOf("## Law-book text")).toBeGreaterThan(start);
    expect(runbook).toContain("| Part B2 (this runbook's B2 PR) |");
    expect(runbook).not.toContain("| Parts B2, B3 | Customer refund email, failed / canceled refund handling | Not built.");
  });
  it("Juan's two answers (2026-11-29): no automatic customer email after a failure; ONE reply-to for both shops", () => {
    expect(flat).toContain("Q1: no automatic customer email when a refund fails or is canceled after the receipt went; staff are told to contact the customer.");
    expect(flat).toContain("Q2: ONE reply-to address for both shops (`CATERING_REFUND_REPLY_TO`, a `refund@` mailbox).");
    expect(flat).toContain("CC confirms the exact address with Juan first; no address lives in the repo");
    expect(b2).not.toMatch(/CATERING_REFUND_REPLY_TO__/);
    expect(b2).not.toMatch(/refund@[a-z]/i);
  });
  it("AA1: what notices OFF guarantees, in its words; no ten-second claim", () => {
    expect(flat).toContain("No new send starts once the OFF row commits; a send already started finishes or fails within the run's own time limit (120 seconds). To stop email, record OFF; unsetting env in one deployment does not stop another.");
    expect(flat).not.toMatch(/10 seconds|ten seconds|10 s\b/);
    expect(flat).toContain("What still runs while OFF:");
    expect(flat).toContain("OFF and creates:");
  });
  it("BB1: the narrowed guarantee in one plain sentence, and the UNVERIFIED re-check", () => {
    expect(flat).toContain("B2 notifies on every refund status change it observes, plus every refund that ends failed or canceled; a refund that was briefly \"needs action\" or \"pending\" and came back to \"succeeded\" between two B2 passes may go unseen, and then the customer's receipt stays true.");
    expect(flat).toContain("failed / canceled never change again | — | **UNVERIFIED**");
    expect(flat).toContain("any later sighting of a status other than `succeeded` after a receipt was decided raises the staff notice anyway");
    // [FX-4] CC's narrowed sentence, word for word; [FX-5] the correction the other way
    expect(flat).toContain("**A non-succeeded status that is back to succeeded before its staff notice is sent is not mailed (the receipt was true); it is counted on the inventory**");
    expect(flat).toContain("raises a staff notice \"Refund now succeeded\"");
  });
  it("[FX-1] the purge / fixture cleanup order: control first, then the PARENTS FOR UPDATE before any delete", () => {
    expect(flat).toContain("BEFORE ANY DELETE, the PARENT rows `FOR UPDATE`, each in ONE statement in ascending id: the purged users rows, then their quote rows, then their payment rows");
    expect(flat).toContain("L18-L20");
    expect(runbook.replace(/\s+/g, " ")).toContain("**Lock the parents first** (refund B2 fix round, FX-1)");
  });
  it("[FX-12] [Fable F18] the blip residual; the provider key proved before the turn-on", () => {
    expect(flat).toContain("An OFF / ON blip baselines what exists at the ON instant");
    expect(flat).toContain("**First prove the provider key** with one NON-refund send");
  });
  it("the operator statement and its idempotence; the switch table", () => {
    expect(flat).toContain("select public.catering_refund_notices_set(true);");
    expect(flat).toContain("**Running it again prints `unchanged` and changes nothing**");
    for (const env of ["CATERING_REFUNDS=1", "CATERING_REFUNDS_OBSERVE=1", "CATERING_REFUND_EMAIL_ALLOWLIST", "CATERING_REFUND_STAFF_EMAIL=1", "CATERING_REFUND_REPLY_TO", "digest_delivery_mode"]) {
      expect(flat).toContain(env);
    }
  });
  it("the activation checklist (BB-8): seven steps, never a production refund as proof", () => {
    for (let i = 1; i <= 7; i++) expect(b2).toMatch(new RegExp(`^\\| ${i} \\|`, "m"));
    expect(flat).toContain("**never create a production refund as proof**, never send a live test receipt");
    expect(flat).toContain("`select public.catering_refund_notices_set(false);`");
  });
  it("B3F-11 B3 rollout and rollback require redeploy and coordinated readiness verification", () => {
    const digest = b2.split("### Daily staff refund digest (B3, 0364)")[1]?.split("### B2.1")[0] ?? "";
    expect(digest).toMatch(/first complete scan.*both shops[\s\S]*Tuesday's digest still covers Monday[\s\S]*Wednesday's digest can be the first B3 run/);
    expect(digest).toContain("sets `CATERING_REFUND_DIGEST=1` and redeploys the serving environment");
    expect(digest).toContain("unsets `CATERING_REFUND_DIGEST` and redeploys the serving environment");
    expect(digest).toContain("The first digest run on that deployment");
    expect(digest).not.toContain("restore the legacy report on the next run");
    expect(digest).toMatch(/re-emits a pinned function body.*fingerprint/);
    expect(digest).toContain("verify both the digest reader and B1's create readiness gate on sim");
    expect(digest).toContain("make the digest unavailable and block refund creation even with the digest switch off");
    expect(digest).toContain("without issuing a production refund");
  });
  it("the residuals (BB-9) in plain words", () => {
    for (const r of ["A refund can fail at Stripe days after the customer was told it was sent", "A refund created before notices were ON is never emailed",
      "\"Sent\" means our email service accepted it", "After OFF, a send already started can still finish (or fail) for up to 120 seconds",
      "A customer whose address or payer changes after the receipt was decided gets no receipt; staff are told at once"]) {
      expect(flat).toContain(r);
    }
  });
  it("cites what it relies on, with the copy's sha256", () => {
    for (const u of ["docs.stripe.com/api/refunds/object", "docs.stripe.com/refunds", "resend.com/docs/api-reference/errors",
      "resend.com/docs/dashboard/emails/idempotency-keys", "vercel.com/docs/functions/configuring-functions/duration"]) expect(flat).toContain(u);
    for (const h of ["2e67733c", "c7ee7785", "8113070f", "226f42ff"]) expect(flat).toContain(h);
    expect(flat).not.toMatch(/delivered|entregó|email provider/i);
  });
});
