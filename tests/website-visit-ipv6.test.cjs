const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {test} = require("node:test");
const ts = require("typescript");
const root = path.resolve(__dirname, "..");

// A fresh module each time, so the lookup cache of one case cannot answer another.
function load() {
  const {outputText} = ts.transpileModule(fs.readFileSync(path.join(root, "lib/corporateIpLocation.ts"), "utf8"),
    {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022}});
  const exports = {};
  new Function("require", "exports", outputText)(require, exports);
  return exports;
}

// GeoLite fixtures: the IPv4 address and the first IPv6 address share a mobile network.
const networks = {
  "94.208.108.238": {asn: 33915, city: "Groningen", lat: 53.2, lon: 6.5, radius: 200},
  "2001:1c00:a7a1:7c00:d76:5749:518b:9e3e": {asn: 33915, city: "Haren", lat: 53.17, lon: 6.6, radius: 5},
  "2a00:1450:4001:80b::200e": {asn: 15169, city: "Frankfurt", lat: 50.1, lon: 8.7, radius: 20},
};
async function withGeoLite(t, run) {
  const saved = {id: process.env.MAXMIND_ACCOUNT_ID, key: process.env.MAXMIND_LICENSE_KEY};
  process.env.MAXMIND_ACCOUNT_ID = "fixture"; process.env.MAXMIND_LICENSE_KEY = "fixture";
  const original = globalThis.fetch, calls = [];
  globalThis.fetch = async url => {
    const ip = decodeURIComponent(String(url).split("/").at(-1));
    calls.push(ip);
    const n = networks[ip];
    if (!n) return new Response("{}", {status: 404});
    return Response.json({traits: {ip_address: ip, autonomous_system_number: n.asn, autonomous_system_organization: "Network " + n.asn},
      city: {names: {en: n.city}}, country: {names: {en: "Netherlands"}}, location: {latitude: n.lat, longitude: n.lon, accuracy_radius: n.radius}});
  };
  t.after(() => {
    globalThis.fetch = original;
    for (const [k, v] of [["MAXMIND_ACCOUNT_ID", saved.id], ["MAXMIND_LICENSE_KEY", saved.key]]) v === undefined ? delete process.env[k] : process.env[k] = v;
  });
  return run(load(), calls);
}

test("an IPv6 address on the observed IPv4 network supplies the closer location", t => withGeoLite(t, async lib => {
  const result = await lib.lookupClaimedIpv6("94.208.108.238", "2001:1C00:A7A1:7C00:0D76:5749:518B:9E3E");
  assert.equal(result.ip, "2001:1c00:a7a1:7c00:d76:5749:518b:9e3e");
  assert.equal(result.location.city, "Haren");
  assert.equal(result.location.radiusKm, 5);
  assert.equal(result.location.asn, "AS33915");
}));

test("an IPv6 address on another network is ignored", t => withGeoLite(t, async lib => {
  assert.equal(await lib.lookupClaimedIpv6("94.208.108.238", "2a00:1450:4001:80b::200e"), null);
}));

test("malformed, IPv4, private, documentation and scoped claims are refused without a lookup", t => withGeoLite(t, async (lib, calls) => {
  for (const claim of [undefined, null, 42, "", "94.208.108.238", "not-an-ip", "fe80::1", "fd00::1", "::1", "2001:db8::1",
    "fe80::1%en0", "2001:1c00:a7a1:7c00:d76:5749:518b:9e3e".repeat(2)]) {
    assert.equal(await lib.lookupClaimedIpv6("94.208.108.238", claim), null, String(claim));
  }
  assert.ok(calls.every(ip => ip === "94.208.108.238"), calls.join());
}));

test("without an observed IPv4 address or a known IPv4 network, no IPv6 location is used", t => withGeoLite(t, async (lib, calls) => {
  assert.equal(await lib.lookupClaimedIpv6("", "2001:1c00:a7a1:7c00:d76:5749:518b:9e3e"), null);
  assert.equal(await lib.lookupClaimedIpv6("2001:1c00:a7a1:7c00:d76:5749:518b:9e3e", "2001:1c00:a7a1:7c00:d76:5749:518b:9e3e"), null);
  assert.equal(calls.length, 0);
  assert.equal(await lib.lookupClaimedIpv6("1.1.1.1", "2001:1c00:a7a1:7c00:d76:5749:518b:9e3e"), null);
}));
