import assert from "node:assert/strict";
import { test } from "node:test";
import { bunnyClient, cdnHostOf, regionEnvOf } from "../scripts/lib/bunny.mjs";

test("finds a zone by exact name in either list shape", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push([url, init.headers.AccessKey]);
    const body = url.includes("/storagezone")
      ? { Items: [{ Id: 1, Name: "chirio-assets-old" }, { Id: 2, Name: "chirio-assets" }] }
      : [{ Id: 9, Name: "chirio-assets", StorageZoneId: 2 }];
    return new Response(JSON.stringify(body), { status: 200 });
  };
  const bunny = bunnyClient({ apiKey: "k", fetchImpl });
  assert.equal((await bunny.findStorageZone("chirio-assets")).Id, 2);
  assert.equal((await bunny.findPullZone("chirio-assets")).Id, 9);
  assert.equal(calls[0][1], "k");
});

test("cdn host and region", () => {
  assert.equal(cdnHostOf({ Name: "z", Hostnames: [{ Value: "cdn.example.com" }, { Value: "z.b-cdn.net" }] }), "z.b-cdn.net");
  assert.equal(cdnHostOf({ Name: "z" }), "z.b-cdn.net");
  assert.equal(regionEnvOf("DE"), "");
  assert.equal(regionEnvOf("NY"), "ny");
});
