"use client";

/**
 * OpeningChecklistItem — single item row inside an OpeningVerificationStation.
 *
 * Renders translated label (system-key match per C.38: original `item.label`
 * is the source-of-truth match key; Spanish display via translations.es.label).
 * Items with expects_count=true render an inline OpeningCountInput.
 * Disclosure toggle reveals OpeningItemAddon (comment + disabled photo).
 *
 * Form state: parent passes the entry value + onChange callback. This
 * component does NOT own state. Tick is per-station (handled by
 * OpeningVerificationStation), but each item shows the inherited tick
 * indicator visually.
 */

import { useState } from "react";

import type { ChecklistTemplateItem } from "@/lib/types";
import { resolveTemplateItemContent } from "@/lib/i18n/content";
import type { Language } from "@/lib/i18n/types";
import { useTranslation } from "@/lib/i18n/provider";

import { recountTotal } from "@/lib/batch-prep-shared";

import { OpeningCountInput } from "./OpeningCountInput";
import { OpeningItemAddon } from "./OpeningItemAddon";

export interface OpeningItemFormValue {
  countValue: number | null;
  photoId: string | null;
  notes: string | null;
  ticked: boolean;
  /** C.53 Phase 1 — morning recount on spot-check items. NULL when no recount entered.
   *  REQUIRED on items where snapshot closer_count IS NULL;
   *  OPTIONAL otherwise (opener-initiated correction). */
  openerRecount: number | null;
  /**
   * 0215 batch vs bottle (ruling F) — on a batch_mode item the recount is TWO boxes, LINE
   * (ready) and BACK UP (the bulk container); `openerRecount` is their sum (null until both
   * are present). Absent / null on every other item.
   */
  openerRecountLine?: number | null;
  openerRecountBackUp?: number | null;
}

interface OpeningChecklistItemProps {
  item: ChecklistTemplateItem;
  value: OpeningItemFormValue;
  onChange: (next: OpeningItemFormValue) => void;
  language: Language;
  /** True when item is ticked but expected count is null. Drives error styling. */
  hasMissingCountError: boolean;
  /**
   * C.53 Phase 1 — closer_count from snapshot materialized at instance create.
   * Tri-state per the parent's closerSnapshotsMap lookup:
   *   - `undefined`: item has NO snapshot row → non-spot-check item (cleanliness
   *     tick / temp reading); recount UI NOT rendered.
   *   - `null`:      item HAS a snapshot row with closer_count IS NULL →
   *     NULL-source spot-check (no closing data captured); recount UI rendered
   *     prominently with required-state styling.
   *   - number:      item HAS a snapshot row with closer_count captured →
   *     recount UI rendered as an optional correction affordance.
   *
   * Made optional in Build #3 PR 4 (3c form-split + closerCount threading)
   * 2026-05-26: Aggie's pre-existing prop declaration was `number | null` and
   * unused; promoting to tri-state lets the parent send `undefined` for items
   * outside the snapshot universe without a separate isSpotCheck prop.
   */
  closerCount?: number | null;
  /**
   * C.53 Commit B Finding A — server-truth verify lock. True once Phase 1 has
   * landed (instance.status !== 'open'). When locked, the row's tick indicator
   * renders DONE for everyone (independent of this browser's local form) and the
   * recount input is read-only, so a second opener can't re-enter values into a
   * verification beat that's already once-per-instance committed.
   */
  verificationLocked?: boolean;
  /**
   * 0215 batch vs bottle — true when the item's recipe is batch_mode (and eligible). The
   * recount then renders as two boxes (LINE + BACK UP) and the single total box is hidden;
   * the server refuses a total-only recount on such an item (recount_split_required).
   */
  batchMode?: boolean;
}

export function OpeningChecklistItem({
  item,
  value,
  onChange,
  language,
  hasMissingCountError,
  closerCount,
  verificationLocked,
  batchMode = false,
}: OpeningChecklistItemProps) {
  const { t } = useTranslation();
  const [addonOpen, setAddonOpen] = useState<boolean>(
    value.notes !== null || value.photoId !== null,
  );

  const resolved = resolveTemplateItemContent(item, language);

  // Tri-state spot-check signal (see closerCount JSDoc above).
  //   isSpotCheck = closer_count snapshot exists for this item
  //   isNullSource = snapshot exists AND closer_count IS NULL (recount REQUIRED)
  const isSpotCheck = closerCount !== undefined;
  const isNullSource = closerCount === null;
  // B1 #9 — the red required styling is for an EMPTY required recount. Once the opener has
  // filled it (both boxes on a batch item) the row goes calm; aria-required still follows
  // isNullSource, because the recount stays required.
  const needsRecount =
    isNullSource &&
    (batchMode
      ? (value.openerRecountLine ?? null) === null || (value.openerRecountBackUp ?? null) === null
      : value.openerRecount === null);

  // Numeric-input recount handler — empty string → null, valid number → number,
  // invalid → ignore (input rejects). Pattern mirrors OpeningRecountPanel +
  // OpeningCountInput.
  const handleRecountChange = (raw: string) => {
    const trimmed = raw.trim();
    if (trimmed === "") {
      onChange({ ...value, openerRecount: null });
      return;
    }
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) {
      onChange({ ...value, openerRecount: parsed });
    }
  };

  // 0215 two-box recount: each box parses like the single one; the total (what the RPC
  // derives) is kept on openerRecount so every downstream read (attestation count, the
  // flagged_recount discriminator) sees the same number the server will.
  const handleSplitChange = (box: "line" | "backUp", raw: string) => {
    const trimmed = raw.trim();
    let parsed: number | null = null;
    if (trimmed !== "") {
      const n = Number(trimmed);
      if (!Number.isFinite(n)) return;
      parsed = n;
    }
    const line = box === "line" ? parsed : (value.openerRecountLine ?? null);
    const backUp = box === "backUp" ? parsed : (value.openerRecountBackUp ?? null);
    onChange({
      ...value,
      openerRecountLine: line,
      openerRecountBackUp: backUp,
      openerRecount: recountTotal(line, backUp),
    });
  };

  // Finding A — when the verify beat is locked (Phase 1 already landed), the row
  // renders DONE regardless of this browser's (possibly empty) local form.
  const displayTicked = verificationLocked || value.ticked;
  const tickIcon = displayTicked ? "✓" : "·";
  const tickClass = displayTicked
    ? "bg-co-gold text-co-text border-co-text"
    : "bg-co-surface text-co-text-dim border-co-border-2";

  const hasAddonContent = value.notes !== null && value.notes.length > 0;
  const showAddonButton = !addonOpen;

  return (
    <li data-whats-left-item={item.id} className="flex flex-col gap-2 border-t border-co-border py-3 first:border-t-0 first:pt-0">
      <div className="flex items-start gap-3">
        <span
          aria-hidden
          className={[
            "mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full border-2",
            "text-sm font-bold",
            tickClass,
          ].join(" ")}
        >
          {tickIcon}
        </span>

        <div className="flex flex-1 flex-col gap-2">
          <p className="text-sm font-medium text-co-text">{resolved.label}</p>

          {item.expectsCount ? (
            <div className="flex items-center gap-2">
              <OpeningCountInput
                value={value.countValue}
                onChange={(next) => onChange({ ...value, countValue: next })}
                placeholder={t("opening.item.count_input_placeholder")}
                ariaLabel={t("opening.item.count_input_aria", { item: resolved.label })}
                required={value.ticked}
                hasError={hasMissingCountError}
                disabled={verificationLocked}
                primary={value.countValue === null}
              />
              {hasMissingCountError ? (
                <span className="text-xs text-co-cta-text">
                  {t("opening.item.count_required_inline")}
                </span>
              ) : null}
            </div>
          ) : null}

          {addonOpen ? (
            <OpeningItemAddon
              notes={value.notes}
              onNotesChange={(next) => onChange({ ...value, notes: next })}
              itemLabel={resolved.label}
              disabled={verificationLocked}
            />
          ) : showAddonButton ? (
            <button
              type="button"
              onClick={() => setAddonOpen(true)}
              className="
                self-start min-h-[44px] inline-flex items-center px-2
                text-xs font-medium uppercase tracking-[0.12em]
                text-co-text-muted hover:text-co-text
                transition focus:outline-none focus-visible:ring-2 focus-visible:ring-co-gold/60
              "
            >
              {hasAddonContent
                ? t("opening.item.add_addon_with_content")
                : t("opening.item.add_addon")}
            </button>
          ) : null}

          {/* C.53 spot-check recount section — rendered only for items in the
              closer-count-snapshot universe (isSpotCheck === closerCount !== undefined).
              NULL-source items (closerCount === null) show "—" with danger styling +
              required-state on the recount input. Captured items show the closer
              value + optional-correction styling on the recount input. */}
          {isSpotCheck && batchMode ? (
            /* 0215 batch vs bottle — the two-box recount (ruling F). LINE is what is ready
               for service; BACK UP is the bulk container. The total is derived, never typed. */
            <div
              className={[
                "mt-1 flex flex-col gap-2 rounded-md border-2 px-3 py-2 text-sm",
                needsRecount
                  ? "border-co-cta-text bg-co-danger-surface"
                  : "border-co-border-2 bg-co-bg",
              ].join(" ")}
            >
              <div className="flex items-center justify-between gap-3">
                <span
                  className={[
                    "shrink-0 text-xs font-bold uppercase tracking-[0.12em]",
                    needsRecount ? "text-co-cta-text" : "text-co-text-muted",
                  ].join(" ")}
                >
                  {t("opening.recount.label")}
                </span>
                <span className="text-xs font-medium text-co-text-muted tabular-nums">
                  {closerCount === null ? "—" : String(closerCount)}
                </span>
              </div>
              <div className="flex flex-wrap items-end gap-3">
                {(["line", "backUp"] as const).map((box) => {
                  const labelKey = box === "line" ? "opening.phase1.recount_line" : "opening.phase1.recount_back_up";
                  const current = box === "line" ? (value.openerRecountLine ?? null) : (value.openerRecountBackUp ?? null);
                  return (
                    <label key={box} className="flex flex-col gap-1">
                      <span className="text-xs font-bold text-co-text">{t(labelKey)}</span>
                      <input
                        data-whats-left-field={(!item.expectsCount || value.countValue !== null) && current === null &&
                          (box === "line" || value.openerRecountLine != null) ? "primary" : undefined}
                        type="number"
                        inputMode="decimal"
                        min={0}
                        value={current === null ? "" : String(current)}
                        onChange={(e) => handleSplitChange(box, e.target.value)}
                        disabled={verificationLocked}
                        aria-label={`${t(labelKey)} — ${resolved.label}`}
                        aria-required={isNullSource}
                        className={[
                          "inline-flex min-h-[44px] w-24 items-center rounded-md border-2 px-2",
                          "text-base font-semibold text-co-text",
                          "transition focus:outline-none focus-visible:ring-4 focus-visible:ring-co-gold/60",
                          verificationLocked ? "cursor-not-allowed opacity-70" : "",
                          isNullSource && current === null
                            ? "border-co-cta-text bg-co-surface hover:border-co-text"
                            : "border-co-border-2 bg-co-surface hover:border-co-text",
                        ].join(" ")}
                      />
                    </label>
                  );
                })}
                <span className="pb-3 text-xs font-medium text-co-text-muted tabular-nums">
                  {value.openerRecount === null
                    ? t("opening.phase1.recount_two_box_hint")
                    : t("opening.phase1.recount_total_hint", { total: String(value.openerRecount) })}
                </span>
              </div>
            </div>
          ) : isSpotCheck ? (
            <div
              className={[
                "mt-1 flex items-center gap-3 rounded-md border-2 px-3 py-2 text-sm",
                needsRecount
                  ? "border-co-cta-text bg-co-danger-surface"
                  : "border-co-border-2 bg-co-bg",
              ].join(" ")}
            >
              <span
                className={[
                  "shrink-0 text-xs font-bold uppercase tracking-[0.12em]",
                  needsRecount ? "text-co-cta-text" : "text-co-text-muted",
                ].join(" ")}
              >
                {t("opening.recount.label")}
              </span>
              <input
                data-whats-left-field={(!item.expectsCount || value.countValue !== null) && value.openerRecount === null ? "primary" : undefined}
                type="number"
                inputMode="decimal"
                value={value.openerRecount === null ? "" : String(value.openerRecount)}
                onChange={(e) => handleRecountChange(e.target.value)}
                disabled={verificationLocked}
                aria-label={`${t("opening.recount.label")} — ${resolved.label}`}
                aria-required={isNullSource}
                className={[
                  "inline-flex min-h-[44px] w-20 items-center rounded-md border-2 px-2",
                  "text-base font-semibold text-co-text",
                  "transition focus:outline-none focus-visible:ring-4 focus-visible:ring-co-gold/60",
                  verificationLocked ? "cursor-not-allowed opacity-70" : "",
                  needsRecount
                    ? "border-co-cta-text bg-co-surface hover:border-co-text"
                    : "border-co-border-2 bg-co-surface hover:border-co-text",
                ].join(" ")}
              />
              <span className="ml-auto text-xs font-medium text-co-text-muted tabular-nums">
                {closerCount === null ? "—" : String(closerCount)}
              </span>
            </div>
          ) : null}
        </div>
      </div>
    </li>
  );
}
