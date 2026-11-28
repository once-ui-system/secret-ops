import { request } from "./http.mjs";

const API = "https://api.bunny.net";

/** Bunny's paged lists answer `{ Items }`; older endpoints answer a bare array. */
const items = (data) => (Array.isArray(data) ? data : data?.Items || []);

/**
 * The few Bunny account API calls a storage setup needs: find or create a
 * storage zone and the pull zone in front of it. The account key never
 * leaves this process; the storage zone's password goes straight to Vercel.
 */
export function bunnyClient({ apiKey, fetchImpl }) {
  const call = (path, opts = {}) =>
    request(`${API}${path}`, { ...opts, headers: { AccessKey: apiKey, accept: "application/json" }, fetchImpl });

  async function findStorageZone(name) {
    const data = await call(`/storagezone?page=1&perPage=1000&search=${encodeURIComponent(name)}`);
    return items(data).find((z) => z.Name === name && !z.Deleted) || null;
  }

  async function findPullZone(name) {
    const data = await call(`/pullzone?page=1&perPage=1000&search=${encodeURIComponent(name)}`);
    return items(data).find((z) => z.Name === name) || null;
  }

  return {
    findStorageZone,
    findPullZone,
    createStorageZone: (name, region) => call(`/storagezone`, { method: "POST", body: { Name: name, Region: region } }),
    /** OriginType 2 = a storage zone as the origin. */
    createPullZone: (name, storageZoneId) =>
      call(`/pullzone`, { method: "POST", body: { Name: name, OriginType: 2, StorageZoneId: storageZoneId } }),
  };
}

/** The pull zone's own b-cdn.net host, which needs no DNS. */
export function cdnHostOf(pullZone) {
  const hosts = (pullZone?.Hostnames || []).map((h) => h.Value).filter(Boolean);
  return hosts.find((h) => h.endsWith(".b-cdn.net")) || hosts[0] || `${pullZone.Name}.b-cdn.net`;
}

/** Region code -> the storage host suffix an app's BUNNY_STORAGE_REGION names ("" = Falkenstein, the default). */
export function regionEnvOf(region) {
  const code = String(region || "DE").toUpperCase();
  return code === "DE" ? "" : code.toLowerCase();
}
