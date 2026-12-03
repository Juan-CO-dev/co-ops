/**
 * The PGlite base of the 0362 proofs (refund Part B2): scripts/sql-harness-0359-lib.mjs's base (the REAL DDL 0359
 * depends on, then the REAL 0357 -> 0358 -> 0359), the columns and the table 0362 also reads (users.email / language /
 * created_at, locations.name, 0220's report_settings verbatim), then the REAL 0362. SYNTHETIC ROWS ONLY; nothing here
 * touches a real database.
 *
 *   base0362({ upTo })   upTo = "0359" (the 0359 base + B2's dependencies) | "0362" (default)
 *   M0362                the file's text
 *   literals(db)         the three catalog listings catering_refund_notices_installed() compares with its literals
 *                        (the SAME queries; scripts/sql-0362-literals.mjs writes them into the file)
 */
import { readFileSync } from "node:fs";
import { base } from "./sql-harness-0359-lib.mjs";

export const read = (n) => readFileSync(new URL(`../supabase/migrations/${n}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
export const M0362 = read("0362_catering_refund_notices.sql");

function must(match, what) {
  if (!match) throw new Error(`harness: could not extract ${what}`);
  return match[0];
}
/** 0220's report_settings, verbatim (key / value jsonb, the key CHECK), and its four seeds. */
const M0220 = read("0220_report_recipients_digests.sql");
const REPORT_SETTINGS_0220 = must(M0220.match(/create table public\.report_settings \([\s\S]*?\n\);/i), "0220 report_settings");
const REPORT_SETTINGS_SEEDS = must(M0220.match(/insert into public\.report_settings \(key, value\) values[\s\S]*?;/i), "0220 seeds");

/** What B2 reads beyond 0359's base: real columns of main's tables (their live names and types, BB11). */
export const B2_DEPENDENCIES = `
  alter table public.users add column email text, add column language text not null default 'en'
    check (language in ('en', 'es')), add column created_at timestamptz default now();
  alter table public.locations add column name text;
  alter table public.catering_pipeline add column assigned_to uuid references public.users(id);
  ${REPORT_SETTINGS_0220}
  alter table public.report_settings enable row level security;
  revoke all on public.report_settings from public, anon, authenticated;
  grant select, insert, update on public.report_settings to service_role;
  ${REPORT_SETTINGS_SEEDS}
`;

export async function base0362({ upTo = "0362", sql = M0362 } = {}) {
  const db = await base({ upTo: "0359only" });
  await db.exec(B2_DEPENDENCIES);
  if (upTo === "0359") return db;
  await db.exec(sql);
  if (process.env.REFUND_HARNESS_STAGE === "0364" && sql === M0362) {
    await db.exec(read("0364_catering_refund_digest.sql"));
  }
  return db;
}

/** The three listings, exactly as catering_refund_notices_installed() computes them. */
export async function literals(db) {
  const one = async (q) => (await db.query(q)).rows[0].v;
  const columns = await one(`select md5(string_agg(c.table_name || '.' || c.column_name || ':' || c.data_type || ':' || c.is_nullable || ':' || coalesce(c.column_default, ''),
                        '|' order by c.table_name, c.column_name)) as v
    from information_schema.columns c
   where c.table_schema = 'public'
     and c.table_name in ('catering_refund_notice_control', 'catering_refund_notice_occurrences', 'catering_refund_notices')`);
  const constraints = await one(`select md5(string_agg(k.conrelid::regclass::text || ':' || k.conname || ':' || k.contype::text || ':' || pg_get_constraintdef(k.oid)
                          || ':' || k.confdeltype::text || k.confupdtype::text || ':' || k.convalidated::text,
                        '|' order by k.conrelid::regclass::text, k.conname)) as v
    from pg_constraint k
   where k.conrelid in ('public.catering_refund_notice_control'::regclass, 'public.catering_refund_notice_occurrences'::regclass,
                        'public.catering_refund_notices'::regclass)
     and k.contype <> 'n'`);
  const functions = await one(`select string_agg(x.line, ';' order by x.line) as v from (
    select p.proname || '(' || oidvectortypes(p.proargtypes) || '):' || case when p.prosecdef then 'definer' else 'invoker' end
           || ':' || case
                when not exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee <> p.proowner) then 'private'
                when not exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                                  where a.grantee <> p.proowner and (a.grantee <> 'service_role'::regrole::oid or a.privilege_type <> 'EXECUTE' or a.is_grantable))
                 and has_function_privilege('service_role', p.oid, 'EXECUTE') then 'worker'
                else 'other' end
           || ':' || case when p.proname in ('catering_refund_notices_installed', 'catering_refund_notice_reversal_mail') then '-'
                          else md5(regexp_replace(p.prosrc, '[^\\x21-\\x7E]+', '', 'g')) end as line
      from pg_proc p
     where p.pronamespace = 'public'::regnamespace
       and (p.proname like 'catering\\_refund\\_notice%' or p.proname = 'catering_refund_b2_ready')) x`);
  return { columns, constraints, functions };
}

/** The literal block of the file as written. */
export function fileLiterals(sql = M0362) {
  const pick = (name) => {
    const m = sql.match(new RegExp(`  ${name} constant text := '((?:[^']|'')*)';`));
    if (!m) throw new Error(`0362: literal ${name} not found`);
    return m[1].replace(/''/g, "'");
  };
  return { columns: pick("c_columns"), constraints: pick("c_constraints"), functions: pick("c_functions") };
}

/** The file with its assertion block removed (the literal generator applies this, then reads the catalog). */
export const withoutAssertions = (sql = M0362) => sql.replace(/-- @@ASSERT-BEGIN@@[\s\S]*?-- @@ASSERT-END@@\n/, "");
