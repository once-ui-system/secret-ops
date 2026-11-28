#!/usr/bin/env node
/**
 * Give one Vercel project its own Bunny storage: find or create a storage
 * zone and the pull zone in front of it, then write BUNNY_STORAGE_ZONE,
 * BUNNY_STORAGE_ACCESS_KEY, BUNNY_CDN_HOST (and BUNNY_STORAGE_REGION outside
 * Falkenstein) to the project's Preview and Production, as sensitive values.
 * Running it again finds the same zones and rewrites the same values.
 * Never writes BUNNY_CDN_TOKEN_KEY: stored film and post URLs must not expire.
 * Doesn't redeploy: the values apply from the project's next deployment.
 *
 *   node scripts/bunny-storage.mjs <vercel-project> <zone-name> [--region DE] [--cdn-host cdn.example.com] [--dry-run]
 *
 * --cdn-host: a custom hostname already added to the pull zone (Bunny > Pull
 * zone > Hostnames, with its CNAME and free SSL); without it, the zone's own
 * <zone>.b-cdn.net.
 *
 * Env: BUNNY_API_KEY (Bunny account API key), VERCEL_TOKEN, VERCEL_TEAM_ID.
 */
import { appendFileSync } from "node:fs";
import { bunnyClient, cdnHostOf, regionEnvOf } from "./lib/bunny.mjs";
import { vercelClient } from "./lib/vercel.mjs";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const regionAt = args.indexOf("--region");
const region = regionAt >= 0 ? args[regionAt + 1] : "DE";
const hostAt = args.indexOf("--cdn-host");
const customHost = hostAt >= 0 ? (args[hostAt + 1] || "").trim().toLowerCase() : "";
const valueAt = new Set([regionAt, hostAt].filter((i) => i >= 0).map((i) => i + 1));
const [project, zone] = args.filter((a, i) => !a.startsWith("--") && !valueAt.has(i));
if (customHost && !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(customHost)) {
  console.error("--cdn-host must be a bare hostname, like cdn.example.com");
  process.exit(2);
}
if (!project || !/^[a-z0-9-]{4,60}$/.test(zone || "")) {
  console.error("usage: bunny-storage.mjs <vercel-project> <zone-name: a-z, 0-9, dashes> [--region DE] [--dry-run]");
  process.exit(2);
}

const summary = [];
const log = (line) => {
  console.log(line);
  summary.push(`- ${line}`);
};
const mask = (value) => {
  if (process.env.GITHUB_ACTIONS) console.log(`::add-mask::${value}`);
};
const TARGETS = ["preview", "production"];

async function main() {
  if (!process.env.BUNNY_API_KEY) throw new Error("BUNNY_API_KEY is empty: add the Bunny account API key to the rotation environment");
  mask(process.env.BUNNY_API_KEY);
  const bunny = bunnyClient({ apiKey: process.env.BUNNY_API_KEY });
  const vercel = vercelClient({ token: process.env.VERCEL_TOKEN, teamId: process.env.VERCEL_TEAM_ID });

  // 1. Storage zone
  let storage = await bunny.findStorageZone(zone);
  if (storage) log(`storage zone ${zone} exists (id ${storage.Id}, region ${storage.Region})`);
  else if (dryRun) log(`would create storage zone ${zone} in ${region}`);
  else {
    storage = await bunny.createStorageZone(zone, region);
    log(`created storage zone ${zone} (id ${storage.Id}, region ${storage.Region})`);
  }

  // 2. Pull zone in front of it
  let pull = await bunny.findPullZone(zone);
  if (pull) log(`pull zone ${zone} exists (id ${pull.Id}, origin storage zone ${pull.StorageZoneId})`);
  else if (dryRun) log(`would create pull zone ${zone} on storage zone ${zone}`);
  else {
    pull = await bunny.createPullZone(zone, storage.Id);
    log(`created pull zone ${zone} (id ${pull.Id})`);
  }
  if (pull && storage && pull.StorageZoneId && pull.StorageZoneId !== storage.Id) {
    throw new Error(`pull zone ${zone} points at storage zone ${pull.StorageZoneId}, not ${storage.Id}; pick another zone name`);
  }

  if (customHost && pull && !(pull.Hostnames || []).some((h) => h.Value === customHost)) {
    throw new Error(`${customHost} isn't on pull zone ${zone} yet: add it under Hostnames in Bunny first`);
  }

  // 3. Vercel
  const values = {
    BUNNY_STORAGE_ZONE: zone,
    BUNNY_STORAGE_ACCESS_KEY: storage?.Password,
    BUNNY_CDN_HOST: customHost || (pull ? cdnHostOf(pull) : `${zone}.b-cdn.net`),
  };
  const regionEnv = regionEnvOf(storage?.Region || region);
  if (regionEnv) values.BUNNY_STORAGE_REGION = regionEnv;
  if (values.BUNNY_STORAGE_ACCESS_KEY) mask(values.BUNNY_STORAGE_ACCESS_KEY);

  const store = vercel.projectStore(project);
  for (const [key, value] of Object.entries(values)) {
    const existing = await store.list(key);
    const shown = key === "BUNNY_STORAGE_ACCESS_KEY" ? "(hidden)" : value;
    if (dryRun) {
      log(`would ${existing.length ? "update" : "add"} ${key} = ${shown} on ${project} (${TARGETS.join(", ")})`);
      continue;
    }
    if (!value) throw new Error(`no value for ${key}`);
    const same = existing.find((e) => TARGETS.every((t) => e.targets.includes(t)) && !e.gitBranch);
    if (same) {
      await store.updateValue(same.id, value);
      log(`updated ${key} = ${shown} on ${project}`);
    } else {
      await store.create({ key, value, targets: TARGETS });
      log(`added ${key} = ${shown} on ${project} (${TARGETS.join(", ")})`);
    }
  }
  log(dryRun ? "dry run: nothing changed" : `done: ${project} uses the values from its next deployment`);
}

main()
  .catch((err) => {
    log(`FAILED: ${err.message}`);
    process.exitCode = 1;
  })
  .finally(() => {
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Bunny storage for ${project}\n${summary.join("\n")}\n`);
  });
