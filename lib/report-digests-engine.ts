/**
 * Report digests — the ORCHESTRATION (no direct I/O: everything goes through DigestIO, which
 * lib/report-digests.ts builds over the service-role client, Resend and the audit log). Kept apart
 * so the idempotency, fallback and watch behaviour is unit-testable against an in-memory store.
 *
 * THE IDEMPOTENCY LAW. One digest per recipient × kind × business day × revision × mode, enforced
 * by 0220's partial unique index, not by reasoning: sendOnce INSERTs a 'claimed' row first; the
 * loser of a double cron fire / retry gets "duplicate" and logs skipped/already_sent.
 *
 * SEND-ONCE ACROSS THE PROVIDER'S 24 h KEY WINDOW (Astra r2 P1, CC ruling r3). Resend keeps an
 * Idempotency-Key for only 24 h, so the key alone cannot stop a late retry from sending twice.
 * The send log therefore carries the provider outcome itself:
 *   1. first_attempt_at + idempotency_key are written BEFORE the provider is called. A claim without
 *      them never reached the provider, and only such a claim may be released by the stale sweep.
 *   2. When the provider ACCEPTS, provider_message_id + sent_at are written as their own update,
 *      and only then is the row finished. A row with a provider_message_id is NEVER resent: if the
 *      finish failed, the sweep reconciles it to sent.
 *   3. A timeout / transport error / no response is AMBIGUOUS: the row keeps the key as
 *      'ambiguous' and is retried with the SAME key only while now - first_attempt_at < 23 h. After
 *      that it becomes 'failed_ambiguous' — never resent automatically — and digest-watch alerts.
 *   4. A refusal or error on ANY call after the attempt is recorded keeps the row ambiguous with its
 *      ORIGINAL first_attempt_at (r4): a refusal of one call proves nothing about an earlier one.
 *      'failed' — the only state that releases the key — is reserved for claims that never reached
 *      the provider. A recorded provider_message_id always wins: claimed or ambiguous → sent.
 *   5. Ambiguous retries take the same lock as fresh sends (ambiguous → claimed, guarded).
 *
 * LABOR MONEY (digests round 3, PR 4; behind DIGEST_LABOR_MONEY, `io.laborMoney` present only with the switch on).
 * ONE pre-load before the first compose (`Run.preload`, the runner in lib/preload-runner.ts): who is due → phase 0, the
 * ordinary facts FIRST (so the digest's own Toast pull is over; a budget of 45 s per business day; each shop's days one
 * at a time) → one budget of 20 s → the GM settings → each due recipient's business access (pure) → the hourly facts →
 * the role facts → the seal. Composing reads nothing and waits for nothing, so no email depends on the order of
 * recipients or on a read its recipient cannot see. The pre-load never fails a run. With the switch off none of it
 * runs: the ordinary facts load at compose and every call is what it was.
 */
import {
  AMBIGUOUS_RETRY_HOURS,
  DIGEST_KINDS,
  DIGEST_STALE_CLAIM_MINUTES,
  decideCatering,
  decideUnified,
  digestWatchAt,
  etClock,
  addDays,
  expectedDeliveries,
  missingDeliveries,
  resolveDigestRecipients,
  roleLevel,
  tickBusinessDays,
  unifiedFallbackAt,
  type DigestDirectory,
  type DigestKind,
  type DigestSettings,
  type DigestSkipReason,
  type ResolvedRecipient,
  type SendLogRow,
} from "@/lib/report-digests-shared";
import {
  renderCateringDigest,
  renderShopDigest,
  renderUnifiedDigest,
  type CateringFacts,
  type Envelope,
  type ShopDayFacts,
} from "@/lib/report-digests-compose";
import {
  PACKAGE_KINDS,
  packageKindFor,
  periodicPackageDue,
  resolvePackageRecipients,
  type ComposedSend,
  type EmailAttachment,
  type PackageIO,
  type PackageKind,
  type PackageRecipientRow,
} from "@/lib/report-package-shared";
import type { PackageCadence } from "@/lib/report-recipients-shared";
import { NO_ACCESS_VIEWER, type LinkViewer } from "@/lib/report-digests-links";
import { digestAccessFor, digestCan, type DigestCapability, type DigestDelivery } from "@/lib/report-digests-access-shared";
import type { BusinessAccess } from "@/lib/business-access-shared";
import { definePreload, preloadValue, REAL_PRELOAD_TIMERS, type PreloadPhase, type PreloadPiece, type PreloadResults } from "@/lib/preload-runner";
import {
  LABOR_HOURLY_CAP_MS, LABOR_PRELOAD_BUDGET_MS, LABOR_ROLE_CAP_MS, LABOR_SETTINGS_CAP_MS, LABOR_SETTINGS_KEY, ORDINARY_FACTS_BUDGET_MS_PER_DAY,
  laborBusinessAccess, laborClosingKey, laborHourlyKey, laborMoneyStore, laborRolesKey,
  type GmSettingsResult, type HourlyLaborFacts, type LaborMoneyIO, type LaborMoneyStore,
} from "@/lib/report-digests-labor-shared";
export type { ComposedSend, EmailAttachment, PackageIO };

/** Everything the send log keys: the three digests and (exports PR) the three package cadences. */
export type SendKind = DigestKind | PackageKind;

export type DeliveryMode = "preview" | "live";

export interface ClaimRow {
  kind: SendKind; business_day: string; recipient_ref: string; location_id: string | null;
  revision: number; mode: DeliveryMode;
}

export type SendOutcome = "claimed" | "sent" | "failed" | "ambiguous" | "failed_ambiguous";

export interface SendStore {
  /** INSERT outcome='claimed'. "duplicate" = the unique index refused it (23505). Throws on any other error. */
  claim(row: ClaimRow): Promise<{ id: string } | "duplicate">;
  /**
   * The retry lock: ambiguous → claimed, guarded on outcome='ambiguous' AND provider_message_id IS
   * NULL. first_attempt_at is kept; attempted_at restarts the stale clock. false = not ours.
   */
  reclaim(id: string, patch: { attempted_at: string }, observed: { attempted_at: string }): Promise<boolean>;
  /** Recorded immediately BEFORE the first provider call (guarded: outcome claimed, no attempt yet). */
  markAttempt(id: string, patch: { first_attempt_at: string; idempotency_key: string }): Promise<boolean>;
  /** The provider accepted: its OWN write, before finish (guarded: outcome claimed | ambiguous). */
  recordAccepted(id: string, patch: { provider_message_id: string; sent_at: string }): Promise<boolean>;
  /**
   * Transition, guarded on the row's current outcome being one of `from`. false = not transitioned.
   * guard.noMessageId: only if provider_message_id IS NULL (never freeze or re-ambiguate a delivery).
   * guard.neverAttempted: only if first_attempt_at IS NULL (the ONLY way to reach the releasing `failed`).
   */
  finish(id: string, from: SendOutcome[], patch: { outcome: Exclude<SendOutcome, "claimed">; error?: string | null; content_sha?: string | null }, guard?: FinishGuard): Promise<boolean>;
  skip(row: ClaimRow & { skip_reason: DigestSkipReason }): Promise<void>;
}

/**
 * Compare-and-set guards for the sweep and the retry lock (Astra r4 P2). Every recovery UPDATE is
 * pinned to the row VERSION the caller observed (its attempted_at), and a stale recovery also to a
 * database-side staleness predicate — so a tick working from an old snapshot can never reset a
 * claim another tick has just (re)taken. Zero rows = someone else owns it: skip.
 */
export interface FinishGuard {
  /** provider_message_id IS NULL. */
  noMessageId?: boolean;
  /** first_attempt_at IS NULL (the ONLY way to the releasing `failed`). */
  neverAttempted?: boolean;
  /** attempted_at = this exact value (the version the caller read). */
  observedAttemptedAt?: string;
  /** attempted_at < this instant (the row is genuinely stale in the database). */
  staleBefore?: string;
}

export interface DigestAlert {
  kind: SendKind | "all"; day: string; detector: "digest-watch" | "digest-send" | "digest-preview";
  missing?: string[]; error?: string; ref?: string;
}

export interface DigestIO {
  now: Date;
  baseUrl: string;
  /**
   * Where preview mode delivers every digest: Juan's OWN account email, resolved from the users
   * table (the single active CGS). null = unresolvable → preview FAILS CLOSED (nothing is sent).
   * No env-var fallback (Astra P2: an alert address is not an identity).
   */
  previewRecipient(): Promise<string | null>;
  settings(): Promise<DigestSettings>;
  directory(): Promise<{ dir: DigestDirectory; locations: Array<{ id: string; name: string }> }>;
  /** Every send-log row for these business days, including id / first_attempt_at / provider_message_id. */
  sendLog(days: string[]): Promise<SendLogRow[]>;
  /** day → set of location ids whose closing is finalized (confirmed | incomplete_confirmed | auto_finalized). */
  finalizedClosings(days: string[]): Promise<Map<string, Set<string>>>;
  /**
   * `onSource` (digests round 3, PR 4, CC addendum A4-2): passed ONLY in a labor-money run. The loader hands back its
   * SOURCE promise through it, synchronously: the part of the load that can still be WRITING (the digest's own Toast
   * pull) after the facts promise itself has settled or rejected. It never rejects, and it says whether the write's
   * outcome is KNOWN (`FactsSource`). A loader that does not call it has no such part.
   */
  shopFacts(location: { id: string; name: string }, day: string, onSource?: (source: Promise<FactsSource>) => void): Promise<ShopDayFacts>;
  cateringFacts(today: string): Promise<CateringFacts>;
  /** When refund reporting is enabled, these facts belong to the recipient's resolved shops. */
  cateringRefunds?(today: string, scope: readonly (string | null)[]): Promise<Pick<CateringFacts, "refundsYesterday" | "refundDigest">>;
  /**
   * Labor money (digests round 3, PR 4): present ONLY with the switch on (`digestLaborMoneyEnabled`). Absent = no
   * pre-load, no labor-money read, no settings read, no new line; the ordinary facts load at compose as they always did.
   */
  laborMoney?: LaborMoneyIO;
  store: SendStore;
  /** idempotencyKey is passed to the provider (Resend Idempotency-Key, kept 24 h by the provider). */
  sendEmail(input: { to: string; subject: string; html: string; text: string; idempotencyKey: string; attachments?: EmailAttachment[] }): Promise<{ id: string } | { error: string; code?: string }>;
  sha(content: string): string;
  /** Ops alert, claimed once per detector × kind × ET day. true = this call sent it. Never throws. */
  alert(a: DigestAlert): Promise<boolean>;
  /** Exports PR: the scheduled CSV/PDF package, sent through THIS engine's send-once path. Absent = no package sends. */
  packages?: PackageIO;
  /** One digest.run audit row. Never throws. */
  recordRun(summary: DigestRunSummary): Promise<void>;
}

export interface KindCounts { sent: number; skipped: number; failed: number; ambiguous: number }
export interface DigestRunSummary {
  trigger: "tick" | "closing";
  mode: DeliveryMode | "off";
  counts: Record<SendKind, KindCounts>;
  /** Claims released by the sweep (they never reached the provider). */
  staleClaims: number;
  /** Claims with a recorded provider_message_id reconciled to sent by the sweep (no resend). */
  reconciled: number;
  /** Ambiguous claims past the 23 h window, frozen as failed_ambiguous and alerted. */
  ambiguousExpired: number;
  alerts: number;
}

/**
 * The provider idempotency key: one email per recipient × kind × business day × revision (plus the
 * delivery mode and, for a per-shop digest, the shop — each is a different email by design).
 */
export function digestIdempotencyKey(row: ClaimRow): string {
  return ["co-digest", row.mode, row.kind, row.business_day, `r${row.revision}`, row.recipient_ref, row.location_id ?? "all"].join("/");
}

/**
 * Was the provider's answer definitive? Resend answering with a named error is a refusal — EXCEPT
 * the ones that do not prove the email was not sent (a concurrent request on the same key, or a
 * provider-side 5xx). A transport error, a timeout or a missing id carries no code: ambiguous.
 */
const AMBIGUOUS_CODES = new Set(["concurrent_idempotent_requests", "application_error", "internal_server_error"]);
export function classifyProviderResult(res: { id: string } | { error: string; code?: string }): "accepted" | "reconcile" | "refused" | "ambiguous" {
  if (!("error" in res)) return res.id ? "accepted" : "ambiguous";
  if (res.code === "invalid_idempotent_request") return "reconcile";
  if (!res.code || AMBIGUOUS_CODES.has(res.code)) return "ambiguous";
  return "refused";
}

function emptyCounts(): Record<SendKind, KindCounts> {
  const c = () => ({ sent: 0, skipped: 0, failed: 0, ambiguous: 0 });
  return { gm_shop: c(), unified: c(), catering: c(), package_daily: c(), package_weekly: c(), package_monthly: c() };
}

const HOUR = 3_600_000;

/**
 * What a shop-day load's SOURCE (its Toast pull) reports when it has settled (A4-2; post-build review, Astra R3).
 * `writeUncertain` = a write was attempted and its outcome is not known (the pull failed or hit its deadline: the HTTP
 * request was aborted at the client, and whether the database still commits it is not known). Then nothing may be
 * certified in this run: no labor money.
 * `notConnected` (fix round 2, CC ruling D-4) = the shop has no Toast connection, so no pull was attempted and nothing
 * was written (`writeUncertain` is false): labor money is NOT APPLICABLE to that shop and day. It withholds nothing
 * from any other shop; no labor-money fact is read for it; its own line says it is not connected.
 */
export interface FactsSource { writeUncertain: boolean; notConnected?: boolean }

/** What a run is about to send, decided from the finalized closings and the clock alone (no I/O). */
export interface RunPlan {
  /** The run's business days, in the order the sends visit them. */
  days: string[];
  /** The shop digests: one per finalized shop and day. */
  shops: Array<{ day: string; location: { id: string; name: string } }>;
  /** The days whose unified digest is due. */
  unified: string[];
  /** The catering digest's day when it is due, else null. */
  catering: string | null;
}

/** One email this run will go on to compose (`Run.willCompose`). */
interface DueSend { kind: DigestKind; day: string; locationId: string | null; recipient: ResolvedRecipient; viewer: LinkViewer }

const FULL_LABOR_ROLES: ReadonlySet<string> = new Set(["moo", "owner", "cgs"]);

class Run {
  readonly summary: DigestRunSummary;
  private readonly log: SendLogRow[];
  private readonly facts = new Map<string, Promise<ShopDayFacts>>();
  /** A4-2: each shop-day's SOURCE promise (the part that may still be writing: the digest's own Toast pull). */
  private readonly sources = new Map<string, Promise<FactsSource>>();
  private readonly cateringMemo = new Map<string, Promise<CateringFacts>>();
  private readonly refundMemo = new Map<string, ReturnType<NonNullable<DigestIO["cateringRefunds"]>>>();
  /** D-4: the shop-days (`shop|day`) whose SOURCE said the shop has no Toast connection. Written in phase 0 only. */
  private readonly laborNotConnected = new Set<string>();
  /**
   * A labor-money run's sealed result (digests round 3, PR 4): the read-only store, each due recipient's business
   * access as decided BEFORE any fact was read, and the last finished business day. null = not a labor-money run:
   * no labor-money line is composed and no business link is offered.
   */
  private labor: { store: LaborMoneyStore; access: ReadonlyMap<string, BusinessAccess>; finishedThrough: string } | null = null;

  constructor(
    readonly io: DigestIO,
    readonly previewTo: string | null,
    readonly settings: DigestSettings,
    readonly mode: DeliveryMode,
    readonly dir: DigestDirectory,
    readonly locations: Array<{ id: string; name: string }>,
    log: SendLogRow[],
    trigger: "tick" | "closing",
  ) {
    this.log = [...log];
    this.summary = { trigger, mode, counts: emptyCounts(), staleClaims: 0, reconciled: 0, ambiguousExpired: 0, alerts: 0 };
  }

  get didWork(): boolean {
    return this.summary.alerts > 0 || this.summary.staleClaims > 0 || this.summary.reconciled > 0 || this.summary.ambiguousExpired > 0 ||
      [...DIGEST_KINDS, ...PACKAGE_KINDS].some((k) => { const c = this.summary.counts[k]; return c.sent + c.skipped + c.failed + c.ambiguous > 0; });
  }

  logFor(kind: SendKind, day: string): SendLogRow[] {
    return this.log.filter((r) => r.kind === kind && r.business_day === day && r.mode === this.mode);
  }

  private rowsFor(kind: SendKind, day: string, ref: string, locationId: string | null): SendLogRow[] {
    return this.logFor(kind, day).filter((r) => r.recipient_ref === ref && (r.location_id ?? null) === locationId && r.revision === 1);
  }

  /** Sent, in flight, or frozen for a human: never touched again automatically. */
  private settled(kind: SendKind, day: string, ref: string, locationId: string | null): boolean {
    // An ambiguous row past its 23 h window is settled too (frozen by the sweep, never re-claimed).
    return this.rowsFor(kind, day, ref, locationId).some((r) => r.outcome === "sent" || r.outcome === "claimed" || r.outcome === "failed_ambiguous" ||
      (r.outcome === "ambiguous" && (!r.first_attempt_at || this.io.now.getTime() - Date.parse(r.first_attempt_at) >= AMBIGUOUS_RETRY_HOURS * HOUR)));
  }

  /** An ambiguous attempt still inside the 23 h same-key retry window. */
  private retryable(kind: SendKind, day: string, ref: string, locationId: string | null): SendLogRow | undefined {
    return this.rowsFor(kind, day, ref, locationId).find((r) => r.outcome === "ambiguous" && !!r.id && !!r.first_attempt_at &&
      this.io.now.getTime() - Date.parse(r.first_attempt_at) < AMBIGUOUS_RETRY_HOURS * HOUR);
  }

  private skippedAlready(kind: SendKind, day: string, ref: string, locationId: string | null, reason: DigestSkipReason): boolean {
    return this.rowsFor(kind, day, ref, locationId).some((r) => r.outcome === "skipped" && r.skip_reason === reason);
  }

  private push(row: ClaimRow, outcome: string, extra: Partial<SendLogRow> = {}): SendLogRow {
    const entry: SendLogRow = { ...row, outcome, skip_reason: null, attempted_at: this.io.now.toISOString(), ...extra };
    this.log.push(entry);
    return entry;
  }

  /**
   * Who a digest is composed for, for its deep links: the recipient's real role and ACTIVE memberships
   * from this run's directory (the same rows the session's locations come from). Unknown or inactive =
   * no access, so no gated link is ever offered to someone the app would refuse. Links only: this never
   * changes who receives what.
   */
  viewerFor(r: ResolvedRecipient): LinkViewer {
    const u = this.dir.users.find((x) => x.id === r.userId);
    if (!u || !u.active) return NO_ACCESS_VIEWER;
    const active = new Set(this.dir.locationIds);
    const locations = [...new Set(this.dir.memberships.filter((m) => m.userId === u.id && active.has(m.locationId)).map((m) => m.locationId))];
    return { role: u.role, level: roleLevel(u.role), locations };
  }

  shopFacts(location: { id: string; name: string }, day: string): Promise<ShopDayFacts> {
    const key = `${location.id}|${day}`;
    let p = this.facts.get(key);
    if (!p) {
      if (this.io.laborMoney) {
        // A labor-money run also keeps the load's SOURCE promise (A4-2); the loader hands it back synchronously.
        const got: { source: Promise<FactsSource> | null } = { source: null };
        p = this.io.shopFacts(location, day, (source) => { got.source = source; });
        // A loader with no source part: the facts promise itself is all there is, and it wrote nothing.
        const noWrite: FactsSource = { writeUncertain: false };
        this.sources.set(key, got.source ?? p.then(() => noWrite, () => noWrite));
      } else {
        p = this.io.shopFacts(location, day);
      }
      this.facts.set(key, p);
    }
    return p;
  }

  /** The catering facts of a day, loaded once per run (the same promise for every recipient and for phase 0). */
  cateringFacts(day: string): Promise<CateringFacts> {
    let p = this.cateringMemo.get(day);
    if (!p) { p = this.io.cateringFacts(day); this.cateringMemo.set(day, p); }
    return p;
  }

  /**
   * WILL this run go on to compose this email? The ONE predicate behind the pre-load's due list and `sendOnce`
   * (plan §15.2.4, Astra N2; CC addendum O-N7): not settled, no skip, and no retryable row that already holds a
   * provider acceptance (that one reconciles without composing). PURE: it changes nothing and logs nothing; the skip
   * log and the reconcile stay in `sendOnce`. A due recipient may still not be composed in three cases, each of which
   * costs a read and sends nothing: another run already holds a fresh claim, a reclaim loses to another run, or the
   * claim itself fails. No recipient is ever composed who was not due.
   */
  willCompose(kind: SendKind, day: string, r: ResolvedRecipient, locationId: string | null): boolean {
    if (this.settled(kind, day, r.ref, locationId)) return false;
    if (r.skip) return false;
    return !this.retryable(kind, day, r.ref, locationId)?.provider_message_id;
  }

  /**
   * Which digest an email is and the shops THIS email delivers (the digest-only grants of Juan 2026-11-27 and the
   * labor-money capabilities both need it). The shops are the recipient's authorized scope already narrowed by any
   * override (`r.locationIds`); a per-shop email (the shop digest) delivers one shop, so it carries only that shop: a
   * GM of two shops gets no grant for shop B inside shop A's email. A package send carries no delivery.
   */
  private deliveryFor(kind: SendKind, r: ResolvedRecipient, locationId: string | null): DigestDelivery | null {
    const digestKind = (DIGEST_KINDS as readonly SendKind[]).includes(kind) ? (kind as DigestKind) : null;
    return digestKind ? { kind: digestKind, shops: locationId === null ? r.locationIds : r.locationIds.filter((id) => id === locationId) } : null;
  }

  /**
   * The sweep, BEFORE any send (every mode, every loaded day). CC's state machine (r4): once an
   * attempt is recorded a row ends only as `sent` (a provider_message_id exists, from ANY attempt)
   * or `failed_ambiguous` (23 h after first_attempt_at with no id). `failed` — the only state that
   * releases the key — is reserved for claims that never reached the provider.
   *   claimed|ambiguous + provider_message_id → sent (reconciled first, ALWAYS: no provider call)
   *   claimed, stale, no attempt recorded     → failed/stale_claim (never reached the provider)
   *   claimed, stale, attempt recorded        → ambiguous (outcome unknown; first_attempt_at kept)
   *   ambiguous, no id, first_attempt_at ≥ 23 h ago → failed_ambiguous + digest-watch alert
   */
  async sweep(): Promise<void> {
    const now = this.io.now.getTime();
    for (const r of this.log) {
      if (!r.id) continue;
      if ((r.outcome === "claimed" || r.outcome === "ambiguous") && r.provider_message_id) {
        if (await this.io.store.finish(r.id, ["claimed", "ambiguous"], { outcome: "sent", error: "reconciled: provider accepted (message id recorded before finish)" }, { observedAttemptedAt: r.attempted_at })) {
          r.outcome = "sent"; this.summary.reconciled++;
        }
        continue;
      }
      const staleBefore = new Date(now - DIGEST_STALE_CLAIM_MINUTES * 60_000).toISOString();
      const stale = r.outcome === "claimed" && now - Date.parse(r.attempted_at) > DIGEST_STALE_CLAIM_MINUTES * 60_000;
      if (stale && !r.first_attempt_at) {
        if (await this.io.store.finish(r.id, ["claimed"], { outcome: "failed", error: "stale_claim" }, { neverAttempted: true, observedAttemptedAt: r.attempted_at, staleBefore })) {
          r.outcome = "failed"; this.summary.staleClaims++;
        }
        continue;
      }
      if (stale && r.first_attempt_at) {
        // Compare-and-set on the observed version: if another tick has re-taken this claim since our
        // snapshot (attempted_at moved), this is a no-op and we leave the row alone for this run.
        if (await this.io.store.finish(r.id, ["claimed"], { outcome: "ambiguous", error: "stale_claim_after_attempt" }, { noMessageId: true, observedAttemptedAt: r.attempted_at, staleBefore })) r.outcome = "ambiguous";
        else { r.outcome = "claimed"; continue; }
      }
      if (r.outcome === "ambiguous" && r.first_attempt_at && now - Date.parse(r.first_attempt_at) >= AMBIGUOUS_RETRY_HOURS * HOUR) {
        if (await this.io.store.finish(r.id, ["ambiguous"], { outcome: "failed_ambiguous", error: "ambiguous_past_provider_key_window" }, { noMessageId: true, observedAttemptedAt: r.attempted_at })) {
          r.outcome = "failed_ambiguous"; this.summary.ambiguousExpired++;
          if (await this.io.alert({ kind: r.kind as SendKind, day: r.business_day, detector: "digest-watch", ref: r.recipient_ref, error: "failed_ambiguous: delivery unknown after 23 h; not resent — decide by hand" })) this.summary.alerts++;
        }
      }
    }
  }

  /** Log a deliberate non-send once per (recipient, kind, day, location, reason). */
  async skip(kind: SendKind, day: string, r: ResolvedRecipient, locationId: string | null, reason: DigestSkipReason): Promise<void> {
    if (this.settled(kind, day, r.ref, locationId) || this.retryable(kind, day, r.ref, locationId) || this.skippedAlready(kind, day, r.ref, locationId, reason)) return;
    const row: ClaimRow = { kind, business_day: day, recipient_ref: r.ref, location_id: locationId, revision: 1, mode: this.mode };
    await this.io.store.skip({ ...row, skip_reason: reason });
    this.push(row, "skipped", { skip_reason: reason });
    this.summary.counts[kind].skipped++;
  }

  /**
   * Claim (fresh) or re-claim (an ambiguous row) → compose → record attempt → send → record.
   * Never throws for a send problem. Both paths take the SAME lock: the row must be ours in state
   * `claimed` before the provider is called — a fresh INSERT (unique index) or the guarded
   * ambiguous → claimed transition (no message id, first_attempt_at kept). Two ticks can never both
   * call the provider for one key.
   */
  async sendOnce(kind: SendKind, day: string, r: ResolvedRecipient, locationId: string | null, compose: (env: Envelope) => Promise<ComposedSend> | ComposedSend): Promise<"sent" | "skipped" | "failed" | "ambiguous" | "not_due"> {
    // Read BEFORE anything below changes the log (the claim makes the row "settled"). The branches below are the same
    // three tests with their side effects (the skip log, the reconcile); `due` only pins that they agree (O-N7).
    const due = this.willCompose(kind, day, r, locationId);
    if (this.settled(kind, day, r.ref, locationId)) return "not_due";
    const resumed = this.retryable(kind, day, r.ref, locationId);
    if (r.skip && !resumed) { await this.skip(kind, day, r, locationId, r.skip); return "skipped"; }
    const row: ClaimRow = { kind, business_day: day, recipient_ref: r.ref, location_id: locationId, revision: 1, mode: this.mode };
    const key = digestIdempotencyKey(row);
    let entry: SendLogRow;
    if (resumed) {
      // Reconcile before any retry: a recorded acceptance is a delivery (no provider call).
      if (resumed.provider_message_id) {
        if (await this.io.store.finish(resumed.id!, ["ambiguous", "claimed"], { outcome: "sent", error: "reconciled: provider accepted (message id recorded before finish)" })) {
          resumed.outcome = "sent"; this.summary.reconciled++;
        }
        return "not_due";
      }
      // Eligibility is re-checked on every retry: a recipient disabled, deactivated or narrowed out
      // since the ambiguous attempt is never sent to again. The ambiguous row stays as it is, so a
      // late provider acceptance still reconciles and the 23 h expiry still freezes it + alerts.
      if (r.skip) return "not_due";
      let locked = false;
      const takenAt = this.io.now.toISOString();
      try { locked = await this.io.store.reclaim(resumed.id!, { attempted_at: takenAt }, { attempted_at: resumed.attempted_at }); } catch { locked = false; }
      if (!locked) return "not_due"; // another tick holds it, or it was reconciled meanwhile
      resumed.outcome = "claimed";
      resumed.attempted_at = takenAt;
      entry = resumed;
    } else {
      const claim = await this.io.store.claim(row);
      if (claim === "duplicate") {
        // Someone else (a double fire, the closing hook) owns this send. Logged, never re-sent.
        await this.io.store.skip({ ...row, skip_reason: "already_sent" });
        this.push(row, "skipped", { skip_reason: "already_sent" });
        this.summary.counts[kind].skipped++;
        return "skipped";
      }
      entry = this.push(row, "claimed", { id: claim.id });
    }
    const id = entry.id!;
    const alertSend = async (error: string) => {
      if (await this.io.alert({ kind, day, detector: "digest-send", ref: r.ref, error: error.slice(0, 300) })) this.summary.alerts++;
    };
    /** After an attempt exists, every non-delivery ends here: ambiguous, ORIGINAL first_attempt_at, key held. */
    const backToAmbiguous = async (why: string) => {
      try {
        if (await this.io.store.finish(id, ["claimed"], { outcome: "ambiguous", error: why.slice(0, 500) }, { noMessageId: true })) entry.outcome = "ambiguous";
      } catch { /* stays claimed with an attempt → the sweep marks it ambiguous */ }
    };

    // Compose BEFORE a FRESH attempt is recorded: a compose failure never reached the provider.
    let mail: ComposedSend;
    try {
      // The viewer is built ONCE per send; links and data gates both come from it. An unresolvable
      // recipient is NO_ACCESS_VIEWER, whose access can do nothing.
      // No recipient is ever composed who was not due when its send began (never reached: the branches above are the
      // same tests). Thrown inside this try, so it would end as any compose failure does.
      if (!due) throw new Error("not_due_at_compose");
      const base = this.viewerFor(r);
      // A digest send carries its delivery (`deliveryFor`). A package send carries none, so it gets no digest-only grant.
      const digest = this.deliveryFor(kind, r, locationId);
      // Labor money (PR 4): only the shop and unified digests of a labor-money run, and only what the run decided for
      // this recipient BEFORE any fact was read. Missing from the map = none; nothing is ever read here.
      const money = this.labor && (kind === "gm_shop" || kind === "unified") ? this.labor : null;
      const business = money?.access.get(r.ref) ?? null;
      const viewer: LinkViewer = money && business ? { ...base, business: { access: business, finishedThrough: money.finishedThrough, enabled: true } } : base;
      const env: Envelope = {
        language: r.language, baseUrl: this.io.baseUrl, viewer, access: digestAccessFor(viewer, digest, business),
        // The store goes only to a recipient the run decided an access for: everyone else's envelope is exactly what it
        // is with the switch off (no store, no business access, no business link).
        ...(money && business ? { laborMoney: money.store } : {}),
        previewFor: this.mode === "preview" ? { name: r.name, email: r.email } : null,
      };
      mail = await compose(env);
    } catch (e) {
      const msg = `compose: ${e instanceof Error ? e.message : String(e)}`;
      if (resumed) {
        await backToAmbiguous(msg);
        this.summary.counts[kind].ambiguous++;
      } else if (await this.io.store.finish(id, ["claimed"], { outcome: "failed", error: msg.slice(0, 500) }, { neverAttempted: true })) {
        entry.outcome = "failed"; this.summary.counts[kind].failed++;
      }
      await alertSend(msg);
      return resumed ? "ambiguous" : "failed";
    }
    const sha = this.io.sha(mail.html);

    if (!resumed) {
      // The attempt is on the row BEFORE the provider sees it. No record → no send.
      let marked = false;
      const at = this.io.now.toISOString();
      try { marked = await this.io.store.markAttempt(id, { first_attempt_at: at, idempotency_key: key }); } catch { marked = false; }
      if (!marked) {
        await alertSend("attempt_unrecorded: not sent; the claim is released by the stale sweep");
        return "failed";
      }
      entry.first_attempt_at = at;
    }

    const to = this.mode === "preview" ? this.previewTo! : r.email!;
    let res: { id: string } | { error: string; code?: string };
    try {
      res = await this.io.sendEmail({ to, subject: mail.subject, html: mail.html, text: mail.text, idempotencyKey: key, ...(mail.attachments ? { attachments: mail.attachments } : {}) });
    } catch (e) {
      res = { error: e instanceof Error ? e.message : String(e) };
    }
    const verdict = classifyProviderResult(res);

    if (verdict === "accepted" || verdict === "reconcile") {
      if (verdict === "accepted") {
        // The provider's id is persisted FIRST, on its own. From here this row can only become sent.
        const messageId = (res as { id: string }).id;
        try {
          if (await this.io.store.recordAccepted(id, { provider_message_id: messageId, sent_at: this.io.now.toISOString() })) entry.provider_message_id = messageId;
        } catch { /* the finish below, or the sweep, settles it */ }
      }
      let finished = false;
      try {
        finished = await this.io.store.finish(id, ["claimed"], {
          outcome: "sent", content_sha: sha,
          error: verdict === "reconcile" ? "reconciled: provider already accepted this idempotency key" : null,
        });
      } catch { finished = false; }
      if (!finished) {
        await alertSend(`finish_unrecorded:sent${entry.provider_message_id ? " (message id recorded; the sweep reconciles it)" : ""}`);
        return "sent";
      }
      entry.outcome = "sent";
      this.summary.counts[kind].sent++;
      return "sent";
    }

    // Refused or ambiguous: the provider WAS reached (an attempt is recorded), so a refusal of THIS
    // call proves nothing about an earlier one. The row stays ambiguous with its original
    // first_attempt_at and keeps the key; it is retried with the same key inside the 23 h window,
    // then frozen as failed_ambiguous. It never becomes `failed` (r4 rule).
    const error = ("error" in res ? res.error : "") || "send_failed";
    await backToAmbiguous(`${verdict}: ${error}`);
    if (verdict === "refused") this.summary.counts[kind].failed++;
    else this.summary.counts[kind].ambiguous++;
    await alertSend(`${verdict}: ${error}`);
    return verdict === "refused" ? "failed" : "ambiguous";
  }

  // ── labor money: the pre-load (digests round 3, PR 4) ───────────────────────────────────

  /** Every email this run will go on to compose, in the order the sends visit them. No I/O. */
  private dueSends(plan: RunPlan): DueSend[] {
    const out: DueSend[] = [];
    const add = (kind: DigestKind, day: string, locationId: string | null, recipients: ResolvedRecipient[]) => {
      for (const r of recipients) if (this.willCompose(kind, day, r, locationId)) out.push({ kind, day, locationId, recipient: r, viewer: this.viewerFor(r) });
    };
    for (const day of plan.days) {
      for (const { location } of plan.shops.filter((x) => x.day === day)) {
        add("gm_shop", day, location.id, resolveDigestRecipients("gm_shop", this.dir).filter((x) => x.locationIds.includes(location.id)));
      }
      if (plan.unified.includes(day)) add("unified", day, null, resolveDigestRecipients("unified", this.dir));
    }
    if (plan.catering !== null) add("catering", plan.catering, null, resolveDigestRecipients("catering", this.dir));
    return out;
  }

  /**
   * The business access of every due recipient of a shop or unified digest, by recipient ref. A PURE function of what
   * phase A sealed and the due list (Opus N4): MoO / Owner / CGS everything; a GM what the settings hold, and NOTHING
   * when they were not read, did not finish or could not be read; anyone else nothing.
   */
  private laborAccess(due: readonly DueSend[], sealed: PreloadResults): Map<string, BusinessAccess> {
    const settings = preloadValue<GmSettingsResult>(sealed, LABOR_SETTINGS_KEY);
    const out = new Map<string, BusinessAccess>();
    for (const d of due) {
      if (d.kind !== "gm_shop" && d.kind !== "unified") continue;
      const access = laborBusinessAccess(d.viewer.role, settings);
      if (access) out.set(d.recipient.ref, access);
    }
    return out;
  }

  /** The (shop, day) pairs for which at least one due recipient holds `capability`, in a stable order. */
  private laborHolders(due: readonly DueSend[], access: ReadonlyMap<string, BusinessAccess>, capability: DigestCapability): Array<{ locationId: string; day: string }> {
    const seen = new Set<string>();
    const out: Array<{ locationId: string; day: string }> = [];
    for (const d of due) {
      if (d.kind !== "gm_shop" && d.kind !== "unified") continue;
      const business = access.get(d.recipient.ref);
      if (!business) continue;
      // The very access `sendOnce` will give this recipient for this email.
      const a = digestAccessFor(d.viewer, this.deliveryFor(d.kind, d.recipient, d.locationId), business);
      const shops = d.locationId !== null ? [d.locationId] : this.locations.map((l) => l.id);
      for (const locationId of shops) {
        const key = `${locationId}|${d.day}`;
        // D-4: labor money is not applicable to a shop with no Toast connection: no fact is read for it.
        if (seen.has(key) || this.laborNotConnected.has(key) || !digestCan(a, capability, { locationId, day: d.day })) continue;
        seen.add(key);
        out.push({ locationId, day: d.day });
      }
    }
    return out;
  }

  /**
   * PHASE 0: every ordinary fact set a digest of this run will print from, loaded FIRST (plan §15.2.1), so that the
   * digest's own Toast pull is over before any week is certified and no recipient's ordinary facts are sampled at a
   * moment that depends on a labor-money read.
   *   - A4-3: each shop's days ONE AT A TIME in the run's own day order (the next day starts only when the previous
   *     day's SOURCE promise has settled: two pulls of one shop never write at the same time). Shops run side by
   *     side; so do the catering facts (they make no pull).
   *   - A4-2: it waits for every facts promise AND every source promise (allSettled: a rejected facts promise is kept
   *     as it is and fails its compose exactly as it always did).
   *   - A4-1: a budget of 45 s per business day of the run, an ABSOLUTE time on the injected clock fixed before any
   *     load starts. Every fact set that has not settled BY it is FROZEN as a failure (`ordinary_facts_timeout`: its
   *     composes fail like any compose failure, the key is released, the next tick retries; a late answer never
   *     replaces it) and every healthy send goes out. If a source promise has not settled by then, `writersSettled` is
   *     false and no labor money is certified in this run.
   *   - A source whose write's outcome is not known (`FactsSource.writeUncertain`: the Toast pull failed or was cut at
   *     its own deadline) also makes `writersSettled` false: a write that may still commit must never land under a
   *     week this run certified.
   *
   * Fix round 2 (CC addendum 2026-11-28):
   *   - D-1: an uncertain source STOPS that shop's chain. Its later days are never started in this run and their facts
   *     are frozen (`ordinary_facts_pull_uncertain`): their composes fail like any compose failure, the key is
   *     released and the next tick loads them, when the earlier pull has settled for good. So a later day's pull can
   *     never write a newer clock-out that the earlier day's write then commits over. The day whose pull was
   *     uncertain keeps its own facts and is sent.
   *   - D-3: the clock is read in the FIRST reaction to each settlement (the reaction this function attaches itself,
   *     not one chained behind another promise), so a fact set that settled before the cutoff is never frozen because
   *     the clock moved between two reactions.
   *   - D-4: a source that says the shop has no Toast connection (`notConnected`, with `writeUncertain` exactly false)
   *     is a KNOWN no-write: it certifies as any healthy source does, its chain goes on, and the shop-day is recorded
   *     as not applicable for labor money.
   */
  private async loadOrdinaryFacts(plan: RunPlan, due: readonly DueSend[], lm: LaborMoneyIO): Promise<{ writersSettled: boolean }> {
    const timers = lm.timers ?? REAL_PRELOAD_TIMERS;
    const byId = new Map(this.locations.map((l) => [l.id, l]));
    // shop → its days, in the run's own day order.
    const shopDays = new Map<string, string[]>();
    const want = (locationId: string, day: string) => {
      if (!byId.has(locationId)) return;
      const days = shopDays.get(locationId) ?? [];
      if (!days.includes(day)) days.push(day);
      shopDays.set(locationId, days);
    };
    for (const day of plan.days) {
      for (const d of due) {
        if (d.day !== day) continue;
        if (d.kind === "gm_shop" && d.locationId !== null) want(d.locationId, day);
        if (d.kind === "unified") for (const l of this.locations) want(l.id, day);
      }
    }
    const cateringDays = [...new Set(due.filter((d) => d.kind === "catering").map((d) => d.day))];

    // A4-1: per business day OF THE RUN (a closing run has one; a tick has two), whatever is due on each. The cutoff
    // is an ABSOLUTE time on the injected clock, fixed BEFORE any load starts (post-build review, Astra R1): a timer
    // only wakes this function up. What counts is the clock at the moment a fact set or a writer SETTLES.
    const cutoffAt = lm.clock() + ORDINARY_FACTS_BUDGET_MS_PER_DAY * Math.max(1, plan.days.length);
    const onTime = () => lm.clock() < cutoffAt;

    // Still here at the end = it had not settled BY the cutoff (it never settled, or it settled late).
    const unsettledFacts = new Map<string, "shop" | "catering">();
    const writing = new Set<string>();
    let writeUncertain = false;
    // D-1: the later days of a shop whose earlier pull was uncertain: never started in this run, frozen below.
    const heldBack = new Set<string>();
    const all: Array<Promise<void>> = [];
    const chains = [...shopDays].map(async ([locationId, days]) => {
      const location = byId.get(locationId)!;
      for (const [i, day] of days.entries()) {
        // A4-3: the next day of a shop starts only when the previous day's source has settled, and never after the cutoff.
        if (!onTime()) return;
        const key = `${locationId}|${day}`;
        let facts: Promise<ShopDayFacts>;
        try { facts = this.shopFacts(location, day); } catch (e) { facts = Promise.reject(e); this.facts.set(key, facts); }
        const source: Promise<FactsSource> = this.sources.get(key) ?? facts.then(() => ({ writeUncertain: false }), () => ({ writeUncertain: false }));
        unsettledFacts.set(key, "shop");
        writing.add(key);
        // D-3: `onTime()` is read IN the first reaction to the settlement itself (resolved or rejected alike).
        const factsSettled = () => { if (onTime()) unsettledFacts.delete(key); };
        all.push(facts.then(factsSettled, factsSettled));
        // Resolves true when the write's outcome is KNOWN. A source that rejects broke its contract: not known.
        const sourceSettled = (r: FactsSource | null): boolean => {
          if (onTime()) writing.delete(key);
          const known = r?.writeUncertain === false;
          if (!known) writeUncertain = true;
          else if (r.notConnected === true) this.laborNotConnected.add(key);
          return known;
        };
        const written = source.then(sourceSettled, () => sourceSettled(null));
        all.push(written.then(() => undefined));
        if (!(await written)) {
          // D-1: this shop's chain stops here. Its later days are not loaded in this run.
          for (const later of days.slice(i + 1)) heldBack.add(`${locationId}|${later}`);
          return;
        }
      }
    });
    for (const day of cateringDays) {
      let facts: Promise<CateringFacts>;
      try { facts = this.cateringFacts(day); } catch (e) { facts = Promise.reject(e); this.cateringMemo.set(day, facts); }
      unsettledFacts.set(day, "catering");
      const factsSettled = () => { if (onTime()) unsettledFacts.delete(day); };
      all.push(facts.then(factsSettled, factsSettled));
    }

    const work = Promise.allSettled(chains).then(() => Promise.allSettled(all)).then(() => undefined);
    let timer: unknown = null;
    const budget = new Promise<void>((resolve) => { timer = timers.set(resolve, Math.max(0, cutoffAt - lm.clock())); });
    await Promise.race([work, budget]);
    timers.clear(timer);

    // Freeze every fact set that had not settled BY the cutoff, and every one that was never started: its composes
    // fail like any compose failure, and a late answer never replaces it. (When everything settled in time, nothing is
    // left in these sets and nothing is frozen.)
    const frozen = <T,>(why = "ordinary_facts_timeout"): Promise<T> => { const f = Promise.reject<T>(new Error(why)); f.catch(() => undefined); return f; };
    let unstarted = 0;
    for (const [locationId, days] of shopDays) {
      for (const day of days) {
        const key = `${locationId}|${day}`;
        if (!this.facts.has(key)) unstarted += 1;
        // D-1: a day held back behind an uncertain pull says so (it was never started, so it is also `unstarted`).
        if (!this.facts.has(key)) this.facts.set(key, frozen<ShopDayFacts>(heldBack.has(key) ? "ordinary_facts_pull_uncertain" : "ordinary_facts_timeout"));
        else if (unsettledFacts.get(key) === "shop") this.facts.set(key, frozen<ShopDayFacts>());
      }
    }
    for (const day of cateringDays) if (unsettledFacts.get(day) === "catering") this.cateringMemo.set(day, frozen<CateringFacts>());
    // Nothing may be certified when a source was still writing at the cutoff, a day's load never began, or a write's
    // outcome is not known (a Toast pull that failed or was cut at its own deadline may still commit).
    return { writersSettled: writing.size === 0 && unstarted === 0 && !writeUncertain };
  }

  /**
   * THE PRE-LOAD (plan §15.2.1, §15.2.2; CC addendum A4-1 … A4-4). With the switch off (`io.laborMoney` absent) or
   * nothing due, NOTHING here runs: no read, no line, the ordinary facts load at compose as they always did.
   *
   * Otherwise, before the first compose: who is due → phase 0 (the ordinary facts) → ONE budget of 20 s → the GM
   * settings (only with a due GM) → each due recipient's access (pure) → the hourly facts of every shop and day a due
   * recipient holds → the role facts → the seal. Composing then reads nothing and waits for nothing.
   * It NEVER fails the run (O-N3): whatever goes wrong, every labor-money result is `unavailable` and the sends go on.
   */
  async preload(plan: RunPlan): Promise<void> {
    const lm = this.io.laborMoney;
    if (!lm) return;
    try {
      const due = this.dueSends(plan);
      if (due.length === 0) return;
      const moneyDue = due.filter((d) => d.kind === "gm_shop" || d.kind === "unified");
      const gmDue = moneyDue.some((d) => d.viewer.role === "gm");
      const sources = () => this.loadOrdinaryFacts(plan, due, lm);
      // Nobody due could hold labor money by role: one code path for phase 0, and no deadline is opened.
      if (!gmDue && !moneyDue.some((d) => FULL_LABOR_ROLES.has(d.viewer.role))) { await sources(); return; }

      const keyed = <T,>(key: string, piece: PreloadPiece<T>): PreloadPiece<unknown> => ({ key, capMs: piece.capMs, start: (ctx) => piece.start(ctx) });
      // THE access map: decided ONCE, as soon as phase A is sealed, and never again (Opus N4; post-build review, Astra
      // R6). The hourly selection, the role selection and every compose read this ONE map, also when a later failure
      // seals the facts unavailable: a run never forgets a decision it has made.
      let decided: Map<string, BusinessAccess> | null = null;
      const access = (sealed: PreloadResults) => (decided ??= this.laborAccess(moneyDue, sealed));
      const phases: PreloadPhase<readonly DueSend[]>[] = [
        // Phase A: the GM visibility settings, ONE read, only with a due GM (MoO / Owner / CGS never need it). It
        // certifies nothing, so it runs even when a Toast write has not settled: who may see a line is still decided,
        // and they read "Labor cost not available" (A4-1).
        { name: "settings", maxCapMs: LABOR_SETTINGS_CAP_MS, needsSettledWriters: false, pieces: () => (gmDue ? [keyed(LABOR_SETTINGS_KEY, lm.settings())] : []) },
        // Phase B: the hourly facts of every shop and day a due recipient holds, all started together.
        {
          name: "hourly", maxCapMs: LABOR_HOURLY_CAP_MS,
          pieces: (sealed, d) => {
            const holders = this.laborHolders(d, access(sealed), "labor_hourly");
            const pieces = holders.map(({ locationId, day }) => keyed(laborHourlyKey(locationId, day), lm.hourly(locationId, day)));
            const closing = lm.closing;
            if (!closing) return pieces;
            // The earlier date in a tick can be both a closing date and the next envelope's previous day.
            const dates = new Map<string, { locationId: string; day: string; needsNames: boolean }>();
            for (const { locationId, day } of holders) {
              const previous = addDays(day, -1);
              const previousKey = laborClosingKey(locationId, previous);
              if (!dates.has(previousKey)) dates.set(previousKey, { locationId, day: previous, needsNames: false });
              dates.set(laborClosingKey(locationId, day), { locationId, day, needsNames: true });
            }
            for (const [key, entry] of dates) {
              pieces.push({
                key, capMs: LABOR_HOURLY_CAP_MS,
                start(ctx) {
                  try {
                    return closing(entry.locationId, entry.day, entry.needsNames).start(ctx);
                  } catch {
                    return { done: Promise.resolve(), snapshot: () => null };
                  }
                },
              });
            }
            return pieces;
          },
        },
        // Phase C: cost by role, only where a due recipient holds it AND the hourly facts hold a usable latest final day.
        {
          name: "roles", maxCapMs: LABOR_ROLE_CAP_MS,
          pieces: (sealed, d) => this.laborHolders(d, access(sealed), "labor_cost_by_role").flatMap(({ locationId, day }) => {
            const hourly = preloadValue<HourlyLaborFacts>(sealed, laborHourlyKey(locationId, day));
            return hourly?.roleStep ? [keyed(laborRolesKey(locationId, day), lm.roles(locationId, day, hourly))] : [];
          }),
        },
        // The access is decided here at the latest (phases B and C did not run: a writer had not settled).
        { name: "access", maxCapMs: 1, needsSettledWriters: false, pieces: (sealed) => { access(sealed); return []; } },
      ];
      const sealed = await definePreload({ phases, budgetMs: LABOR_PRELOAD_BUDGET_MS }).run({ sources, due: moneyDue, clock: lm.clock, timers: lm.timers });
      this.labor = {
        // D-4: the store also answers which shop-days are not applicable (a copy: phase 0 is over, nothing moves).
        store: laborMoneyStore(sealed, this.laborNotConnected, lm.closing ? etClock(this.io.now).day : undefined),
        // Normally decided inside the pre-load. If it never got that far (it threw before phase A was sealed), the
        // settings are unknown: a GM gets nothing; MoO / Owner / CGS need no settings.
        access: decided ?? this.laborAccess(moneyDue, sealed),
        // The business report's finished days end yesterday (ET) at send time.
        finishedThrough: addDays(etClock(this.io.now).day, -1),
      };
    } catch {
      // Never the run's problem. No access was decided, so no labor-money line and no business link is composed.
      this.labor = null;
    }
  }

  // ── per kind ───────────────────────────────────────────────────────────────────────────

  async shop(day: string, location: { id: string; name: string }): Promise<void> {
    for (const r of resolveDigestRecipients("gm_shop", this.dir).filter((x) => x.locationIds.includes(location.id))) {
      await this.sendOnce("gm_shop", day, r, location.id, async (env) => renderShopDigest(await this.shopFacts(location, day), env));
    }
  }

  /** At the fallback, a shop that never finalized gets a logged skip for its GMs (the unified digest names it). */
  async shopNotFinalized(day: string, locationId: string): Promise<void> {
    for (const r of resolveDigestRecipients("gm_shop", this.dir).filter((x) => x.locationIds.includes(locationId))) {
      await this.skip("gm_shop", day, r, locationId, "shop_not_finalized");
    }
  }

  async unified(day: string, notFinalizedIds: string[]): Promise<void> {
    const recipients = resolveDigestRecipients("unified", this.dir);
    if (recipients.every((r) => this.settled("unified", day, r.ref, null))) return;
    const notFinalized = this.locations.filter((l) => notFinalizedIds.includes(l.id));
    for (const r of recipients) {
      await this.sendOnce("unified", day, r, null, async (env) => renderUnifiedDigest({
        day, notFinalized, shops: await Promise.all(this.locations.map((l) => this.shopFacts(l, day))),
      }, env));
    }
  }

  async catering(day: string): Promise<void> {
    const recipients = resolveDigestRecipients("catering", this.dir);
    if (recipients.every((r) => this.settled("catering", day, r.ref, null))) return;
    for (const r of recipients) {
      await this.sendOnce("catering", day, r, null, async (env) => {
        // Loaded once per run, at the first compose (or already by phase 0 in a labor-money run).
        const facts = this.cateringFacts(day);
        const locations = this.locations.filter((l) => r.locationIds.includes(l.id));
        const scope = { locations, includeUnassigned: r.allShops, showAddresses: r.addressAccess === true };
        const common = await facts;
        if (!this.io.cateringRefunds) return renderCateringDigest(common, scope, env);
        const ids: Array<string | null> = locations.map((l) => l.id).sort();
        if (scope.includeUnassigned) ids.push(null);
        const key = JSON.stringify([day, ids]);
        let refunds = this.refundMemo.get(key);
        if (!refunds) {
          refunds = this.io.cateringRefunds(day, ids);
          this.refundMemo.set(key, refunds);
        }
        return renderCateringDigest({ ...common, ...await refunds }, scope, env);
      });
    }
  }

  /**
   * The scheduled package for one cadence and business day (exports PR). Recipients are the
   * report_recipients rows with packages + this cadence (Pete; the accountant row, a logged
   * recipient_disabled skip until its email is plugged in). It goes through sendOnce like every
   * digest, so it gets the SAME guarantees: the claim, the attempt recorded before the provider,
   * the provider Idempotency-Key, provider_message_id before finish, ambiguous same-key retries
   * inside 23 h then failed_ambiguous, and the never-silent alert. Nothing here bypasses them.
   */
  private packageRows: Promise<PackageRecipientRow[]> | null = null;
  /**
   * Weekly / monthly package sends still OUTSTANDING in the loaded log (Astra P2): an ambiguous
   * attempt (the same-key retry window is checked by sendOnce), or a released 'failed' row (a
   * compose / pre-attempt failure) under 23 h old, with no sent row for that recipient. These are
   * retried on later days too — independently of periodicPackageDue, which only starts NEW sends.
   */
  outstandingPeriodic(): Array<{ cadence: PackageCadence; day: string; refs: Set<string> }> {
    const now = this.io.now.getTime();
    const byKey = new Map<string, { cadence: PackageCadence; day: string; refs: Set<string> }>();
    for (const r of this.log) {
      if (r.mode !== this.mode || (r.kind !== "package_weekly" && r.kind !== "package_monthly")) continue;
      const open = r.outcome === "ambiguous" || (r.outcome === "failed" && now - Date.parse(r.attempted_at) < AMBIGUOUS_RETRY_HOURS * HOUR);
      if (!open) continue;
      const done = this.log.some((x) => x.kind === r.kind && x.business_day === r.business_day && x.recipient_ref === r.recipient_ref &&
        x.mode === this.mode && (x.outcome === "sent" || x.outcome === "failed_ambiguous"));
      if (done) continue;
      const cadence: PackageCadence = r.kind === "package_weekly" ? "weekly_mon" : "monthly_1st";
      const key = `${cadence}|${r.business_day}`;
      const entry = byKey.get(key) ?? { cadence, day: r.business_day, refs: new Set<string>() };
      entry.refs.add(r.recipient_ref);
      byKey.set(key, entry);
    }
    return [...byKey.values()];
  }

  async packages(cadence: PackageCadence, day: string, onlyRefs?: ReadonlySet<string>): Promise<void> {
    const pio = this.io.packages;
    if (!pio) return;
    this.packageRows ??= pio.recipients();
    const recipients = resolvePackageRecipients({
      rows: await this.packageRows, users: this.dir.users, memberships: this.dir.memberships, locationIds: this.dir.locationIds, cadence,
    });
    const kind = packageKindFor(cadence);
    for (const r of recipients) {
      if (onlyRefs && !onlyRefs.has(r.ref)) continue;
      const outcome = await this.sendOnce(kind, day, r, null, (env) => pio.compose(r, cadence, day, env));
      if (outcome === "sent" || outcome === "failed" || outcome === "ambiguous") await pio.recordSend({ kind, day, ref: r.ref, outcome });
    }
  }

  /** Every expected recipient must have a sent or deliberately-skipped row once the deadline passed. */
  async watch(kind: DigestKind, day: string): Promise<void> {
    if (this.io.now.getTime() < digestWatchAt(kind, day, this.settings).getTime()) return;
    const expected = expectedDeliveries(kind, resolveDigestRecipients(kind, this.dir));
    const missing = missingDeliveries(expected, this.logFor(kind, day), this.mode);
    if (missing.length === 0) return;
    if (await this.io.alert({ kind, day, detector: "digest-watch", missing: missing.map((m) => m.locationId ? `${m.ref}@${m.locationId}` : m.ref) })) this.summary.alerts++;
  }
}

async function openRun(io: DigestIO, days: string[], trigger: "tick" | "closing"): Promise<Run | DigestRunSummary | null> {
  const settings = await io.settings();
  if (settings.mode === "off") return null;
  let previewTo: string | null = null;
  if (settings.mode === "preview") {
    previewTo = await io.previewRecipient();
    if (!previewTo) {
      // Fail closed: no resolvable operator identity → nothing is composed or sent, and it is said.
      const summary: DigestRunSummary = { trigger, mode: "preview", counts: emptyCounts(), staleClaims: 0, reconciled: 0, ambiguousExpired: 0, alerts: 0 };
      if (await io.alert({ kind: "all", day: etClock(io.now).day, detector: "digest-preview", error: "preview_recipient_unresolved" })) {
        summary.alerts = 1;
        await io.recordRun(summary);
      }
      return summary;
    }
  }
  const [{ dir, locations }, log] = await Promise.all([io.directory(), io.sendLog(days)]);
  const run = new Run(io, previewTo, settings, settings.mode, dir, locations, log, trigger);
  // The sweep runs before any send, so a reconciled / released / frozen claim is seen as such below.
  await run.sweep();
  return run;
}

/**
 * The digest tick (desktop pinger and hourly Vercel backup). Reconciles every digest that is due and not sent,
 * runs the 03:00 fallback, sends the catering digest at its time, and watches for misses.
 * Returns null when the switch is OFF (no work, nothing expected, nothing alerted).
 */
export async function runDigestTickWith(io: DigestIO): Promise<DigestRunSummary | null> {
  const days = tickBusinessDays(io.now);
  const today = etClock(io.now).day;
  // The sweep also sees the day before yesterday: an ambiguous attempt there can still need freezing.
  const run = await openRun(io, [addDays(days[0]!, -1), ...days], "tick");
  if (!(run instanceof Run)) return run;
  return finishTick(run, days, today);
}

async function finishTick(run: Run, days: string[], today: string): Promise<DigestRunSummary> {
  const io = run.io;
  const finalized = await io.finalizedClosings(days);
  const activeIds = run.locations.map((l) => l.id);
  // What this tick will send is decided from the finalized closings and the clock alone (no I/O), so the labor-money
  // pre-load can know who is due before the first compose. The sends below are the same sends, in the same order.
  const perDay = days.map((day) => {
    const done = finalized.get(day) ?? new Set<string>();
    return { day, done, decision: decideUnified({ day, activeLocationIds: activeIds, finalizedLocationIds: done, now: io.now, settings: run.settings }) };
  });
  const catering = decideCatering(io.now, run.settings);
  // Labor money (PR 4): nothing unless the switch is on. Every optional read of the run happens here.
  await run.preload({
    days,
    shops: perDay.flatMap((d) => run.locations.filter((l) => d.done.has(l.id)).map((location) => ({ day: d.day, location }))),
    unified: perDay.filter((d) => d.decision.due).map((d) => d.day),
    catering: catering.due ? catering.day : null,
  });
  for (const { day, done, decision } of perDay) {
    for (const location of run.locations) {
      if (done.has(location.id)) await run.shop(day, location);
      else if (io.now.getTime() >= unifiedFallbackAt(day, run.settings).getTime()) await run.shopNotFinalized(day, location.id);
    }
    if (decision.due) await run.unified(day, decision.missing);
    // Pete (and the accountant, once enabled) get the day's CSV + PDF "at close": with the unified digest.
    if (decision.due) await run.packages("daily_close", day);
  }
  if (catering.due) await run.catering(catering.day);
  const due = periodicPackageDue(io.now);
  for (const periodic of due) await run.packages(periodic.cadence, periodic.day);
  // Retries of earlier weekly/monthly sends run whatever today is (Astra P2: Monday's failure retries Tuesday).
  for (const open of run.outstandingPeriodic()) {
    if (due.some((d) => d.cadence === open.cadence && d.day === open.day)) continue;
    await run.packages(open.cadence, open.day, open.refs);
  }

  const yesterday = addDays(today, -1);
  await run.watch("gm_shop", yesterday);
  await run.watch("unified", yesterday);
  await run.watch("catering", today);
  if (run.didWork) await io.recordRun(run.summary);
  return run.summary;
}

/**
 * The closing hook (after() in /api/checklist/confirm): the shop's GM digest now, and the unified
 * digest if this was the last shop. Latency only — the tick reconciles anything this misses.
 */
export async function runClosingDigestsWith(io: DigestIO, locationId: string, day: string): Promise<DigestRunSummary | null> {
  const run = await openRun(io, [day], "closing");
  if (!(run instanceof Run)) return run;
  const finalized = (await io.finalizedClosings([day])).get(day) ?? new Set<string>();
  const location = run.locations.find((l) => l.id === locationId);
  const decision = decideUnified({ day, activeLocationIds: run.locations.map((l) => l.id), finalizedLocationIds: finalized, now: io.now, settings: run.settings });
  // Labor money (PR 4): nothing unless the switch is on. Every optional read of the run happens here.
  await run.preload({
    days: [day],
    shops: location && finalized.has(locationId) ? [{ day, location }] : [],
    unified: decision.due ? [day] : [],
    catering: null,
  });
  if (location && finalized.has(locationId)) await run.shop(day, location);
  if (decision.due) await run.unified(day, decision.missing);
  if (decision.due) await run.packages("daily_close", day);
  if (run.didWork) await io.recordRun(run.summary);
  return run.summary;
}
