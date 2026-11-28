import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { filesChecksum, neonPlanId, publicPsqlError } from "../scripts/migrate-neon.mjs";

test("checksum matches neon/migrate.sh's", () => {
  const dir = mkdtempSync(join(tmpdir(), "neon-"));
  const files = [
    { path: "a.sql", raw: "create table if not exists a (id int);\n" },
    { path: "b.sql", raw: "select 1;" },
  ];
  for (const f of files) writeFileSync(join(dir, f.path), f.raw);
  const bash = execFileSync("bash", ["-c", 'for f in a.sql b.sql; do printf "%s\\n" "$f"; cat "$f"; done | sha256sum | cut -c1-16'], { cwd: dir, encoding: "utf8" }).trim();
  assert.equal(filesChecksum(files), bash);
});

test("plan id changes with contents", () => {
  const a = neonPlanId("sigilio", [{ path: "a.sql", sha256: "1" }]);
  assert.match(a, /^[0-9a-f]{12}$/);
  assert.notEqual(a, neonPlanId("sigilio", [{ path: "a.sql", sha256: "2" }]));
});

test("psql errors keep the file, line and code, never the message", () => {
  const out = publicPsqlError('psql:sigilio.sql:795: ERROR:  42P01\nLINE 1: select * from secret_table');
  assert.equal(out, "sigilio.sql:795, Postgres error 42P01 (undefined_table); the message is not shown in this public log");
  assert.doesNotMatch(publicPsqlError('psql: error: connection to server failed: password authentication failed for user "x"'), /password|user/);
});
