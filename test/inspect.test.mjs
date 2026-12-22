import { test } from "node:test";
import assert from "node:assert/strict";
import { CATALOG_COUNTS, countLines } from "../scripts/inspect.mjs";
import { splitStatements } from "../scripts/lib/sql.mjs";

const ROW = {
  views: 4, views_owner_anon: 1, views_owner_auth: 0, matviews: 0, matviews_api: 0,
  tables_no_rls_api: 0, definer_functions: 12, definer_anon: 1, definer_auth: 5, definer_no_search_path: 2,
};

test("the catalog query is one read-only statement over the catalog", () => {
  assert.equal(splitStatements(CATALOG_COUNTS).length, 1);
  assert.match(CATALOG_COUNTS.trim(), /^with\b/i);
  const bare = CATALOG_COUNTS.replace(/'[^']*'/g, "''");
  assert.doesNotMatch(bare, /\b(insert|update|delete|create|alter|drop|grant|revoke|truncate|copy|call|do|execute)\b/i);
  const read = [...CATALOG_COUNTS.matchAll(/\b(?:from|join)\s+([a-z_][\w.]*)/gi)].map((m) => m[1]);
  for (const name of read) assert.match(name, /^(pg_class|pg_namespace|pg_depend|pg_proc|rel|fn|unnest)$/, name);
});

test("the summary holds counts and no names", () => {
  const lines = countLines(ROW);
  assert.equal(lines.length, Object.keys(ROW).length);
  assert.ok(lines.every((l) => /^- [A-Za-z_ ,()]+: \d+$/.test(l)));
});

test("refuses a row that is not counts", () => {
  assert.throws(() => countLines({ ...ROW, views: "email_subscribers" }));
  assert.throws(() => countLines({}));
  assert.throws(() => countLines(undefined));
});
