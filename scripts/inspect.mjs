#!/usr/bin/env node
/**
 * Reads one Supabase project's catalog and counts the objects in `public`
 * that the API roles (anon, authenticated) can reach. Changes nothing.
 *
 *   node scripts/inspect.mjs <database>
 *
 * It runs one fixed SELECT over pg_class and pg_proc: no table is read and
 * no SQL comes from the caller. This repo is public, so the log and the job
 * summary show counts only, never object names. To see which objects a count
 * covers, run the same query in the project's SQL editor.
 */
import { appendFileSync } from "node:fs";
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

async function main() {
  const [dbId] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  if (!dbId) throw new Error("usage: inspect.mjs <database>");
  const db = loadDatabases()[dbId];
  if (!db) throw new Error(`unknown database ${dbId}; add it to databases.json`);
  if (db.engine === "neon") throw new Error(`${dbId} is a Neon database: it has no anon or authenticated role to inspect`);

  const sb = supabaseClient({ token: process.env.SUPABASE_ACCESS_TOKEN });
  const rows = await sb.query(db.ref, CATALOG_COUNTS).catch((err) => {
    throw new Error(publicSqlError(err.message));
  });
  const lines = [`## Catalog counts: ${dbId} (${db.ref})`, "", ...countLines(rows?.[0]), "", "Nothing was changed. Names are not shown in this public log."];
  for (const l of lines) console.log(l);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
