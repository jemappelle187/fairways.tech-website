import { BlockList, isIP } from "node:net";

type Location = {
  city: string;
  region: string;
  country: string;
  network: string;
  asn: string;
  mapLink: string;
  radiusKm: number | null;
};
const cache = new Map<string, { expires: number; lookup: Promise<Location | null> }>();
let rateLimitedUntil = 0;

const privateOrReserved = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) privateOrReserved.addSubnet(network, prefix, "ipv4");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
// Protocol assignments and transition addresses do not identify an ordinary visitor endpoint.
privateOrReserved.addSubnet("2001::", 23, "ipv6");
privateOrReserved.addSubnet("2001:db8::", 32, "ipv6");
privateOrReserved.addSubnet("2002::", 16, "ipv6");
privateOrReserved.addSubnet("3fff::", 20, "ipv6");

function normalizedAddress(ip: string) {
  if (isIP(ip) === 4) return ip;
  if (isIP(ip) !== 6 || ip.includes("%")) return "";
  return new URL("http://[" + ip + "]/").hostname.slice(1, -1);
}


function coordinate(value: unknown, maximum: number) {
  if (typeof value !== "number" && !(typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value))) return null;
  const n = Number(value);
  return Number.isFinite(n) && Math.abs(n) <= maximum ? n.toFixed(3) : null;
}

export function ipMapLink(latitude: unknown, longitude: unknown) {
  const lat = coordinate(latitude, 90);
  const lon = coordinate(longitude, 180);
  if (lat === null || lon === null) return "";
  const url = "https://www.google.com/maps/search/?api=1&query=" + encodeURIComponent(lat + "," + lon);
  return "<" + url + "|" + lat + ", " + lon + ">";
}

function label(value: unknown) {
  return typeof value === "string"
    ? value.slice(0, 160).replace(/[^\p{L}\p{M}\p{N} .,'’()&-]/gu, "").trim()
    : "";
}

const countries = new Intl.DisplayNames(["en"], {type: "region"});

function edgeLabel(headers: Headers, field: string) {
  const raw = headers.get("x-vercel-ip-" + field) ?? "";
  try {
    return raw.length <= 200 ? label(decodeURIComponent(raw)) : "";
  } catch {
    return "";
  }
}

export function vercelIpLocation(headers: Headers): Location {
  const country = edgeLabel(headers, "country");
  return {
    city: edgeLabel(headers, "city"),
    region: edgeLabel(headers, "country-region"),
    country: /^[A-Z]{2}$/.test(country) ? countries.of(country) ?? country : country,
    network: "",
    asn: "",
    mapLink: ipMapLink(headers.get("x-vercel-ip-latitude"), headers.get("x-vercel-ip-longitude")),
    radiusKm: null,
  };
}

async function requestLocation(ip: string): Promise<Location | null> {
  const account = process.env.MAXMIND_ACCOUNT_ID?.trim();
  const key = process.env.MAXMIND_LICENSE_KEY?.trim();
  if (!account || !key) return null;
  try {
    const authorization = "Basic " + Buffer.from(account + ":" + key).toString("base64");
    const response = await fetch("https://geolite.info/geoip/v2.1/city/" + encodeURIComponent(ip), {
      cache: "no-store", redirect: "error", credentials: "omit", signal: AbortSignal.timeout(1500),
      headers: {Authorization: authorization, "User-Agent": "Fairways.Tech-Visit-Tracker/2.0"},
    });
    if (response.status === 402 || response.status === 429) rateLimitedUntil = Date.now() + 60_000;
    if (!response.ok) return null;
    const data = await response.json();
    const traits = data?.traits;
    if (typeof traits?.ip_address !== "string" || normalizedAddress(traits.ip_address) !== ip) return null;
    const region = Array.isArray(data.subdivisions) ? data.subdivisions.at(-1) : null;
    const location = data.location;
    const asn = traits.autonomous_system_number;
    const radius = location?.accuracy_radius;
    const result = {
      city: label(data.city?.names?.en),
      region: label(region?.names?.en),
      country: label(data.country?.names?.en ?? data.country?.iso_code),
      network: label(traits.autonomous_system_organization),
      asn: Number.isInteger(asn) && asn > 0 && asn <= 4294967295 ? "AS" + asn : "",
      mapLink: ipMapLink(location?.latitude, location?.longitude),
      radiusKm: Number.isSafeInteger(radius) && radius > 0 ? radius : null,
    };
    return result.city || result.region || result.country || result.mapLink ? result : null;
  } catch {
    return null;
  }
}

export function lookupIpLocation(address: string): Promise<Location | null> {
  const ip = normalizedAddress(address);
  const family = isIP(ip) === 4 ? "ipv4" : "ipv6";
  if (!ip || privateOrReserved.check(ip, family) || (family === "ipv6" && !globalV6.check(ip, family))) {
    return Promise.resolve(null);
  }
  const now = Date.now();
  const cached = cache.get(ip);
  if (cached && cached.expires > now) return cached.lookup;
  if (now < rateLimitedUntil) return Promise.resolve(null);

  // A visit and its form events share one lookup, including while it is in flight.
  cache.delete(ip);
  if (cache.size >= 512) cache.delete(cache.keys().next().value!);
  const entry = {expires: now + 5 * 60_000, lookup: requestLocation(ip)};
  cache.set(ip, entry);
  void entry.lookup.then(location => { if (!location) entry.expires = Date.now() + 30_000; });
  return entry.lookup;
}

/**
 * This site has IPv4 only, so the browser reports the IPv6 address it uses elsewhere. That is a
 * claim. Its location is used only when it belongs to the same network (ASN) as the IPv4 address
 * observed at the edge, so a page cannot move a visit to an unrelated network or place.
 */
export async function lookupClaimedIpv6(observedIpv4: string, claimed: unknown) {
  if (isIP(observedIpv4) !== 4 || typeof claimed !== "string" || claimed.length > 64 || isIP(claimed) !== 6) return null;
  const ip = normalizedAddress(claimed);
  const [v4, v6] = await Promise.all([lookupIpLocation(observedIpv4), lookupIpLocation(ip)]);
  return v4?.asn && v6?.asn === v4.asn ? {ip, location: v6} : null;
}
