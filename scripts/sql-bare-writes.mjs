/**
 * The bare-write scanner: every UPDATE or DELETE statement with no WHERE clause inside a FUNCTION BODY of a migration.
 * PURE (no database, no network). Used by tests/sql-bare-writes-guard.test.ts (the CI guard) and by hand:
 *
 *   node scripts/sql-bare-writes.mjs [file.sql ...]        (default: every supabase/migrations/*.sql, in order)
 *
 * WHY (0363). Supabase loads pg-safeupdate for API (PostgREST) requests: inside such a request, an UPDATE or DELETE with
 * no WHERE clause raises 21000 "UPDATE requires a WHERE clause" -- also when the statement runs inside a SECURITY DEFINER
 * function (or a trigger) the request called. The SQL editor and direct connections do not load it, so a harness or a
 * sim check over a direct connection never sees the refusal (0359's F13 `catering_refund_sweep_begin` failed in prod
 * through the sweep's RPC this way, 2026-11-29). A statement that must touch every row says `where true`.
 *
 * WHAT IS A STATEMENT. Comments are stripped and every string literal (quoted, E'', dollar-quoted inside the body) is
 * blanked, so a keyword in a comment or in a literal is never a statement. An UPDATE is `update [only] <table> [[as]
 * <alias>] set`, not preceded by `do` (`on conflict ... do update set` is an INSERT); so `for update`, `for no key update`,
 * trigger and policy clauses (`before update`, `for update using`) are never statements. A DELETE is `delete from
 * <table>`. A statement ends at its `;` or at the `)` that closes the CTE holding it; it is BARE when no `where` appears at
 * its own parenthesis depth (a `where` inside a sub-select does not count). Dynamic SQL (`execute '...'`) is a literal
 * and is NOT scanned: `dynamic` lists every body that executes a string, for a person to read.
 *
 * WHICH BODY COUNTS. scanMigrations() replays the files in order: a later CREATE [OR REPLACE] of the same function
 * (name + argument types) replaces the earlier body, a DROP FUNCTION removes it. `live` is what the migrations leave;
 * `all` is every definition in every file (the census of a file reads `all`).
 */
import { readFileSync, readdirSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** Mask comments (-> spaces, newlines kept) and string / dollar-quoted literals (-> one marker char per line kept). */
export function mask(text, { keepTopLevelDollar = false } = {}) {
  let out = "";
  const n = text.length;
  let i = 0;
  const blank = (s) => s.replace(/[^\n]/g, " ");
  while (i < n) {
    const c = text[i];
    const d = text[i + 1];
    if (c === "-" && d === "-") {
      const j = text.indexOf("\n", i);
      const end = j < 0 ? n : j;
      out += blank(text.slice(i, end));
      i = end;
    } else if (c === "/" && d === "*") {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (text[j] === "/" && text[j + 1] === "*") { depth++; j += 2; } else if (text[j] === "*" && text[j + 1] === "/") { depth--; j += 2; } else j++;
      }
      out += blank(text.slice(i, j));
      i = j;
    } else if (c === "'" || ((c === "e" || c === "E") && d === "'" && !/[\w$]/.test(text[i - 1] ?? ""))) {
      const escapes = c !== "'";
      let j = escapes ? i + 2 : i + 1;
      while (j < n) {
        if (escapes && text[j] === "\\") { j += 2; continue; }
        if (text[j] === "'") { if (text[j + 1] === "'") { j += 2; continue; } j++; break; }
        j++;
      }
      out += `'${blank(text.slice(i + 1, j - 1))}'`.padEnd(j - i, " ");
      i = j;
    } else if (c === '"') {
      const j = text.indexOf('"', i + 1);
      const end = j < 0 ? n : j + 1;
      out += text.slice(i, end);
      i = end;
    } else if (c === "$" && !/[\w$]/.test(text[i - 1] ?? "")) {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(i));
      if (!m) { out += c; i++; continue; }
      const tag = m[0];
      const close = text.indexOf(tag, i + tag.length);
      const end = close < 0 ? n : close + tag.length;
      if (keepTopLevelDollar) out += text.slice(i, end);
      else out += `${tag}${blank(text.slice(i + tag.length, end - tag.length))}${close < 0 ? "" : tag}`;
      i = end;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

const IDENT = String.raw`(?:"[^"]+"|[a-z_][a-z0-9_$]*)`;
const QUAL = String.raw`${IDENT}(?:\s*\.\s*${IDENT})?`;
const UPDATE_RE = new RegExp(String.raw`\bupdate\s+(?:only\s+)?(${QUAL})(?:\s+(?:as\s+)?(?!set\b)${IDENT})?\s+set\b`, "g");
const DELETE_RE = new RegExp(String.raw`\bdelete\s+from\s+(?:only\s+)?(${QUAL})`, "g");

/** The end of the statement starting at `from` in the masked, lower-cased body, and whether it has its own WHERE. */
function statementAt(body, from) {
  let depth = 0;
  let where = false;
  let i = from;
  for (; i < body.length; i++) {
    const c = body[i];
    if (c === "(") depth++;
    else if (c === ")") { if (depth === 0) break; depth--; }
    else if (c === ";" && depth === 0) break;
    else if (depth === 0 && c === "w" && /^where\b/.test(body.slice(i, i + 6)) && !/[a-z0-9_$]/.test(body[i - 1] ?? "")) where = true;
  }
  return { end: i, where };
}

/** Every UPDATE / DELETE statement of one function body: { kind, table, where, offset }. */
export function writesOf(body) {
  const m = mask(body).toLowerCase();
  const out = [];
  for (const re of [UPDATE_RE, DELETE_RE]) {
    re.lastIndex = 0;
    for (let x; (x = re.exec(m)); ) {
      const before = m.slice(0, x.index).trimEnd();
      if (re === UPDATE_RE && /\bdo$/.test(before)) continue; // on conflict ... do update set: an INSERT
      const st = statementAt(m, x.index);
      out.push({ kind: re === UPDATE_RE ? "update" : "delete", table: x[1].replace(/\s+/g, ""), where: st.where, offset: x.index,
        text: body.slice(x.index, st.end).replace(/\s+/g, " ").trim().slice(0, 160) });
    }
  }
  return out.sort((a, b) => a.offset - b.offset);
}

const MULTI = new Set(["timestamp", "time", "double", "character", "bit", "interval", "national", "varying", "with", "without", "precision", "zone"]);
const ALIAS = { timestamptz: "timestamp with time zone", "timestamp with time zone": "timestamp with time zone", timestamp: "timestamp without time zone",
  "timestamp without time zone": "timestamp without time zone", int: "integer", int4: "integer", int8: "bigint", int2: "smallint", bool: "boolean",
  varchar: "character varying", float8: "double precision", float4: "real", decimal: "numeric" };

/** Normalized argument TYPES of a parameter list (names, modes and defaults dropped). */
export function argTypes(list) {
  const parts = [];
  let depth = 0;
  let cur = "";
  for (const c of list) {
    if (c === "(") depth++;
    if (c === ")") depth--;
    if (c === "," && depth === 0) { parts.push(cur); cur = ""; } else cur += c;
  }
  if (cur.trim()) parts.push(cur);
  return parts.map((p) => {
    let s = p.replace(/\s+(default|=)\s[\s\S]*$/i, "").trim().toLowerCase().replace(/\s+/g, " ");
    s = s.replace(/^(in|out|inout|variadic) /, "");
    const t = s.split(" ");
    if (t.length >= 2 && !MULTI.has(t[0]) && !/^"/.test(t[0]) && !/[([]/.test(t[0])) s = t.slice(1).join(" ");
    s = s.replace(/^public\./, "");
    const arr = s.endsWith("[]");
    const base = arr ? s.slice(0, -2) : s;
    return (ALIAS[base] ?? base.replace(/\(.*\)$/, (x) => x)) + (arr ? "[]" : "");
  }).join(", ");
}

const lineAt = (text, offset) => text.slice(0, offset).split("\n").length;

/** Every function definition (and drop) of one migration text, in file order. */
export function definitionsOf(text, file = "?") {
  const top = mask(text).toLowerCase(); // literals and dollar bodies blanked: only top-level SQL is visible
  const out = [];
  const re = /\b(create(?:\s+or\s+replace)?\s+function|drop\s+function(?:\s+if\s+exists)?)\s+((?:"?[a-z_][a-z0-9_]*"?\s*\.\s*)?"?[a-z_][a-z0-9_]*"?)\s*(\()?/g;
  for (let x; (x = re.exec(top)); ) {
    const isDrop = x[1].startsWith("drop");
    const qname = x[2].replace(/[\s"]/g, "");
    const name = qname.includes(".") ? qname : `public.${qname}`;
    let args = null;
    let after = x.index + x[0].length;
    if (x[3]) {
      let depth = 1;
      let j = after;
      for (; j < top.length && depth > 0; j++) { if (top[j] === "(") depth++; else if (top[j] === ")") depth--; }
      args = argTypes(text.slice(after, j - 1));
      after = j;
    }
    if (isDrop) { out.push({ op: "drop", name, args, file, line: lineAt(text, x.index) }); continue; }
    // the body: the first dollar-quoted literal after the header (the header's own text never holds one)
    const open = /\$([A-Za-z_][A-Za-z0-9_]*)?\$/g;
    open.lastIndex = after;
    const o = open.exec(text);
    if (!o) throw new Error(`${file}:${lineAt(text, x.index)}: ${name}: no dollar-quoted body`);
    const close = text.indexOf(o[0], o.index + o[0].length);
    if (close < 0) throw new Error(`${file}:${lineAt(text, x.index)}: ${name}: unterminated body`);
    const header = top.slice(x.index, o.index);
    if (/;/.test(header)) throw new Error(`${file}:${lineAt(text, x.index)}: ${name}: the header ends before a dollar-quoted body`);
    const bodyStart = o.index + o[0].length;
    const body = text.slice(bodyStart, close);
    const tail = top.slice(close + o[0].length, close + o[0].length + 400);
    const trigger = /\breturns\s+trigger\b/.test(header);
    const definer = /\bsecurity\s+definer\b/.test(header) || /^[^;]*\bsecurity\s+definer\b/.test(tail);
    const writes = writesOf(body).map((w) => ({ ...w, line: lineAt(text, bodyStart + w.offset) }));
    const dynamic = /\bexecute\s+(?!function\b|procedure\b)/i.test(mask(body).replace(/\bexecute\s+on\b/gi, ""));
    out.push({ op: "create", name, args, file, line: lineAt(text, x.index), trigger, definer, writes, dynamic });
    re.lastIndex = close + o[0].length;
  }
  return out;
}

/** Replay migrations in order. `live`: key -> the definition the migrations leave. `all`: every definition. */
export function scanMigrations(files) {
  const live = new Map();
  const all = [];
  for (const { file, text } of files) {
    for (const d of definitionsOf(text, file)) {
      if (d.op === "drop") {
        if (d.args === null) { for (const k of [...live.keys()]) if (k.startsWith(`${d.name}(`)) live.delete(k); }
        else live.delete(`${d.name}(${d.args})`);
        continue;
      }
      all.push(d);
      live.set(`${d.name}(${d.args ?? ""})`, d);
    }
  }
  return { live, all };
}

export const bare = (defs) => defs.flatMap((d) => d.writes.filter((w) => !w.where).map((w) => ({ fn: `${d.name}(${d.args ?? ""})`, file: d.file,
  line: w.line, kind: w.kind, table: w.table, trigger: d.trigger, definer: d.definer, text: w.text })));

export function migrationFiles(dir = new URL("../supabase/migrations/", import.meta.url)) {
  return readdirSync(dir).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort()
    .map((f) => ({ file: f, text: readFileSync(new URL(f, dir), "utf8").replace(/\r\n/g, "\n") }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const files = args.length ? args.map((f) => ({ file: f, text: readFileSync(f, "utf8").replace(/\r\n/g, "\n") })) : migrationFiles();
  const { live, all } = scanMigrations(files);
  const hits = bare(args.length ? all : [...live.values()]);
  console.log(JSON.stringify({ files: files.length, definitions: all.length, live: live.size,
    dynamic: [...(args.length ? all : [...live.values()])].filter((d) => d.dynamic).map((d) => `${d.name}(${d.args ?? ""}) ${d.file}:${d.line}`).length }));
  for (const h of hits) console.log(`${h.file}:${h.line}\t${h.fn}\t${h.kind} ${h.table}\t${h.trigger ? "trigger" : h.definer ? "definer" : "invoker"}\t${h.text}`);
  console.log(`${hits.length} bare write(s)`);
}
