#!/usr/bin/env node
/**
 * Reads one Supabase project's catalog and reports what the API roles (anon,
 * authenticated) can reach in `public`. Changes nothing.
 *
 *   node scripts/inspect.mjs <database>
 *
 * It runs fixed SELECTs over pg_class and pg_proc: no table is read and no
 * SQL comes from the caller. This repo and its run logs are public, and even
 * a count would tell a reader which project has something open. So the log
 * says only that the check finished, followed by the result sealed for the
 * key in inspect-key.pub.pem. Every sealed result has the same length. The
 * private key is kept outside this repo, with the people who run the review.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { constants, createCipheriv, createDecipheriv, privateDecrypt, publicEncrypt, randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { supabaseClient } from "./lib/supabase.mjs";
import { publicSqlError } from "./lib/sql.mjs";
import { loadDatabases } from "./migrate.mjs";

/** One row of counts. Views and functions owned by extensions are left out. */
export const CATALOG_COUNTS = `
with rel as (
  select c.oid, c.relkind, c.relrowsecurity,
         coalesce(c.reloptions, '{}') && array['security_invoker=true', 'security_invoker=on', 'security_invoker=1'] as invoker,
         has_table_privilege('anon', c.oid, 'select') as anon_read,
         has_table_privilege('authenticated', c.oid, 'select') as auth_read
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public'
    and c.relkind in ('r', 'p', 'v', 'm')
    and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e')
), fn as (
  select p.oid,
         has_function_privilege('anon', p.oid, 'execute') as anon_run,
         has_function_privilege('authenticated', p.oid, 'execute') as auth_run,
         exists (select 1 from unnest(coalesce(p.proconfig, '{}')) s where s like 'search_path=%') as pinned
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public'
    and p.prosecdef
    and p.prorettype not in ('trigger'::regtype, 'event_trigger'::regtype)
    and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
)
select
  (select count(*) from rel where relkind = 'v')::int as views,
  (select count(*) from rel where relkind = 'v' and not invoker and anon_read)::int as views_owner_anon,
  (select count(*) from rel where relkind = 'v' and not invoker and auth_read and not anon_read)::int as views_owner_auth,
  (select count(*) from rel where relkind = 'm')::int as matviews,
  (select count(*) from rel where relkind = 'm' and (anon_read or auth_read))::int as matviews_api,
  (select count(*) from rel where relkind in ('r', 'p') and not relrowsecurity and (anon_read or auth_read))::int as tables_no_rls_api,
  (select count(*) from fn)::int as definer_functions,
  (select count(*) from fn where anon_run)::int as definer_anon,
  (select count(*) from fn where auth_run and not anon_run)::int as definer_auth,
  (select count(*) from fn where not pinned)::int as definer_no_search_path
`;

/**
 * The objects behind the counts: names, what each API role may do, and who
 * granted it (a revoke by another role leaves such a grant in place). Still
 * catalog only.
 */
export const CATALOG_NAMES = `
select coalesce(json_agg(x order by x.kind, x.name), '[]'::json) as objects from (
  select case c.relkind when 'v' then 'view' when 'm' then 'matview' else 'table' end as kind,
         c.relname::text as name,
         has_table_privilege('anon', c.oid, 'select') as anon,
         has_table_privilege('authenticated', c.oid, 'select') as auth,
         case when c.relkind = 'v' and coalesce(c.reloptions, '{}') && array['security_invoker=true', 'security_invoker=on', 'security_invoker=1'] then 'runs as the caller'
              when c.relkind = 'v' then 'runs as its owner'
              when c.relkind = 'm' then 'stored copy'
              else 'no row level security' end as note,
         (select string_agg(distinct a.grantor::regrole::text, ',') from aclexplode(c.relacl) a
           where a.grantee = 0 or a.grantee in (select r.oid from pg_roles r where r.rolname in ('anon', 'authenticated'))) as granted_by
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public'
    and (c.relkind in ('v', 'm') or (c.relkind in ('r', 'p') and not c.relrowsecurity))
    and (has_table_privilege('anon', c.oid, 'select') or has_table_privilege('authenticated', c.oid, 'select'))
    and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e')
  union all
  select 'definer_function', p.oid::regprocedure::text,
         has_function_privilege('anon', p.oid, 'execute'),
         has_function_privilege('authenticated', p.oid, 'execute'),
         case when exists (select 1 from unnest(coalesce(p.proconfig, '{}')) s where s like 'search_path=%') then 'search_path fixed' else 'search_path not fixed' end,
         case when p.proacl is null then 'default (never revoked from PUBLIC)'
              else (select string_agg(distinct a.grantor::regrole::text, ',') from aclexplode(p.proacl) a
                     where a.grantee = 0 or a.grantee in (select r.oid from pg_roles r where r.rolname in ('anon', 'authenticated'))) end
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public'
    and p.prosecdef
    and p.prorettype not in ('trigger'::regtype, 'event_trigger'::regtype)
    and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute'))
    and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
) x
`;

/**
 * Every table in public an API role holds a grant on, row level security on
 * or off: what anon and authenticated may do (s, i, u, d for select, insert,
 * update, delete; "some columns" for a grant on columns only), how many policies the table has, how many of them let
 * everyone through (no condition, for PUBLIC or an API role), and who made
 * the grants. A table with row level security on, a grant and no policy is
 * closed, but only until someone adds a policy. Catalog only.
 */
export const CATALOG_TABLES = `
select coalesce(json_agg(x order by x.name), '[]'::json) as tables from (
  select c.relname::text as name,
         c.relrowsecurity as rls,
         concat(case when has_table_privilege('anon', c.oid, 'select') then 's' end,
                case when has_table_privilege('anon', c.oid, 'insert') then 'i' end,
                case when has_table_privilege('anon', c.oid, 'update') then 'u' end,
                case when has_table_privilege('anon', c.oid, 'delete') then 'd' end) as anon,
         concat(case when has_table_privilege('authenticated', c.oid, 'select') then 's' end,
                case when has_table_privilege('authenticated', c.oid, 'insert') then 'i' end,
                case when has_table_privilege('authenticated', c.oid, 'update') then 'u' end,
                case when has_table_privilege('authenticated', c.oid, 'delete') then 'd' end) as auth,
         has_any_column_privilege('anon', c.oid, 'select, insert, update') as anon_columns,
         has_any_column_privilege('authenticated', c.oid, 'select, insert, update') as auth_columns,
         (select count(*) from pg_policy p where p.polrelid = c.oid)::int as policies,
         (select count(*) from pg_policy p
           where p.polrelid = c.oid
             and (p.polroles = '{0}' or p.polroles && array(select r.oid from pg_roles r where r.rolname in ('anon', 'authenticated')))
             and coalesce(pg_get_expr(p.polqual, p.polrelid), 'true') = 'true'
             and coalesce(pg_get_expr(p.polwithcheck, p.polrelid), 'true') = 'true')::int as open_policies,
         (select string_agg(distinct a.grantor::regrole::text, ',') from aclexplode(c.relacl) a
           where a.grantee = 0 or a.grantee in (select r.oid from pg_roles r where r.rolname in ('anon', 'authenticated'))) as granted_by
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public'
    and c.relkind in ('r', 'p')
    and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e')
    and (has_any_column_privilege('anon', c.oid, 'select, insert, update') or has_table_privilege('anon', c.oid, 'delete')
      or has_any_column_privilege('authenticated', c.oid, 'select, insert, update') or has_table_privilege('authenticated', c.oid, 'delete'))
) x
`;

/** Every sealed result is this long, so its size says nothing about its content. */
export const SEALED_BYTES = 128 * 1024;

/**
 * Seals text for the holder of the private key: a random AES-256-GCM key
 * wrapped with RSA-OAEP, the text padded to SEALED_BYTES. Text that does not
 * fit is cut, with a marker, rather than allowed to change the length.
 */
export function seal(text, publicKeyPem) {
  let body = Buffer.from(text, "utf8");
  if (body.length > SEALED_BYTES - 4) body = Buffer.concat([body.subarray(0, SEALED_BYTES - 16), Buffer.from("\n[cut]")]);
  const padded = Buffer.alloc(SEALED_BYTES);
  padded.writeUInt32BE(body.length, 0);
  body.copy(padded, 4);
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(padded), cipher.final()]);
  const wrapped = publicEncrypt({ key: publicKeyPem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, key);
  return Buffer.concat([wrapped, iv, cipher.getAuthTag(), data]).toString("base64");
}

/** The reverse of seal, for whoever holds the private key. */
export function unseal(sealed, privateKeyPem, wrappedBytes = 512) {
  const buf = Buffer.from(sealed.replace(/\s+/g, ""), "base64");
  const key = privateDecrypt({ key: privateKeyPem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, buf.subarray(0, wrappedBytes));
  const decipher = createDecipheriv("aes-256-gcm", key, buf.subarray(wrappedBytes, wrappedBytes + 12));
  decipher.setAuthTag(buf.subarray(wrappedBytes + 12, wrappedBytes + 28));
  const padded = Buffer.concat([decipher.update(buf.subarray(wrappedBytes + 28)), decipher.final()]);
  return padded.subarray(4, 4 + padded.readUInt32BE(0)).toString("utf8");
}

const LABELS = [
  ["views", "Views in public"],
  ["views_owner_anon", "Views that run as their owner and anon can read"],
  ["views_owner_auth", "Views that run as their owner and only authenticated can read"],
  ["matviews", "Materialized views in public"],
  ["matviews_api", "Materialized views anon or authenticated can read"],
  ["tables_no_rls_api", "Tables without row level security that anon or authenticated can read"],
  ["definer_functions", "SECURITY DEFINER functions in public (triggers left out)"],
  ["definer_anon", "SECURITY DEFINER functions anon can run"],
  ["definer_auth", "SECURITY DEFINER functions only authenticated can run"],
  ["definer_no_search_path", "SECURITY DEFINER functions without a fixed search_path"],
];

/** The summary lines for one row of counts. Refuses anything that is not a count. */
export function countLines(row) {
  return LABELS.map(([key, label]) => {
    const n = row?.[key];
    if (!Number.isInteger(n) || n < 0) throw new Error(`the catalog query returned no count for ${key}`);
    return `- ${label}: ${n}`;
  });
}

/** A JSON list from the API, parsed. A value that isn't a list is refused without quoting it. */
function asList(value, what) {
  let list = value ?? [];
  if (typeof list === "string") {
    try {
      list = JSON.parse(list);
    } catch {
      list = null;
    }
  }
  if (!Array.isArray(list)) throw new Error(`the catalog query returned no ${what} list`);
  return list;
}

const roles = (o) => [o.anon && "anon", o.auth && "authenticated"].filter(Boolean).join("+");

/** The objects behind the counts, one line each. */
export function listObjects(objects) {
  const list = asList(objects, "object");
  if (!list.length) return "(none)";
  return list.map((o) => `${o.kind} ${o.name} | ${roles(o)} | ${o.note} | granted by ${o.granted_by ?? "?"}`).join("\n");
}

/** The tables an API role holds a grant on, one line each. */
export function listTables(tables) {
  const list = asList(tables, "table");
  if (!list.length) return "(none)";
  return list
    .map((t) => `${t.name} | rls ${t.rls ? "on" : "OFF"} | anon ${t.anon || (t.anon_columns ? "some columns" : "-")} | authenticated ${t.auth || (t.auth_columns ? "some columns" : "-")} | policies ${t.policies}, open ${t.open_policies} | granted by ${t.granted_by ?? "?"}`)
    .join("\n");
}

async function main() {
  const [dbId] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  if (!dbId) throw new Error("usage: inspect.mjs <database>");
  const db = loadDatabases()[dbId];
  if (!db) throw new Error(`unknown database ${dbId}; add it to databases.json`);
  if (db.engine === "neon") throw new Error(`${dbId} is a Neon database: it has no anon or authenticated role to inspect`);

  const sb = supabaseClient({ token: process.env.SUPABASE_ACCESS_TOKEN });
  const run = (sql) =>
    sb.query(db.ref, sql).catch((err) => {
      throw new Error(publicSqlError(err.message));
    });
  const counts = await run(CATALOG_COUNTS);
  const names = await run(CATALOG_NAMES);
  const tables = await run(CATALOG_TABLES);
  const report = [
    `Catalog check: ${dbId} (${db.ref}) at ${new Date().toISOString()}`,
    "",
    ...countLines(counts?.[0]),
    "",
    "Views, tables without row level security and definer functions an API role can reach:",
    listObjects(names?.[0]?.objects),
    "",
    "Tables an API role holds a grant on (s select, i insert, u update, d delete):",
    listTables(tables?.[0]?.tables),
  ].join("\n");
  const publicKey = readFileSync(new URL("../inspect-key.pub.pem", import.meta.url), "utf8");
  const sealed = seal(report, publicKey);

  // Public from here on: no counts, no names.
  const lines = [`## Catalog check: ${dbId}`, "", "Check finished. Nothing was changed. The result is sealed below.", "", "```", ...sealed.match(/.{1,120}/g), "```"];
  for (const l of lines) console.log(l);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
