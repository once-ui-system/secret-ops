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
    and p.prorettype <> 'trigger'::regtype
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

/** The objects behind the counts: names and flags, still catalog only. */
export const CATALOG_NAMES = `
select coalesce(json_agg(x order by x.kind, x.name), '[]'::json) as objects from (
  select case c.relkind when 'v' then 'view' when 'm' then 'matview' else 'table' end as kind,
         c.relname::text as name,
         has_table_privilege('anon', c.oid, 'select') as anon,
         has_table_privilege('authenticated', c.oid, 'select') as auth,
         coalesce(c.reloptions, '{}') && array['security_invoker=true', 'security_invoker=on', 'security_invoker=1'] as invoker,
         c.relrowsecurity as rls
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
         exists (select 1 from unnest(coalesce(p.proconfig, '{}')) s where s like 'search_path=%'),
         null
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public'
    and p.prosecdef
    and p.prorettype <> 'trigger'::regtype
    and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute'))
    and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
) x
`;

/** Every sealed result is this long, so its size says nothing about its content. */
export const SEALED_BYTES = 64 * 1024;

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

/** The object list as text. A value that isn't a list is refused without quoting it. */
export function listObjects(objects) {
  let list = objects ?? [];
  if (typeof list === "string") {
    try {
      list = JSON.parse(list);
    } catch {
      list = null;
    }
  }
  if (!Array.isArray(list)) throw new Error("the catalog query returned no object list");
  return JSON.stringify(list, null, 1);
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
  const objects = names?.[0]?.objects;
  const report = [`Catalog check: ${dbId} (${db.ref}) at ${new Date().toISOString()}`, "", ...countLines(counts?.[0]), "", "Objects an API role can reach:", listObjects(objects)].join("\n");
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
