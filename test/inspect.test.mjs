import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { CATALOG_COUNTS, CATALOG_NAMES, SEALED_BYTES, countLines, listObjects, seal, unseal } from "../scripts/inspect.mjs";
import { splitStatements } from "../scripts/lib/sql.mjs";

const ROW = {
  views: 4, views_owner_anon: 1, views_owner_auth: 0, matviews: 0, matviews_api: 0,
  tables_no_rls_api: 0, definer_functions: 12, definer_anon: 1, definer_auth: 5, definer_no_search_path: 2,
};

for (const [name, sql] of [["counts", CATALOG_COUNTS], ["names", CATALOG_NAMES]]) {
  test(`the ${name} query is one read-only statement over the catalog`, () => {
    assert.equal(splitStatements(sql).length, 1);
    assert.match(sql.trim(), /^(with|select)\b/i);
    const bare = sql.replace(/'[^']*'/g, "''");
    assert.doesNotMatch(bare, /\b(insert|update|delete|create|alter|drop|grant|revoke|truncate|copy|call|do|execute|into)\b/i);
    const read = [...bare.matchAll(/\b(?:from|join)\s+([a-z_][\w.]*)/gi)].map((m) => m[1]);
    for (const n of read) assert.match(n, /^(pg_class|pg_namespace|pg_depend|pg_proc|rel|fn|unnest)$/, n);
  });
}

test("the count lines hold counts and no names", () => {
  const lines = countLines(ROW);
  assert.equal(lines.length, Object.keys(ROW).length);
  assert.ok(lines.every((l) => /^- [A-Za-z_ ,()]+: \d+$/.test(l)));
});

test("refuses a row that is not counts", () => {
  assert.throws(() => countLines({ ...ROW, views: "email_subscribers" }));
  assert.throws(() => countLines({}));
  assert.throws(() => countLines(undefined));
});

test("a sealed result opens only with the private key and always has one length", () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
  const short = seal("views: 0", publicKey);
  const long = seal(`views: 4\n${"email_subscribers ".repeat(500)}`, publicKey);
  assert.equal(short.length, long.length);
  assert.doesNotMatch(long, /email_subscribers/);
  assert.equal(unseal(short, privateKey, 256), "views: 0");
  assert.match(unseal(long, privateKey, 256), /^views: 4\nemail_subscribers/);
  const huge = seal("x".repeat(SEALED_BYTES * 2), publicKey);
  assert.equal(huge.length, short.length);
  assert.match(unseal(huge, privateKey, 256), /\[cut\]$/);
  const other = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
  assert.throws(() => unseal(short, other.privateKey, 256));
});

test("refuses an object list that is not a list, without quoting it", () => {
  assert.equal(listObjects(null), "[]");
  assert.match(listObjects('[{"name":"v"}]'), /"name": "v"/);
  assert.throws(() => listObjects("secret_view"), (e) => !/secret_view/.test(e.message));
});
