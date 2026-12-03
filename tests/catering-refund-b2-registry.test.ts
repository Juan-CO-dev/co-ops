/**
 * Catering refunds Part B2 — what B2 registers, and what it must NOT touch [B2-12] [BB-3] [BB10] [AA1]: the three audit
 * actions adjudicated, the one cron, the three env names named without a value, the jobs registry untouched, and the
 * protected files unchanged against the branch's merge base with origin/main.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { NON_DESTRUCTIVE_ACTIONS, RESERVED_ACTIONS } from "@/lib/audit-actions";
import { DESTRUCTIVE_ACTIONS, isDestructive } from "@/lib/destructive-actions";

const has = (list: readonly string[], a: string) => list.includes(a);

describe("the audit vocabulary [B2-12]", () => {
  it("[B2-12] customer_email and staff_email are non-destructive (a system send, not a human act)", () => {
    for (const a of ["catering.refund.customer_email", "catering.refund.staff_email"]) {
      expect([a, has(NON_DESTRUCTIVE_ACTIONS, a), has(DESTRUCTIVE_ACTIONS, a), isDestructive(a)]).toEqual([a, true, false, false]);
      expect([a, has(RESERVED_ACTIONS, a)]).toEqual([a, false]); // written by TypeScript (the worker)
    }
  });
  it("[B2-12] notices_switch is destructive and RESERVED (written by 0362's SQL, never by TypeScript)", () => {
    const a = "catering.refund.notices_switch";
    expect([has(DESTRUCTIVE_ACTIONS, a), has(RESERVED_ACTIONS, a), has(NON_DESTRUCTIVE_ACTIONS, a), isDestructive(a)]).toEqual([true, true, false, true]);
    const m0362 = readFileSync("supabase/migrations/0362_catering_refund_notices.sql", "utf8");
    expect(m0362).toMatch(/'catering\.refund\.notices_switch'[\s\S]{0,400}?, true\);/);
  });
});

describe("the cron [B2-12] [BB10]", () => {
  const crons = (JSON.parse(readFileSync("vercel.json", "utf8")) as { crons: Array<{ path: string; schedule: string }> }).crons;
  it("[B2-12] exactly one /api/cron/catering-refund-notices at 8-59/15; the sweep at 3-59/15 unchanged", () => {
    expect(crons.filter((c) => c.path === "/api/cron/catering-refund-notices")).toEqual([{ path: "/api/cron/catering-refund-notices", schedule: "8-59/15 * * * *" }]);
    expect(crons.filter((c) => c.path === "/api/cron/catering-refund-sweep")).toEqual([{ path: "/api/cron/catering-refund-sweep", schedule: "3-59/15 * * * *" }]);
    expect(crons.filter((c) => c.path.includes("catering-refund"))).toHaveLength(2);
  });
  it("[BB10] the jobs registry does not mention the notices job", () => {
    expect(readFileSync("lib/jobs-registry.ts", "utf8")).not.toContain("catering-refund-notices");
  });
});

describe("the env names [B2-12]", () => {
  const example = readFileSync(".env.local.example", "utf8").replace(/\r\n/g, "\n");
  it.each(["CATERING_REFUND_EMAIL_ALLOWLIST", "CATERING_REFUND_STAFF_EMAIL", "CATERING_REFUND_REPLY_TO"])("[B2-12] %s is named with no value after =", (name) => {
    const lines = example.split("\n");
    // the assignment line, empty
    expect(lines.filter((l) => new RegExp(`^#?\\s*${name}=\\s*$`).test(l)), name).toHaveLength(1);
    // and no assignment carries a value (a line that is only `NAME=<value>`); prose such as `NAME=1: what it does` is a comment
    expect(lines.filter((l) => new RegExp(`^#?\\s*${name}=\\S+\\s*$`).test(l)), name).toEqual([]);
  });
  it("[B2-12] no address is committed for the reply-to", () => {
    expect(example).not.toMatch(/CATERING_REFUND_REPLY_TO=\S/);
  });
});

describe("the protected files have no B2 change [BB-3] [BB10] [AA1]", () => {
  const PROTECTED = ["lib/email.ts", "lib/stripe/webhook.ts", "lib/stripe/shared.ts", "lib/stripe/client.ts", "lib/job-watch-run.ts",
    "lib/jobs-registry.ts", "lib/cron-route-lease.ts", "lib/catering/refund-observe.ts", "supabase/migrations/0359_catering_refund_mirror.sql",
    "supabase/migrations/0358_catering_refund_roles.sql"];
  const git = (args: string[]) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const mergeBase = (): string | null => {
    try {
      git(["rev-parse", "--verify", "--quiet", "origin/main"]);
      // the merge base, so a change that landed on main after the branch point is not read as B2's
      return git(["merge-base", "origin/main", "HEAD"]);
    } catch {
      return null;
    }
  };
  let base = mergeBase();
  // [Opus F2] [Fable F10] CI checks out ONE commit (fetch-depth 1): there the base is FETCHED (main and the checked-out
  // ref, 200 deep, so the merge commit's parents exist), and a base that still cannot be found FAILS the run, never skips.
  const inCi = !!process.env.CI;
  if (base === null && inCi) {
    try {
      const head = process.env.GITHUB_REF ? [`+${process.env.GITHUB_REF}:refs/remotes/origin/ci-head`] : [];
      execFileSync("git", ["fetch", "--no-tags", "--depth=200", "origin", "+refs/heads/main:refs/remotes/origin/main", ...head], { stdio: "ignore", timeout: 60_000 });
    } catch {
      // the check below fails the run
    }
    base = mergeBase();
  }
  it.runIf(inCi)("[Opus F2] [Fable F10] in CI the merge base with origin/main EXISTS (the protected-file diff cannot be skipped there)", () => {
    expect(base, "CI could not resolve the merge base with origin/main: the protected-file diff did not run").not.toBeNull();
  });
  it.skipIf(base === null)("[BB-3] [BB10] [AA1] git diff --quiet <merge-base with origin/main> -- the protected files (working tree included)", () => {
    let changed = "";
    try {
      execFileSync("git", ["diff", "--quiet", base!, "--", ...PROTECTED], { stdio: "ignore" });
    } catch {
      changed = git(["diff", "--name-only", base!, "--", ...PROTECTED]);
    }
    expect(changed, "protected files changed by B2").toBe("");
  });
  it.runIf(base === null && !inCi)("origin/main is not available in this LOCAL checkout: the protected-file diff is SKIPPED (fetch origin to run it; in CI it fails instead)", () => {
    expect(base).toBeNull();
  });
});
