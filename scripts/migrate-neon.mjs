#!/usr/bin/env node
/**
 * Applies a repo's Neon schema files to its production database, with a
 * rehearsal first. The Neon counterpart of migrate.mjs, for databases.json
 * entries with "engine": "neon".
 *
 *   node scripts/migrate-neon.mjs <database> --source <dir> [--apply <plan>]
 *
 * These repos keep a few idempotent files (create ... if not exists) that are
 * re-run as a whole, in the order databases.json lists them, instead of
 * numbered migrations. Without --apply every file runs inside one transaction
 * that is rolled back, and the run prints a plan id: a hash of the database
 * id, the files and their contents. --apply <plan> refuses unless the plan id
 * still matches, rehearses again, then runs the files in one transaction with
 * a row in the repo's own `schema_runs` ledger (the table the repo's
 * neon/migrate.sh keeps, same checksum), so either everything lands or
 * nothing does. A run whose files match the last recorded run applies nothing.
 *
 * The connection string comes from DATABASE_URL (the workflow maps the
 * entry's `secret` onto it). This repo is public: logs and the summary show
 * file names, hashes and the Postgres error code with the file and line,
 * never SQL, query output or Postgres's own messages.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { loadDatabases, sha256 } from "./migrate.mjs";
import { SQLSTATE_NAMES } from "./lib/sql.mjs";

const LEDGER = `create table if not exists schema_runs (
  id          bigserial primary key,
  checksum    text not null,
  files       text[] not null,
  git_sha     text,
  run_url     text,
  applied_at  timestamptz not null default now()
);`;

/** The checksum neon/migrate.sh records: each name, a newline, the content, in order. */
export function filesChecksum(files) {
  const h = createHash("sha256");
  for (const f of files) h.update(`${f.path}\n`).update(f.raw);
  return h.digest("hex").slice(0, 16);
}

export function neonPlanId(dbId, files) {
  return sha256(JSON.stringify(["neon", dbId, files.map((f) => [f.path, f.sha256])])).slice(0, 12);
}

/** psql's error line reduced to where and which code: "sigilio.sql:120, Postgres error 42P07 (duplicate_table)". */
export function publicPsqlError(stderr) {
  const text = String(stderr ?? "");
  const m = /psql:([\w.-]+):(\d+):\s*(?:ERROR|FATAL):\s+([0-9A-Z]{5})\b/.exec(text);
  if (m) return `${m[1]}:${m[2]}, Postgres error ${m[3]}${SQLSTATE_NAMES[m[3]] ? ` (${SQLSTATE_NAMES[m[3]]})` : ""}; the message is not shown in this public log`;
  const code = /\b(?:ERROR|FATAL):\s+([0-9A-Z]{5})\b/.exec(text)?.[1];
  if (code) return `Postgres error ${code}${SQLSTATE_NAMES[code] ? ` (${SQLSTATE_NAMES[code]})` : ""}; the message is not shown in this public log`;
  return "psql failed (no error code in its output); the message is not shown in this public log";
}

/** psql variables are quoted with :'name'; values stay out of the script text. */
function psql(url, cwd, script, vars = {}) {
  const args = [url, "-X", "-q", "-At", "--no-psqlrc", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=sqlstate"];
  for (const [k, v] of Object.entries(vars)) args.push("-v", `${k}=${v}`);
  const res = spawnSync("psql", args, { cwd, input: script, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (res.error) throw new Error(`psql could not start (${res.error.code ?? "error"})`);
  if (res.status !== 0) throw new Error(publicPsqlError(res.stderr));
  return res.stdout;
}

const includes = (files) => files.map((f) => `\\i ${f.path}`).join("\n");

async function main() {
  const args = process.argv.slice(2);
  const opt = (name) => {
    const i = args.indexOf(name);
    return i === -1 ? undefined : args[i + 1];
  };
  const dbId = args.find((a, i) => !a.startsWith("--") && !["--source", "--apply"].includes(args[i - 1]));
  const source = opt("--source");
  const applyPlan = opt("--apply");
  if (!dbId || !source) throw new Error("usage: migrate-neon.mjs <database> --source <dir> [--apply <plan>]");

  const db = loadDatabases()[dbId];
  if (!db) throw new Error(`unknown database ${dbId}; add it to databases.json`);
  if (db.engine !== "neon") throw new Error(`${dbId} is not a Neon database; use migrate.mjs`);
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error(`DATABASE_URL is empty: add the secret ${db.secret} to the rotation environment`);
  const dir = join(source, db.dir);
  if (!existsSync(dir)) throw new Error(`${db.repo} has no ${db.dir}`);

  const commit = process.env.SOURCE_COMMIT || "";
  const lines = [`## ${applyPlan ? "Apply" : "Rehearsal"}: ${dbId} (Neon)`, "", `Source: ${db.repo}@${(commit || "?").slice(0, 7)}`, ""];

  const files = db.files.map((path) => {
    const file = join(dir, path);
    if (!existsSync(file)) throw new Error(`${path}: not in ${db.repo}/${db.dir}`);
    const raw = readFileSync(file, "utf8");
    return { path, raw, sha256: sha256(raw) };
  });
  const checksum = filesChecksum(files);
  const plan = neonPlanId(dbId, files);
  for (const f of files) sumLine(lines, `- ${f.path}: sha256 ${f.sha256.slice(0, 12)}`);

  const [hasLedger] = psql(url, dir, "select to_regclass('public.schema_runs') is not null;").trim().split("\n");
  const last = hasLedger === "t" ? psql(url, dir, "select checksum from schema_runs order by id desc limit 1;").trim() : "";
  if (last === checksum) {
    sumLine(lines, `- The files match the last recorded run (${checksum}). Nothing to apply.`);
    return finish(lines);
  }
  sumLine(lines, `- Last recorded run: ${last || "none"}; these files: ${checksum}.`);

  const quiet = "set client_min_messages = error;";
  try {
    psql(url, dir, `begin;\n${quiet}\n${includes(files)}\nrollback;\n`);
  } catch (err) {
    sumLine(lines, `- Rehearsal FAILED at ${err.message}`);
    sumLine(lines, "- Nothing was changed.");
    finish(lines);
    process.exit(1);
  }
  sumLine(lines, `- Rehearsal passed and was rolled back. Plan id: \`${plan}\``);

  if (!applyPlan) {
    sumLine(lines, `- To apply, run again with plan \`${plan}\`.`);
    return finish(lines);
  }
  if (applyPlan !== plan) throw new Error(`plan ${applyPlan} does not match ${plan}: the files or their contents changed since the rehearsal. Rehearse again.`);

  psql(
    url,
    dir,
    `begin;\n${quiet}\n${includes(files)}\n${LEDGER}\ninsert into schema_runs (checksum, files, git_sha, run_url) values (:'checksum', :'files', nullif(:'git_sha', ''), nullif(:'run_url', ''));\ncommit;\n`,
    { checksum, files: `{${files.map((f) => f.path).join(",")}}`, git_sha: commit, run_url: process.env.RUN_URL || "" },
  );
  sumLine(lines, `- Applied ${files.length} file(s) in one transaction, recorded in schema_runs (${checksum}).`);
  return finish(lines);
}

function sumLine(lines, l) {
  console.log(l);
  lines.push(l);
}

function finish(lines) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\n") + "\n");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err.message);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n**Failed:** ${err.message.replace(/\n/g, "; ")}\n`);
    process.exit(1);
  });
}
