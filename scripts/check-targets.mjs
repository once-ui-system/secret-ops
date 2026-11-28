#!/usr/bin/env node
/** CI check: targets.json and databases.json are well formed and hold no values. */
import { readFileSync } from "node:fs";
import { loadTargets } from "./lib/targets.mjs";

const SOURCES = new Set(["supabase", "generated", "manual"]);
const VALUE_LIKE = /((sk|rk)_(live|test)_|whsec_|sb_secret_|re_)[A-Za-z0-9]{12,}|eyJhbGci/;
const KEYS = new Set(["source", "destinations", "smoke", "hold"]);
const errors = [];
const targets = loadTargets();
for (const [id, t] of Object.entries(targets)) {
  if (!/^[a-z0-9-]+\/[a-z0-9-]+$/.test(id)) errors.push(`${id}: id must be <app>/<secret>`);
  if (!SOURCES.has(t.source?.type)) errors.push(`${id}: unknown source.type`);
  if (t.source?.type === "supabase" && !/^[a-z]{20}$/.test(t.source.ref || "")) errors.push(`${id}: bad Supabase ref`);
  // The repo is public: why a target is held, and other notes, stay out of it.
  if ("hold" in t && t.hold !== true) errors.push(`${id}: hold must be true; keep the reason outside this public repo`);
  for (const k of Object.keys(t)) if (!KEYS.has(k)) errors.push(`${id}: unexpected field "${k}" (notes stay outside this public repo)`);
  for (const d of t.destinations || []) {
    if (!d.project || !/^[A-Z][A-Z0-9_]*$/.test(d.key || "")) errors.push(`${id}: destination needs project and an UPPER_CASE key`);
    if (d.key?.startsWith("NEXT_PUBLIC_")) errors.push(`${id}: ${d.key} is public, not a secret`);
    if (d.shared && !d.projectId) errors.push(`${id}: shared destination needs projectId`);
  }
}
if (VALUE_LIKE.test(JSON.stringify(targets))) errors.push("targets.json looks like it contains a secret value");
const databases = JSON.parse(readFileSync(new URL("../databases.json", import.meta.url), "utf8"));
for (const [id, d] of Object.entries(databases)) {
  if (!/^[a-z0-9-]+$/.test(id)) errors.push(`databases.json ${id}: id must be lowercase`);
  const repoOk = /^[\w.-]+\/[\w.-]+$/.test(d.repo || "") && !!d.dir;
  if (d.engine === "neon") {
    // A Neon database: its files re-run as a whole, in order; the connection string is a secret named here, never a value.
    if (!repoOk || !Array.isArray(d.files) || !d.files.length || !d.files.every((f) => /^[\w.-]+\.sql$/.test(f))) errors.push(`databases.json ${id}: needs repo, dir and files`);
    if (!/^[A-Z][A-Z0-9_]*_DATABASE_URL$/.test(d.secret || "")) errors.push(`databases.json ${id}: secret must name an UPPER_CASE ..._DATABASE_URL secret`);
    if ("ref" in d || "ordered" in d) errors.push(`databases.json ${id}: ref and ordered are for Supabase entries`);
  } else {
    if (d.engine !== undefined) errors.push(`databases.json ${id}: unknown engine`);
    if (!/^[a-z]{20}$/.test(d.ref || "")) errors.push(`databases.json ${id}: bad Supabase ref`);
    if (!repoOk || typeof d.ordered !== "boolean") errors.push(`databases.json ${id}: needs repo, dir and ordered`);
  }
  if (VALUE_LIKE.test(JSON.stringify(d)) || /postgres(ql)?:\/\//.test(JSON.stringify(d))) errors.push(`databases.json ${id}: looks like it holds a value`);
}
if (errors.length) {
  console.error(errors.join("\n"));
  process.exit(1);
}
console.log(`targets.json ok (${Object.keys(targets).length} targets)`);
